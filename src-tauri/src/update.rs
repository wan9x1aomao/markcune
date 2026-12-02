//! In-app updates. The update URLs are baked in at build time from `MDPAD_UPDATE_ENDPOINT`
//! (comma-separated, tried in order). `scripts/release.sh` and `.github/workflows/build.yml`
//! export `UPDATE_ENDPOINT` from `scripts/release.conf` before `tauri build`; `build.rs` makes
//! Cargo rebuild when that variable changes. `tauri.conf.json` has the public key and no
//! `endpoints` entry, so this constant is the only source of URLs. Builds without it report that
//! updates are not configured.
//!
//! Primary endpoint is the official site mirror (`https://wsmknows.top/markcune/latest.json`, fast
//! direct HTTPS with `Cache-Control: no-cache`). Fallback endpoint is GitHub's
//! `releases/latest/download/latest.json`, which answers with two 302s: first to
//! `/releases/download/<tag>/<file>`, then to `release-assets.githubusercontent.com`.
//! tauri-plugin-updater 2.13 builds its client with `reqwest::ClientBuilder::new()` and does
//! not change the redirect policy, so reqwest follows up to 10 redirects by default. A draft
//! release is not part of `/releases/latest`; the URL starts serving this build once the
//! draft is published.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::state::app_state;

const ENDPOINT: Option<&str> = option_env!("MDPAD_UPDATE_ENDPOINT");
/// Per-endpoint timeout for fetching the tiny `latest.json` manifest so a stalled primary
/// fails over promptly to the fallback endpoint. Cleared on the returned `Update` so large
/// installer downloads are never cut off by this short limit.
const CHECK_TIMEOUT: Duration = Duration::from_secs(6);

/// How long a *successful* check silences the next automatic one. Half an hour: the check is one
/// small JSON request, and a release should surface while the person is still working. It used to
/// be six hours, which meant an app opened in the morning heard about an afternoon release only
/// after lunch — or, if it was closed before then, never.
const AUTO_CHECK_INTERVAL_MS: u64 = 30 * 60 * 1000;
/// After a failed check, wait this long before trying again. Without it a window that regains
/// focus while offline would hammer the endpoint on every switch back.
const FAILED_RETRY_MS: u64 = 10 * 60 * 1000;

/// Whether an automatic check may run now. Split out from the command so the rule is testable
/// without a window — and so a future change cannot quietly make reminders disappear again.
fn auto_check_due(now: u64, last_ok: u64, last_fail: u64) -> bool {
    now.saturating_sub(last_ok) >= AUTO_CHECK_INTERVAL_MS && now.saturating_sub(last_fail) >= FAILED_RETRY_MS
}

// The times live in the settings map so they survive restarts. Only a check that came back with
// an answer stamps `LAST_OK` — a failure must never buy itself a quiet spell.
const KEY_LAST_OK: &str = "lastUpdateCheck";
const KEY_LAST_FAIL: &str = "lastUpdateFailedAt";
const KEY_LAST_ERROR: &str = "lastUpdateError";

/// Where a verified installer waits between "downloaded" and "restart to install".
///
/// It used to stay in memory: a 6 MB (macOS / Windows) or 80 MB (Linux AppImage) `Vec<u8>` held for
/// the rest of the session, because people postpone the restart. Now it goes to a temp file next to
/// the drafts and is read back once, at install time.
enum Staged {
    File(std::path::PathBuf),
    Memory(Vec<u8>),
}

#[derive(Default)]
pub struct UpdateState {
    available: Mutex<Option<Update>>,
    downloaded: Mutex<Option<(Update, Staged)>>,
    install_on_exit: AtomicBool,
    /// One automatic check in flight at a time: startup preflight, launch check, and focus nudges.
    checking: AtomicBool,
    /// Each cold launch runs one immediate check regardless of a previous session's 30-min stamp.
    startup_checked: AtomicBool,
}

struct CheckingGuard<'a>(&'a AtomicBool);
impl Drop for CheckingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
}

fn update_info(update: &Update) -> UpdateInfo {
    UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
    }
}

fn parse_endpoints(raw: &str) -> Result<Vec<Url>, String> {
    let mut urls = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let url = trimmed.parse::<Url>().map_err(fail("更新地址无效"))?;
        urls.push(url);
    }
    if urls.is_empty() {
        return Err("更新地址无效".to_string());
    }
    Ok(urls)
}

