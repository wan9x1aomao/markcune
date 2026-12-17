use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32};
use std::sync::mpsc::Sender;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::store::Store;

/// What a new window should show once its page asks for it.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Startup {
    Empty,
    File {
        path: PathBuf,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
    },
    Folder { path: PathBuf },
    Draft { id: String, content: String },
}

/// Identifies file contents we last read or wrote, to detect changes made by other programs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Version {
    len: usize,
    hash: u64,
}

impl Version {
    pub fn of(bytes: &[u8]) -> Self {
        let mut hasher = DefaultHasher::new();
        bytes.hash(&mut hasher);
        Version { len: bytes.len(), hash: hasher.finish() }
    }
}

/// Per-tab document identity and conflict-detection metadata held inside a window.
#[derive(Clone, Default)]
pub struct TabMeta {
    pub doc: Option<PathBuf>,
    pub doc_canonical: Option<PathBuf>,
    pub version: Option<Version>,
    pub file_id: Option<(u64, u64)>,
    pub draft_id: Option<String>,
}

/// One window: an optional folder shown in the file list and one or more open document tabs.
#[derive(Default)]
pub struct WinState {
    pub startup: Option<Startup>,
    /// Extra file paths queued for this window before `window_init` finishes.
    pub queued_paths: Vec<PathBuf>,
    pub doc: Option<PathBuf>,
    pub doc_canonical: Option<PathBuf>,
    pub version: Option<Version>,
    pub root: Option<PathBuf>,
    pub root_canonical: Option<PathBuf>,
    pub draft_id: Option<String>,
    /// Metadata for every open tab in this window; the active tab is mirrored onto the fields above.
    pub tabs: HashMap<String, TabMeta>,
    pub active_tab: Option<String>,
    /// Set by the page while closing needs its attention (unsaved edits or a draft).
    pub close_guard: bool,
    /// Only set by the optional typewriter in this window.
    pub typewriter: bool,
    pub zoom: Option<f64>,
    pub watcher: Option<notify::RecommendedWatcher>,
    /// Canonical directories this window may list, create and rename inside.
    pub allowed_dirs: Vec<PathBuf>,
    /// Canonical files this window may open even when their folder was not granted.
    pub allowed_files: Vec<PathBuf>,
    /// The image the native dialog just returned, consumed by `import_image`.
    pub pending_image: Option<PathBuf>,
    /// Identity of the open document, so a swapped symlink is not written through.
    pub file_id: Option<(u64, u64)>,
}

impl WinState {
    fn active_meta(&self) -> TabMeta {
        TabMeta {
            doc: self.doc.clone(),
            doc_canonical: self.doc_canonical.clone(),
            version: self.version,
            file_id: self.file_id,
            draft_id: self.draft_id.clone(),
        }
    }

    fn apply_meta(&mut self, meta: &TabMeta) {
        self.doc = meta.doc.clone();
        self.doc_canonical = meta.doc_canonical.clone();
        self.version = meta.version;
        self.file_id = meta.file_id;
        self.draft_id = meta.draft_id.clone();
    }

    /// Mirrors the currently active document fields into `self.tabs[active_tab]`.
    pub fn save_active_into_tabs(&mut self) {
        if let Some(id) = self.active_tab.clone() {
            let meta = self.active_meta();
            self.tabs.insert(id, meta);
        }
    }

    /// Switches the active tab, preserving the outgoing tab's metadata and restoring the target's.
    pub fn activate_tab(&mut self, tab_id: &str) {
        if self.active_tab.as_deref() == Some(tab_id) {
            self.save_active_into_tabs();
            return;
        }
        if self.active_tab.is_none() && !self.tabs.contains_key(tab_id) {
            // First activation adopts any startup draft/document already mirrored on WinState.
            let initial = self.active_meta();
            self.tabs.insert(tab_id.to_string(), initial);
            self.active_tab = Some(tab_id.to_string());
            return;
        }
        self.save_active_into_tabs();
        self.active_tab = Some(tab_id.to_string());
        let meta = self.tabs.entry(tab_id.to_string()).or_default().clone();
        self.apply_meta(&meta);
    }

    /// Removes a closed tab and returns its metadata. Clears mirrored fields if it was active.
    pub fn remove_tab(&mut self, tab_id: &str) -> Option<TabMeta> {
        if self.active_tab.as_deref() == Some(tab_id) {
            self.save_active_into_tabs();
            self.active_tab = None;
            self.apply_meta(&TabMeta::default());
        }
        self.tabs.remove(tab_id)
    }

    /// Finds any open tab in this window whose path matches `canonical` or `path`.
    pub fn find_tab_by_path(&self, canonical: Option<&Path>, path: &Path) -> Option<String> {
        let matches = |doc: Option<&PathBuf>, doc_canonical: Option<&PathBuf>| {
            canonical.is_some_and(|c| doc_canonical.map(PathBuf::as_path) == Some(c))
                || doc.is_some_and(|d| crate::files::same_portable_path(d, path))
        };
        if let Some((id, _)) = self
            .tabs
            .iter()
            .find(|(_, meta)| matches(meta.doc.as_ref(), meta.doc_canonical.as_ref()))
        {
            return Some(id.clone());
        }
        if matches(self.doc.as_ref(), self.doc_canonical.as_ref()) {
            return Some(self.active_tab.clone().unwrap_or_default());
        }
        None
    }

    /// All canonical (or fallback portable) document paths currently open in any tab.
    pub fn open_doc_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        for meta in self.tabs.values() {
            if let Some(p) = meta.doc_canonical.as_ref().or(meta.doc.as_ref()) {
                paths.push(p.clone());
            }
        }
        if let Some(p) = self.doc_canonical.as_ref().or(self.doc.as_ref()) {
            if !paths.iter().any(|have| have == p) {
                paths.push(p.clone());
            }
        }
        paths
    }

    /// True when the window shows nothing worth keeping, so a newly opened file can reuse it.
    pub fn is_empty(&self) -> bool {
        let tabs_empty = self.tabs.values().all(|meta| meta.doc.is_none() && meta.draft_id.is_none());
        self.doc.is_none() && self.draft_id.is_none() && self.root.is_none() && self.queued_paths.is_empty() && tabs_empty
    }
}

pub struct AppState {
    pub windows: Mutex<HashMap<String, WinState>>,
    pub next_id: AtomicU32,
    pub quitting: AtomicBool,
    pub store: Mutex<Store>,
    pub fs_events: Sender<(String, Vec<PathBuf>)>,
    pub drafts_dir: PathBuf,
    pub history_dir: PathBuf,
}

pub fn app_state(app: &AppHandle) -> tauri::State<'_, AppState> {
    app.state::<AppState>()
}

/// Runs `f` on a window's state, if the window still exists.
pub fn with_win<R>(app: &AppHandle, label: &str, f: impl FnOnce(&mut WinState) -> R) -> Option<R> {
    app_state(app).windows.lock().unwrap().get_mut(label).map(f)
}

pub fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}