/// What 设置 › 关于 shows: the answer to "is this thing even checking?".
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    current_version: String,
    /// Milliseconds since the epoch, or `None` when no check has ever succeeded.
    last_checked: Option<u64>,
    /// Why the last automatic check failed, if it did. Cleared by the next successful one.
    last_error: Option<String>,
    available_version: Option<String>,
}

/// Logs the underlying error (for diagnosis) and returns the Chinese message for the page.
fn fail<E: std::fmt::Display>(message: &'static str) -> impl FnOnce(E) -> String {
    move |err| {
        eprintln!("update: {message}: {err}");
        message.to_string()
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

fn stored_ms(app: &AppHandle, key: &str) -> u64 {
    let state = app_state(app);
    let store = state.store.lock().unwrap();
    store.settings.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn stored_text(app: &AppHandle, key: &str) -> Option<String> {
    let state = app_state(app);
    let store = state.store.lock().unwrap();
    store.settings.get(key).and_then(Value::as_str).map(str::to_string)
}

fn remember(app: &AppHandle, entries: &[(&str, Value)]) {
    let state = app_state(app);
    let mut store = state.store.lock().unwrap();
    for (key, value) in entries {
        store.settings.insert((*key).to_string(), value.clone());
    }
    store.save();
}

/// Builds the updater and asks the endpoints in order. Nothing here touches the settings, so the
/// caller can decide what a failure means.
async fn fetch(app: &AppHandle) -> Result<Option<Update>, String> {
    let endpoint = ENDPOINT.ok_or_else(|| "当前版本暂不支持在线更新".to_string())?;
    let urls = parse_endpoints(endpoint)?;
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .endpoints(urls)
        .and_then(|builder| builder.build())
        .map_err(fail("无法检查更新"))?;
    let mut update = updater.check().await.map_err(fail("暂时无法获取更新信息，请稍后再试"))?;
    if let Some(found) = update.as_mut() {
        // Keep manifest checks snappy without capping large installer downloads.
        found.timeout = None;
    }
    Ok(update)
}

fn record_auto_result(app: &AppHandle, outcome: Result<Option<Update>, String>) -> Option<UpdateInfo> {
    match outcome {
        Ok(update) => {
            let info = update.as_ref().map(update_info);
            *app.state::<UpdateState>().available.lock().unwrap() = update;
            remember(
                app,
                &[
                    (KEY_LAST_OK, json!(now_ms())),
                    (KEY_LAST_FAIL, json!(0)),
                    (KEY_LAST_ERROR, json!("")),
                ],
            );
            info
        }
        Err(message) => {
            remember(
                app,
                &[(KEY_LAST_FAIL, json!(now_ms())), (KEY_LAST_ERROR, json!(message))],
            );
            eprintln!("update: 自动检查失败：{message}");
            None
        }
    }
}

/// Starts one update check in the background as soon as the app boots, in parallel with WebView
/// startup. By the time the first window renders, the fast mirror check has usually already
/// answered and cached `available` (or emits `update-available` as soon as it finishes).
pub fn start_background_check(app: AppHandle) {
    if ENDPOINT.is_none() {
        return;
    }
    let state = app.state::<UpdateState>();
    if state.startup_checked.swap(true, Ordering::Relaxed) {
        return;
    }
    if state.checking.swap(true, Ordering::Relaxed) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = CheckingGuard(&app.state::<UpdateState>().checking);
        let outcome = fetch(&app).await;
        if let Some(info) = record_auto_result(&app, outcome) {
            let _ = app.emit("update-available", &info);
        }
    });
}

/// Looks for a newer version.
///
/// `automatic` is the quiet path: nothing is shown on failure, but the reason is remembered so
/// 设置 › 关于 can say what went wrong. The first check of each app launch runs immediately
/// without waiting on the previous session's 30-minute stamp; later in-session checks remain rate
/// limited (half an hour after an answer, ten minutes after a failure). The manual path
/// (`automatic: false`) always runs fresh and returns any error to the caller.
#[tauri::command]
pub async fn check_update(app: AppHandle, automatic: bool) -> Result<Option<UpdateInfo>, String> {
    if automatic {
        if ENDPOINT.is_none() {
            return Ok(None);
        }
        if let Some(info) = app.state::<UpdateState>().available.lock().unwrap().as_ref().map(update_info) {
            return Ok(Some(info));
        }
        let state = app.state::<UpdateState>();
        let cold_start = !state.startup_checked.swap(true, Ordering::Relaxed);
        if !cold_start {
            let now = now_ms();
            if !auto_check_due(now, stored_ms(&app, KEY_LAST_OK), stored_ms(&app, KEY_LAST_FAIL)) {
                return Ok(None);
            }
        }
        if state.checking.swap(true, Ordering::Relaxed) {
            return Ok(None);
        }
        let _guard = CheckingGuard(&state.checking);
        let outcome = fetch(&app).await;
        return Ok(record_auto_result(&app, outcome));
    }

    let update = fetch(&app).await?;
    let info = update.as_ref().map(update_info);
    *app.state::<UpdateState>().available.lock().unwrap() = update;
    remember(
        &app,
        &[
            (KEY_LAST_OK, json!(now_ms())),
            (KEY_LAST_FAIL, json!(0)),
            (KEY_LAST_ERROR, json!("")),
        ],
    );
    Ok(info)
}

/// The last check's outcome, for 设置 › 关于.
#[tauri::command]
pub fn update_status(app: AppHandle) -> UpdateStatus {
    let last_checked = match stored_ms(&app, KEY_LAST_OK) {
        0 => None,
        ms => Some(ms),
    };
    let available_version = app
        .state::<UpdateState>()
        .available
        .lock()
        .unwrap()
        .as_ref()
        .map(|update| update.version.clone());
    UpdateStatus {
        current_version: app.package_info().version.to_string(),
        last_checked,
        last_error: stored_text(&app, KEY_LAST_ERROR).filter(|text| !text.is_empty()),
        available_version,
    }
}

/// Downloads and verifies the update found by `check_update`, reporting progress to the window.
///
/// `requireSignedVersion` (tauri.conf.json) makes the updater compare the version in the minisign
/// trusted comment with the version announced in latest.json. That already rejects a new version
/// number paired with an older signed file. This app does not add a second check, and it does not
/// change the public key, so 4.0.3 clients can still install a 4.0.4 package signed the same way.
#[tauri::command]
pub async fn download_update(window: WebviewWindow) -> Result<String, String> {
    let app = window.app_handle().clone();
    let state = app.state::<UpdateState>();
    let update = state.available.lock().unwrap().take().ok_or("没有可用的更新")?;
    let label = window.label().to_string();
    let mut downloaded = 0u64;
    let mut reported = u64::MAX;
    let result = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                // Report each whole percent (or each 256 KB when the size is unknown).
                let step = total.map(|t| downloaded * 100 / t.max(1)).unwrap_or(downloaded >> 18);
                if step != reported {
                    reported = step;
                    let _ = app.emit_to(label.as_str(), "update-progress", json!({ "downloaded": downloaded, "total": total }));
                }
            },
            || {},
        )
        .await;
    match result {
        Ok(bytes) => {
            let version = update.version.clone();
            let path = staging_path(&app, &version);
            // Keep the verified installer off the heap: it can be up to ~80 MB (Linux AppImage) and
            // someone who postpones the restart would otherwise carry it for the whole session.
            let staged = match std::fs::write(&path, &bytes) {
                Ok(()) => Staged::File(path),
                Err(err) => {
                    eprintln!("update: 无法暂存更新包，保留在内存里：{err}");
                    Staged::Memory(bytes)
                }
            };
            *state.downloaded.lock().unwrap() = Some((update, staged));
            Ok(version)
        }
        Err(err) => {
            *state.available.lock().unwrap() = Some(update);
            Err(fail(download_failure_message(&err))(err))
        }
    }
}

/// The plugin already verified the signature and, when `requireSignedVersion` is on, the version
/// inside it. This only chooses the sentence. It does not check the version again.
fn download_failure_message(err: &tauri_plugin_updater::Error) -> &'static str {
    use tauri_plugin_updater::Error::{Minisign, MissingSignedVersion, Network, Reqwest, SignatureUtf8, SignedVersionMismatch};
    match err {
        Minisign(_) | SignatureUtf8(_) => "更新包校验失败，已取消更新",
        SignedVersionMismatch { .. } | MissingSignedVersion => "更新包的签名版本和发布信息不一致，已取消更新",
        Network(_) | Reqwest(_) => "下载更新失败，请检查网络连接后重试",
        _ => "下载更新失败，已取消更新",
    }
}

/// Closes every window the usual way (saving first); the update is installed on exit.
#[tauri::command]
pub fn restart_to_update(app: AppHandle) {
    app.state::<UpdateState>().install_on_exit.store(true, Ordering::Relaxed);
    crate::quit(&app);
}

pub fn install_pending(app: &AppHandle) -> bool {
    app.state::<UpdateState>().install_on_exit.load(Ordering::Relaxed)
}

/// Path of the temp file a downloaded installer waits in. Next to the drafts folder, so it shares
/// the data directory's lifetime and never lands somewhere shared.
fn staging_path(app: &AppHandle, version: &str) -> std::path::PathBuf {
    app_state(app).drafts_dir.with_file_name(format!("update-{version}.bin"))
}

/// Whether a file in the data directory is one of our downloaded installers.
fn is_staged_update(name: &str) -> bool {
    name.starts_with("update-") && name.ends_with(".bin")
}

/// Removes installers from a session that ended without installing them.
pub fn clean_staging(app: &AppHandle) {
    let drafts = app_state(app).drafts_dir.clone();
    let dir = drafts.parent().map(std::path::Path::to_path_buf).unwrap_or(drafts);
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if is_staged_update(&entry.file_name().to_string_lossy()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Installs the downloaded update and relaunches. Returns only if installing failed.
pub fn install_and_restart(app: &AppHandle) {
    let state = app.state::<UpdateState>();
    state.install_on_exit.store(false, Ordering::Relaxed);
    let Some((update, staged)) = state.downloaded.lock().unwrap().take() else { return };
    let bytes = match staged {
        Staged::File(path) => {
            let bytes = std::fs::read(&path).ok();
            let _ = std::fs::remove_file(&path);
            bytes
        }
        Staged::Memory(bytes) => Some(bytes),
    };
    let Some(bytes) = bytes else {
        eprintln!("update: 暂存的更新包不见了，已取消安装");
        return;
    };
    match update.install(bytes) {
        Ok(()) => app.restart(),
        Err(err) => eprintln!("failed to install update: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60 * 1000;
    const NOW: u64 = 1_000_000_000;

    /// The bug this guards: a check that answered in the morning used to silence the rest of the
    /// day, so an afternoon release was never announced while the app was open.
    #[test]
    fn a_check_that_answered_waits_half_an_hour() {
        assert!(!auto_check_due(NOW, NOW - 29 * MIN, 0));
        assert!(auto_check_due(NOW, NOW - 30 * MIN, 0));
    }

    #[test]
    fn never_checked_is_due() {
        assert!(auto_check_due(NOW, 0, 0));
    }

    /// A failure must not buy a long silence, but must stop focus switches from hammering it.
    #[test]
    fn a_failure_waits_ten_minutes() {
        assert!(!auto_check_due(NOW, 0, NOW - 9 * MIN));
        assert!(auto_check_due(NOW, 0, NOW - 10 * MIN));
    }

    /// Only our own staging files may be deleted on startup; the drafts folder shares the directory.
    #[test]
    fn signed_version_stays_enabled_in_the_updater_config() {
        let conf = include_str!("../tauri.conf.json");
        assert!(conf.contains("\"requireSignedVersion\": true"));
    }

    #[test]
    fn a_signature_or_version_failure_is_not_called_a_network_error() {
        let mismatch = tauri_plugin_updater::Error::SignedVersionMismatch {
            signed: "1.0.0".into(),
            announced: "9.9.9".into(),
        };
        assert!(download_failure_message(&mismatch).contains("版本"));
        assert!(!download_failure_message(&tauri_plugin_updater::Error::MissingSignedVersion).contains("网络"));
        assert!(download_failure_message(&tauri_plugin_updater::Error::SignatureUtf8("x".into())).contains("校验"));
        let offline = tauri_plugin_updater::Error::Network("reset".into());
        assert!(download_failure_message(&offline).contains("网络"));
    }

    #[test]
    fn only_staged_installers_are_cleaned_up() {
        assert!(is_staged_update("update-3.5.4.bin"));
        assert!(!is_staged_update("state.json"));
        assert!(!is_staged_update("1700000000000-0.md"));
        assert!(!is_staged_update("update-notes.txt"));
    }

    #[test]
    fn parses_primary_and_fallback_endpoints_in_order() {
        let urls = parse_endpoints(
            "https://wsmknows.top/markcune/latest.json, https://github.com/wan9x1aomao/markcune/releases/latest/download/latest.json ",
        )
        .unwrap();
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].as_str(), "https://wsmknows.top/markcune/latest.json");
        assert_eq!(
            urls[1].as_str(),
            "https://github.com/wan9x1aomao/markcune/releases/latest/download/latest.json"
        );
        assert!(parse_endpoints("   ,  ").is_err());
        assert!(parse_endpoints("not-a-url").is_err());
    }
}
