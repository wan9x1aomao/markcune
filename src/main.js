import './style.css';
import './panel-layout.css';
import './reader.css';
import { api, appWindow, isTauri, saveImageParts } from './bridge.js';
import { ai, onAiChange } from './ai-core.js';
import { detectDestructiveDeletion } from './autosave-recovery.js';
import { installReview } from './ai-review.js';
import { installAiActions, skillCommands } from './ai-skills.js';
import { installSourceAiActions, sourceSkillCommands } from './ai-source.js';
import { openAiSettings } from './ai-settings.js';
import { COMMANDS, loadTypewriter } from './commands.js';
import { paletteCommands } from './discovery.js';
import { createHints } from './hints.js';
import { openHelp } from './help.js';
import { createRichEditor } from './editor.js';
import { acceptsEdit, mountBaseline } from './mount-input.js';
import { createPreviewCache } from './preview-sync.js';
import { createPrintLock, finishNativePrint } from './print-session.js';
import { createFindbar } from './findbar.js';
import { icons } from './icons.js';
import { openLicenses } from './licenses.js';
import { downloadNotice } from './notices.js';
import { createOutline } from './outline.js';
import { createPanelLayout } from './panel-layout.js';
import { openPalette } from './palette.js';
import { basename, dirname, isInside, normalizePath, portablePath, relative, samePath, splitExtension } from './paths.js';
import { isRemoteImage } from './remote-image.js';
import { installShortcuts } from './shortcuts.js';
import { createSidebar } from './sidebar.js';
import { readTableWidths, restoreTableWidths } from './table.js';
import { createUpdater } from './update.js';
import { formatKeys, hideToast, prompt, showMenu, toast } from './ui.js';
import { createVoiceInput } from './voice.js';
import { openVoiceSettings } from './voice-settings.js';
import { createTidyHint, tidyDocument } from './tidy-ui.js';
import { openSettings } from './settings.js';
import { openExportDrawer } from './export-menu.js';
import { initTheme, primeTheme, toggleTheme } from './theme.js';
import { siteLinks } from './site-links.js';
import { installSmoothCaret } from './smooth-caret.js';
import { createTabBar } from './tabbar.js';
import {
  closeTabState,
  createTab,
  findTabByPath,
  insertTab,
  isReusableEmptyTab,
  reorderTab,
  stepTab,
  tabAtShortcut,
  tabNeedsAttention,
} from './tabs-model.js';

// Before anything is painted: the shell answers asynchronously, and a dark-mode user should not see
// the light theme flash by while window_init is in flight.
primeTheme();

const AUTOSAVE_DELAY = 1000;
const DESTRUCTIVE_SAVE_DELAY = 5000;
const { homepage: HOMEPAGE_URL, changelog: CHANGELOG_URL } = siteLinks(import.meta.env.VITE_MARKCUNE_SITE_URL);
const isMac = navigator.userAgent.includes('Mac');
const $ = (id) => document.getElementById(id);
const els = {
  docName: $('doc-name'),
  wordCount: $('word-count'),
  status: $('save-status'),
  banner: $('banner'),
  sidebar: $('sidebar'),
  sidebarBody: $('sidebar-body'),
  outline: $('outline'),
  panes: $('panes'),
  modeSwitch: $('mode-switch'),
  empty: $('empty-state'),
  richPane: $('rich-pane'),
  sourcePane: $('source-pane'),
  editorRoot: $('editor'),
  topbar: $('topbar'),
  tabbar: $('tabbar'),
};

// 语音输入按钮在启动时创建（要先拿到编辑器和 shell 的配置）。
let voice = null;
let smoothCaret = null;

// 语音的读写都经外壳：页面既不碰麦克风，也不碰 Key 的存储。设置面板与语音面板共用一份。
const voiceBridge = {
  status: () => api.voiceStatus(),
  configure: (options) => api.voiceConfigure(options),
  test: () => api.voiceTest(),
};

const app = {
  settings: { sidebar: true, outline: false },
  root: null,
  /**
   * raw: the file as on disk. snapshot: the editor's document (see editor.snapshot()) when it last
   * matched the disk/draft, or null if unknown. saved: the markdown last written, or null if unknown.
   * Comparing snapshots avoids serializing the whole document just to learn that nothing changed.
   */
  doc: { path: null, draftId: null, raw: '', snapshot: null, saved: null },
  hasDraftContent: false,
  mode: 'rich',
  automaticReader: false,
  readerSidebar: false,
  split: false,
  focus: false,
  /** The AI selection button for the current editor, or null in source mode. */
  aiActions: null,
  /** The review list for the current editor, or null in source mode. */
  review: null,
  editor: null,
  preview: null,
  pending: false,
  deletionGuard: null,
  status: 'idle',
  statusDetail: '',
  conflictReason: null,
  guard: false,
  saving: Promise.resolve(),
  headings: [],
  recentFiles: [],
  /** [{path, name, dir, exists}] — bookmarks drawn above the tree; see src-tauri/src/pinned.rs. */
  pinned: [],
  /** Remote images stay unloaded until this document is explicitly allowed to fetch them. */
  allowRemoteImages: false,
  /** Bumps on every edit so a disk reload cannot replace keystrokes that landed during the check. */
  revision: 0,
  /** In-app document tabs open in this window. */
  tabs: [],
  activeTabId: null,
  closedTabs: [],
};

const initialTab = createTab();
app.tabs = [initialTab];
app.activeTabId = initialTab.id;

let tabBar = null;
let tabOp = Promise.resolve();
function enqueueTabOp(fn) {
  const next = tabOp.then(fn, fn);
  tabOp = next.catch(() => {});
  return next;
}

const activeTab = () => app.tabs.find((tab) => tab.id === app.activeTabId) ?? app.tabs[0];

function syncActiveTabFromApp({ captureContent = false } = {}) {
  const tab = activeTab();
  if (!tab) return;
  tab.path = app.doc.path;
  tab.draftId = app.doc.draftId;
  tab.raw = app.doc.raw;
  tab.saved = app.doc.saved;
  tab.hasDraftContent = app.hasDraftContent;
  tab.mode = app.mode;
  tab.split = app.split;
  tab.automaticReader = app.automaticReader;
  tab.allowRemoteImages = app.allowRemoteImages;
  tab.status = app.status;
  tab.statusDetail = app.statusDetail;
  tab.conflictReason = app.conflictReason;
  tab.pending = app.pending;
  tab.revision = app.revision;
  tab.deletionGuard = app.deletionGuard;
  if (captureContent && app.editor) {
    const unchanged = !app.pending && app.doc.raw && app.editor.matches(app.doc.snapshot);
    tab.content = unchanged ? app.doc.raw : app.editor.getMarkdown();
    tab.position = app.editor.getPosition();
    tab.snapshot = null;
  }
}

function applyTabToApp(tab) {
  app.activeTabId = tab.id;
  app.doc = { path: tab.path, draftId: tab.draftId, raw: tab.raw, snapshot: null, saved: tab.saved };
  app.hasDraftContent = tab.hasDraftContent;
  app.mode = tab.mode;
  app.split = tab.split;
  app.automaticReader = tab.automaticReader;
  app.allowRemoteImages = tab.allowRemoteImages;
  app.status = tab.status;
  app.statusDetail = tab.statusDetail;
  app.conflictReason = tab.conflictReason;
  app.pending = tab.pending;
  app.revision = tab.revision;
  app.deletionGuard = tab.deletionGuard;
}

function renderTabBar() {
  syncActiveTabFromApp();
  if (!tabBar) return;
  const chromeChanged = tabBar.render(app.tabs, app.activeTabId, { focus: app.focus });
  if (chromeChanged && typeof applyPanels === 'function') applyPanels();
}

// Table widths: markdown has no column-width field, but dragging a column should survive mode
// switches and reopening the document, so the widths live in the app settings keyed by document.
let tableWidths = {};
const tableDocKey = () => app.doc.path ?? `draft:${app.doc.draftId ?? 'untitled'}`;
function persistTableWidths() {
  app.settings.tableWidths = tableWidths;
  api.setSetting('tableWidths', tableWidths);
}
function moveTableWidths(fromKey, toKey) {
  if (!fromKey || fromKey === toKey || !tableWidths[fromKey]) return;
  tableWidths[toKey] = tableWidths[fromKey];
  delete tableWidths[fromKey];
  persistTableWidths();
}
let tableWidthTimer;
/** After a resize, remember what every table in this document currently shows. */
function scheduleTableWidths() {
  clearTimeout(tableWidthTimer);
  tableWidthTimer = setTimeout(() => {
    const editor = app.editor;
    if (!editor || editor.kind !== 'rich') return;
    const key = tableDocKey();
    const widths = readTableWidths(editor.view);
    const current = tableWidths[key];
    if (widths.some(Boolean)) {
      if (JSON.stringify(current) === JSON.stringify(widths)) return;
      // Keep the store small: it is a convenience, not a document archive.
      const keys = Object.keys(tableWidths);
      if (!(key in tableWidths) && keys.length >= 40) delete tableWidths[keys[0]];
      tableWidths[key] = widths;
    } else if (current) {
      delete tableWidths[key];
    } else {
      return;
    }
    persistTableWidths();
  }, 500);
}

// Status, title and close guard

const STATUS_TEXT = {
  idle: '',
  saving: '正在保存…',
  saved: '已保存',
  draft: '草稿已自动保存',
  error: '保存失败',
  conflict: '文件已在外部修改',
};

function setStatus(status, detail = '') {
  const changed = status !== app.status;
  app.status = status;
  app.statusDetail = detail;
  if (status !== 'conflict') app.conflictReason = null;
  els.status.querySelector('.text').textContent = STATUS_TEXT[status];
  els.status.className = `status ${status}`;
  els.status.hidden = !STATUS_TEXT[status];
  els.status.title = status === 'error' ? `${detail}\n点击重试` : '';
  // A small nudge when the state settles (not on every "saving").
  if (changed && status !== 'saving') {
    void els.status.offsetWidth;
    els.status.classList.add('bump');
  }
  renderTabBar();
  updateGuard();
}

function updateTitle() {
  const name = app.doc.path ? basename(app.doc.path) : '未命名';
  els.docName.textContent = name;
  // A pinned document often sits outside the open folder; the full path answers "where is this?".
  els.docName.title = app.doc.path ?? '';
  api.setTitle(isMac ? name : `${name} - MarkCune`);
  renderTabBar();
}

/** Closing needs the page's attention while something is unsaved, a draft exists, or multiple tabs are open. */
function updateGuard() {
  syncActiveTabFromApp();
  // Any open document or draft holds the close long enough to flush the reading position.
  // A clean file used to close immediately, and the last scroll was lost when the webview died first.
  const guard =
    app.tabs.length > 1 ||
    app.tabs.some((tab) => !!tab.path || tabNeedsAttention(tab)) ||
    !!app.doc.path ||
    app.pending ||
    app.status === 'error' ||
    app.status === 'conflict' ||
    (!app.doc.path && app.hasDraftContent);
  if (guard !== app.guard) {
    app.guard = guard;
    api.setCloseGuard(guard);
  }
}

// Banner for external changes

function showBanner(message, actions) {
  els.banner.hidden = false;
  els.banner.querySelector('.message').textContent = message;
  const buttons = els.banner.querySelector('.buttons');
  buttons.replaceChildren();
  for (const [label, run] of actions) {
    const button = Object.assign(document.createElement('button'), { className: 'text-button', textContent: label });
    button.addEventListener('click', run);
    buttons.appendChild(button);
  }
  smoothCaret?.refresh(true);
}

function hideBanner() {
  els.banner.hidden = true;
  smoothCaret?.refresh(true);
}

// Dismiss only the notice. The snapshot, deadline, undo stack and close
// guard all remain live. Conflict and write-error banners have no dismiss button.
function showDeletionBanner(message, actions) {
  showBanner(message, actions);
  if (!typewriter?.isActive()) return;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-button tw-dismiss-deletion';
  close.title = '关闭提示';
  close.setAttribute('aria-label', '关闭删除提示');
  close.innerHTML = icons.close;
  close.addEventListener('click', () => {
    hideBanner();
    app.editor?.focus();
  });
  els.banner.querySelector('.buttons').append(close);
}

function clearDeletionGuard({ hide = true } = {}) {
  if (app.deletionGuard) clearTimeout(app.deletionGuard.timer);
  app.deletionGuard = null;
  if (hide && app.status !== 'conflict' && app.status !== 'error') hideBanner();
}

function holdDestructiveSave(content, deletion) {
  clearDeletionGuard({ hide: false });
  const guard = {
    content,
    deadline: Date.now() + DESTRUCTIVE_SAVE_DELAY,
    approved: false,
    timer: null,
  };
  guard.timer = setTimeout(() => {
    if (app.deletionGuard !== guard) return;
    guard.approved = true;
    void save();
  }, DESTRUCTIVE_SAVE_DELAY);
  app.deletionGuard = guard;
  showDeletionBanner(`检测到大段删除，约 ${deletion.removed.toLocaleString('zh-CN')} 字，自动保存将在 5 秒后继续。`, [
    [
      '撤销这次删除',
      () => {
        clearDeletionGuard();
        app.editor?.command('undo');
        app.editor?.focus();
      },
    ],
    [
      '立即保存',
      () => {
        guard.approved = true;
        clearTimeout(guard.timer);
        void save();
      },
    ],
  ]);
}

function showConflict(reason) {
  app.conflictReason = reason;
  setStatus('conflict');
  if (reason === 'missing') {
    showBanner('这个文件已被移动或删除，你的修改还没有保存。', [
      ['在原位置重新保存', () => resolveConflict('overwrite')],
      ['另存为…', () => saveAs()],
    ]);
  } else if (reason === 'redirected') {
    // Force is the content-conflict choice. It must not follow a symlink that replaced the file.
    showBanner('这个文件已被换成指向别处的链接，不能在这里覆盖。请另存为，或重新打开文稿。', [
      ['另存为…', () => saveAs()],
      ['重新打开', () => reloadFromDisk()],
    ]);
  } else if (reason === 'unverified') {
    showBanner('无法确认这个文件还是刚才打开的那一份，已停止保存。请另存为。', [['另存为…', () => saveAs()]]);
  } else {
    showBanner('这个文件已被其他程序修改。', [
      ['载入外部版本', () => resolveConflict('reload')],
      ['保留我的版本', () => resolveConflict('overwrite')],
    ]);
  }
}

async function resolveConflict(choice) {
  hideBanner();
  if (choice === 'reload') {
    await reloadFromDisk();
  } else {
    app.pending = true;
    setStatus('saving');
    await save({ force: true });
  }
}

// Editor lifecycle

const IMAGE_URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const REMOTE_PLACEHOLDER =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="88"><rect width="100%" height="100%" rx="8" fill="#f4f5f7"/><text x="24" y="52" font-family="sans-serif" font-size="15" fill="#8a909c">网络图片未加载</text></svg>',
  );
const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/])/i;

/** Asset URLs handed to the page, mapped back to the image file (for HTML export). */
const imageSources = new Map();
const grantedImages = new Map();

function decodeLocalImagePath(url) {
  let raw = String(url ?? '').trim();
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, '');
    if (/^\/[a-z]:[\\/]/i.test(raw)) raw = raw.slice(1);
  }
  // Drop query/hash suffixes on local file references (e.g. `assets/a.png?v=1#center`).
  const cut = raw.search(/[?#]/);
  if (cut > 0) raw = raw.slice(0, cut);
  return raw
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

/**
 * Image paths are resolved against the document's folder for display only. Local files are
 * shown only after the shell confirms they are real images (see allow_image).
 */
function resolveImage(url) {
  if (isRemoteImage(url)) {
    if (!app.allowRemoteImages) return REMOTE_PLACEHOLDER;
    return url.startsWith('//') ? `https:${url}` : url;
  }
  const isFileScheme = /^file:\/\//i.test(url);
  if (!isFileScheme && IMAGE_URL_SCHEME.test(url) && !WINDOWS_ABSOLUTE.test(url)) return url;
  let target = decodeLocalImagePath(url);
  if (!target.startsWith('/') && !WINDOWS_ABSOLUTE.test(target)) {
    if (!app.doc.path) return url;
    target = dirname(app.doc.path) + '/' + target;
  }
  target = normalizePath(target);
  if (!grantedImages.has(target)) {
    const granted = api.allowImage(target).then((real) => {
      if (!real) {
        grantedImages.delete(target); // Try again if the file appears later.
        return url;
      }
      const assetURL = api.fileURL(real);
      imageSources.set(assetURL, real);
      return assetURL;
    });
    grantedImages.set(target, granted);
  }
  return grantedImages.get(target);
}

async function exportImageSource(src) {
  if (isRemoteImage(src)) {
    if (!app.allowRemoteImages) return REMOTE_PLACEHOLDER;
    const remoteUrl = src.startsWith('//') ? `https:${src}` : src;
    try {
      return await api.fetchRemoteImage(remoteUrl);
    } catch {
      // Return the remote URL so image export can try browser CORS fallback or report failure cleanly.
      return remoteUrl;
    }
  }
  const url = await resolveImage(src);
  return (await embedImage(url)) ?? url;
}

function refreshRemoteImages() {
  const editor = app.editor;
  if (!editor?.getMarkdown) return;
  if (editor.kind === 'reader') return editor.refreshImages?.();
  const position = editor.getPosition?.();
  const markdown = editor.getMarkdown();
  editor.setMarkdown(markdown);
  if (position) editor.setPosition?.(position);
  if (app.preview) {
    previewCache.reset();
    previewCache.apply(markdown, (next) => app.preview.setMarkdown(next));
  }
}

async function embedImage(src) {
  const path = imageSources.get(src);
  if (!path) return null;
  try {
    return await api.imageDataUrl(path);
  } catch {
    return null;
  }
}

async function uploadImage(file) {
  if (!app.doc.path) {
    // Untitled: there is no folder for assets yet, so embed the image.
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return api.saveImage(file.name || `图片-${Date.now()}.png`, bytes);
}

async function pickImage() {
  const path = await api.pickImage();
  if (!path) return null;
  if (!app.doc.path) return path;
  try {
    return await api.importImage(path);
  } catch (error) {
    toast(`无法使用这张图片：${error}`);
    return null;
  }
}

async function renderDiagram(code) {
  const { renderMermaid } = await import('./diagram.js');
  return renderMermaid(code);
}

function editorOptions() {
  return {
    resolveImage,
    uploadImage,
    pickImage,
    promptCaption: (caption) => prompt({ title: '图片说明', value: caption, okLabel: '完成' }),
    renderDiagram,
    onCopy: () => toast('已复制'),
    onOpenLink: (url) => api.openUrl(url),
  };
}

function watchMountInput(nodes) {
  let typed = false;
  const mark = () => {
    typed = true;
  };
  for (const node of nodes) {
    node.addEventListener('beforeinput', mark);
    node.addEventListener('paste', mark);
    node.addEventListener('drop', mark);
  }
  return {
    typed: () => typed,
    stop() {
      for (const node of nodes) {
        node.removeEventListener('beforeinput', mark);
        node.removeEventListener('paste', mark);
        node.removeEventListener('drop', mark);
      }
    },
  };
}

async function mountEditor(content, position) {
  performance.mark('mdpad:mount-start');
  clearTimeout(previewTimer);
  previewCache.reset();
  const previous = app.editor;
  app.editor = null;
  const typing = watchMountInput([els.editorRoot, els.sourcePane]);
  await previous?.destroy();
  await app.preview?.destroy();
  app.preview = null;
  els.editorRoot.replaceChildren();
  els.sourcePane.replaceChildren();

  // A restored tab, file association or large-document preference can
  // request a different view even when no toolbar button was pressed.
  if (typewriter?.isActive()) {
    app.mode = 'rich';
    app.split = app.automaticReader = false;
  }
  const source = app.mode === 'source';
  const reading = app.mode === 'reader';
  const wasReading = document.body.classList.contains('reader');
  if (reading && !wasReading) app.readerSidebar = false;
  document.body.classList.toggle('reader', reading);
  applyPanels();
  els.sourcePane.hidden = !source;
  els.richPane.hidden = source && !app.split;
  document.body.classList.toggle('split', source && app.split);

  let editor;
  try {
  if (reading) {
    const { createReader } = await import('./reader.js');
    try {
      editor = await createReader({
        ...editorOptions(), root: els.editorRoot, content, scroller: els.richPane,
        onWordCount: () => { if (app.editor === editor) updateWordCount(); },
      });
    } catch {
      const { createSourceEditor } = await import('./source.js');
      editor = createSourceEditor({ root: els.editorRoot, content, scroller: els.richPane, readonly: true });
      toast('这份文档以纯文本只读打开。');
    }
  } else if (source) {
    const { createSourceEditor } = await import('./source.js');
    editor = createSourceEditor({ root: els.sourcePane, content, scroller: els.sourcePane, onChange });
    if (app.split) {
      app.preview = await createRichEditor({
        ...editorOptions(),
        root: els.editorRoot,
        content,
        readonly: true,
        scroller: els.richPane,
      });
      previewCache.apply(content, (markdown) => app.preview.setMarkdown(markdown));
      const previewWidths = tableWidths[tableDocKey()];
      if (previewWidths) restoreTableWidths(app.preview.view, previewWidths);
    }
  } else {
    editor = await createRichEditor({ ...editorOptions(), root: els.editorRoot, content, scroller: els.richPane, onChange });
  }
  // Restore remembered table widths before the baseline snapshot, so this never reads as an edit.
  if (editor.kind === 'rich') {
    const widths = tableWidths[tableDocKey()];
    if (widths) restoreTableWidths(editor.view, widths);
  }
  performance.mark('mdpad:mount-created');
  app.doc.snapshot = editor.snapshot();
  const typed = mountBaseline(!reading && typing.typed());
  if (typed.replaceSnapshot) app.doc.snapshot = null;
  performance.mark('mdpad:mount-serialized');
  app.editor = editor;
  typewriter?.editorChanged();
  if (typed.pending) app.pending = true;
  // Selection AI button works in both Rich Mode and Source Mode (CodeMirror).
  app.aiActions?.destroy();
  app.aiActions =
    editor.kind === 'rich'
      ? installAiActions(editor.view)
      : editor.kind === 'source'
        ? installSourceAiActions(editor.view)
        : null;
  app.review?.();
  app.review = editor.kind === 'rich' ? installReview(editor.view) : null;
  if (typewriter?.isActive()) typewriter.restore(editor, position);
  else editor.setPosition(position);
  updateWordCount();
  refreshOutline();
  findbar.refresh();
  syncModeSwitch();
  updateEmpty();
  if (!reading) tidyHint.schedule();
  // Re-adding the class restarts the animation, so every mount fades in — including a mode switch.
  els.panes.classList.remove('fresh');
  void els.panes.offsetWidth;
  els.panes.classList.add('fresh');
  smoothCaret?.refresh(true);
  performance.mark('mdpad:mount-done');
  if (typed.pending) {
    setStatus('saving');
    clearTimeout(app.saveTimer);
    app.saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY);
  }
  } finally {
    typing.stop();
  }
}

const tidyHint = createTidyHint({
  button: $('tidy-hint'),
  getEditor: () => app.editor,
  // Dismissing the button is remembered per tab until the app restarts.
  docKey: () => app.doc.path ?? app.activeTabId ?? 'draft',
});

let wordCountTimer;
function updateWordCount() {
  if (!els.wordCount) return;
  const count = app.editor?.getWordCount?.() ?? 0;
  els.wordCount.textContent = `全文 ${count.toLocaleString('zh-CN')} 字`;
}

function scheduleWordCount() {
  clearTimeout(wordCountTimer);
  wordCountTimer = setTimeout(updateWordCount, 120);
}

function onChange({ preserveDeletionGuard = false } = {}) {
  if (app.mode === 'reader' || !acceptsEdit(app.editor)) return;
  if (app.deletionGuard && !preserveDeletionGuard) clearDeletionGuard();
  app.revision += 1;
  smoothCaret?.refresh();
  scheduleWordCount();
  if (document.body.classList.contains('empty')) setEmpty(false);
  app.pending = true;
  if (app.status !== 'conflict') setStatus('saving');
  clearTimeout(app.saveTimer);
  app.saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY);
  scheduleOutline();
  schedulePreview();
  updateGuard();
  scheduleTableWidths();
  tidyHint.schedule();
}

// Saving

function save({ force = false } = {}) {
  clearTimeout(app.saveTimer);
  app.saving = app.saving.then(() => writeNow(force)).catch(() => {});
  return app.saving;
}

async function saveRecoverySnapshot(previous) {
  if (!isTauri() || !previous) return true;
  try {
    await api.historySave(previous);
    return true;
  } catch (error) {
    console.warn(`恢复快照失败，继续保存当前内容：${error}`);
    return true;
  }
}

async function writeNow(force) {
  if (!app.editor || app.mode === 'reader' || (!app.pending && !force)) return;
  if (app.status === 'conflict' && !force) return;
  if (app.doc.path && !force && app.editor.matches(app.doc.snapshot)) {
    // Edited back to what is on disk (e.g. typed, then undid it).
    app.pending = false;
    setStatus('saved');
    return;
  }
  performance.mark('mdpad:save-start');
  // Serialize the snapshot (documents are immutable) without blocking typing; edits made
  // meanwhile set app.pending again and get their own save.
  const snapshot = app.editor.snapshot();
  app.pending = false;
  let content;
  try {
    content = await app.editor.getMarkdownAsync(snapshot);
  } catch (error) {
    app.pending = true;
    setStatus('error', String(error));
    return;
  }
  performance.mark('mdpad:save-serialized');
  try {
    const previous = app.doc.path ? app.doc.raw : app.doc.saved ?? '';
    const deletion = detectDestructiveDeletion(previous, content);
    const guard = app.deletionGuard;
    if (!force && deletion.destructive && (!guard || guard.content !== content)) {
      app.pending = true;
      holdDestructiveSave(content, deletion);
      return;
    }
    if (!force && guard && guard.content === content && !guard.approved && Date.now() < guard.deadline) {
      app.pending = true;
      return;
    }
    if (previous && previous !== content && !(await saveRecoverySnapshot(previous))) return;
    if (app.doc.path) {
      if (content === app.doc.saved && !force) {
        app.doc.snapshot = snapshot;
        setStatus('saved');
        return;
      }
      const result = await api.writeDocument(content, force);
      if (result.status === 'conflict') {
        app.pending = true;
        showConflict(result.reason);
        return;
      }
      performance.mark('mdpad:save-written');
      app.doc.saved = content;
      app.doc.snapshot = snapshot;
      app.doc.raw = content;
      clearDeletionGuard({ hide: false });
      hideBanner();
      setStatus(app.pending ? 'saving' : 'saved');
    } else if (content.trim() === '') {
      if (app.doc.draftId) await api.draftDelete();
      app.doc.draftId = null;
      app.doc.saved = content;
      app.doc.snapshot = snapshot;
      app.hasDraftContent = false;
      clearDeletionGuard({ hide: !!app.deletionGuard && typewriter?.isActive() });
      setStatus('idle');
    } else {
      app.doc.draftId = await api.draftWrite(content);
      app.doc.saved = content;
      app.doc.snapshot = snapshot;
      app.hasDraftContent = true;
      clearDeletionGuard({ hide: !!app.deletionGuard && typewriter?.isActive() });
      setStatus(app.pending ? 'saving' : 'draft');
    }
  } catch (error) {
    app.pending = true;
    setStatus('error', String(error));
  }
}

async function saveNow() {
  if (!app.doc.path) return saveAs();
  app.pending = true;
  await save();
}

async function restoreHistory() {
  if (!isTauri()) return toast('历史恢复只在桌面应用中可用');
  await app.saving;
  let history;
  try {
    history = await api.historyLatest();
  } catch (error) {
    return toast(`无法读取历史版本：${error}`);
  }
  if (!history?.content) return toast('没有可恢复的保存版本');
  const current = app.doc.path ? app.doc.raw : app.doc.saved ?? '';
  if (history.content === current) return toast('没有比当前内容更早的版本');
  const ok = await api.confirm(
    '恢复上次保存版本',
    '当前编辑器会载入最近一次自动保存前的内容，并再次作为未保存修改写入。',
    '恢复',
  );
  if (!ok) return;
  const position = app.editor?.getPosition();
  clearDeletionGuard();
  try {
    await mountEditor(history.content, position);
    app.doc.snapshot = null;
    app.pending = true;
    setStatus('saving');
    await save();
    toast('已恢复上次保存版本');
  } catch (error) {
    toast(`无法恢复历史版本：${error}`);
  }
}

async function saveAs() {
  await app.saving;
  if (!app.editor) return false;
  const snapshot = app.editor.snapshot();
  const content = app.editor.getMarkdown();
  let result;
  try {
    result = await api.saveAs(content);
  } catch (error) {
    toast(`保存失败：${error}`);
    return false;
  }
  if (!result) return false;
  const untitled = !app.doc.path;
  const previousKey = tableDocKey();
  app.doc = { path: result.path, draftId: null, raw: result.content, snapshot, saved: result.content };
  moveTableWidths(previousKey, tableDocKey());
  app.hasDraftContent = false;
  app.pending = false;
  hideBanner();
  if (result.rewritten) {
    // Image paths were adjusted for the new folder.
    await mountEditor(result.content, app.editor.getPosition());
  }
  setStatus('saved');
  updateTitle();
  if (!app.root || !isInside(result.path, app.root)) await setRoot(dirname(result.path), { quiet: true });
  else await sidebar.refreshDirs([dirname(result.path)]);
  await sidebar.setActive(result.path);
  // The document has a home on disk now; pinning is the feature people miss at exactly this point.
  if (untitled && !typewriter?.isActive()) {
    hints.once('hintSavedSeen', '已保存到磁盘。常用文件可以在 ⋯ 菜单里「置顶此文件」，固定到左侧。');
  }
  return true;
}

async function reloadFromDisk(seenRevision = app.revision) {
  const position = app.editor?.getPosition();
  try {
    const opened = await api.readDocument(app.doc.path, app.activeTabId);
    if (seenRevision !== app.revision) return showConflict('changed');
    app.doc.raw = opened.content;
    app.doc.saved = null;
    app.pending = false;
    activeTab().diskChanged = false;
    await mountEditor(opened.content, position);
    // A keystroke during mount sets pending and must not be reported as already saved.
    if (!app.pending) setStatus('saved');
  } catch (error) {
    toast(`无法重新载入：${error}`);
  }
}

// Opening documents and folders

function rememberPosition() {
  if (app.doc.path && app.editor) api.rememberPosition(app.doc.path, app.editor.getPosition());
}

async function setRoot(path, { quiet = false } = {}) {
  // A single document in the typewriter must not open its parent as a
  // workspace, add a recent folder or replace an existing folder on exit.
  if (typewriter?.isActive()) return;
  app.root = path;
  app.documents = null;
  await api.setRoot(path);
  await sidebar.setRoot(path);
  if (app.doc.path) await sidebar.setActive(app.doc.path);
  // A folder tree just appeared for the first time: that is the one moment the outline is worth
  // explaining. `quiet` keeps this out of save-as, where the tree is a side effect.
  if (!quiet && !typewriter?.isActive()) hints.once('hintFolderSeen', '文件夹已打开。右上角的「大纲」能列出所有章节，点一下直接跳过去。');
}

/** Shows the progress bar while `task` runs, unless it finishes quickly. */
async function withProgress(task) {
  const timer = setTimeout(() => document.body.classList.add('loading'), 150);
  try {
    return await task();
  } finally {
    clearTimeout(timer);
    document.body.classList.remove('loading');
  }
}

async function flushOutgoingTab() {
  tidyHint.cancel();
  clearTimeout(app.saveTimer);
  if (app.deletionGuard?.timer) clearTimeout(app.deletionGuard.timer);
  if (app.editor && app.mode !== 'reader' && app.pending && !app.deletionGuard && app.status !== 'conflict' && app.status !== 'error') {
    await save();
  } else {
    await app.saving;
  }
  rememberPosition();
  syncActiveTabFromApp({ captureContent: true });
  if (findbar.open) findbar.close();
}

async function mountTabState(tab) {
  applyTabToApp(tab);
  await api.activateTab(tab.id).catch(() => {});
  hideBanner();
  updateTitle();
  if (tab.path && tab.diskChanged && !tab.pending && tab.status !== 'conflict') {
    try {
      const opened = await api.readDocument(tab.path, tab.id);
      tab.raw = opened.content;
      tab.content = opened.content;
      tab.saved = null;
      tab.diskChanged = false;
      app.doc.raw = opened.content;
      app.doc.saved = null;
    } catch {
      tab.diskChanged = false;
    }
  }
  await mountEditor(tab.content ?? '', tab.position ?? undefined);
  if (tab.pending || tab.status === 'conflict' || tab.status === 'error' || tab.deletionGuard) {
    app.doc.snapshot = null;
  }
  if (tab.status === 'conflict') {
    showConflict(tab.conflictReason ?? 'changed');
  } else if (tab.deletionGuard) {
    showDeletionBanner('检测到大段删除，自动保存已暂停。', [
      ['立即保存', () => { if (app.deletionGuard) { app.deletionGuard.approved = true; void save(); } }],
    ]);
    setStatus(tab.status, tab.statusDetail);
  } else {
    setStatus(tab.status, tab.statusDetail);
  }
  await sidebar.setActive(tab.path);
  renderTabBar();
  updateGuard();
  app.editor?.focus();
}

async function switchToTabInternal(id) {
  if (!id || id === app.activeTabId) return;
  const target = app.tabs.find((tab) => tab.id === id);
  if (!target) return;
  await flushOutgoingTab();
  await mountTabState(target);
}

function switchToTab(id) {
  return enqueueTabOp(() => switchToTabInternal(id));
}

function newTab() {
  return enqueueTabOp(async () => {
    await flushOutgoingTab();
    const next = createTab();
    app.tabs = insertTab(app.tabs, app.activeTabId, next);
    await mountTabState(next);
  });
}

async function confirmActiveTabClose({ quitting = false } = {}) {
  clearTimeout(app.saveTimer);
  if (app.pending && !app.deletionGuard && app.status !== 'conflict' && app.status !== 'error') {
    await save();
  } else {
    await app.saving;
  }
  if (app.deletionGuard && !app.deletionGuard.approved) {
    const keep = await api.confirm('检测到大段删除', '自动保存尚未继续。要保存这次删除并关闭吗？', '保存并关闭');
    if (!keep) return { ok: false, deleteDraft: false };
    app.deletionGuard.approved = true;
    clearTimeout(app.deletionGuard.timer);
    await save();
  }
  if (app.status === 'error' || app.status === 'conflict') {
    const message =
      app.status === 'error'
        ? `保存失败：${app.statusDetail}。仍要关闭吗？`
        : '文件已在其他程序中修改，你的更改还没有保存。仍要关闭吗？';
    if (!(await api.confirm('文档还没有保存', message, '仍要关闭'))) return { ok: false, deleteDraft: false };
  }
  let deleteDraft = false;
  if (!app.doc.path && app.hasDraftContent && !quitting) {
    const choice = await api.confirmCloseDraft();
    if (choice === 'cancel') return { ok: false, deleteDraft: false };
    if (choice === 'save' && !(await saveAs())) return { ok: false, deleteDraft: false };
    if (choice === 'discard') {
      await api.draftDelete();
      deleteDraft = true;
    }
  }
  return { ok: true, deleteDraft };
}

async function closeTabInternal(targetId = app.activeTabId) {
  const target = app.tabs.find((tab) => tab.id === targetId);
  if (!target) return false;
  if (app.tabs.length <= 1) {
    appWindow.close();
    return true;
  }
  const isTargetActive = target.id === app.activeTabId;
  let deleteDraft = false;
  if (isTargetActive) {
    const check = await confirmActiveTabClose({ quitting: false });
    if (!check.ok) return false;
    deleteDraft = check.deleteDraft;
    rememberPosition();
  } else if (tabNeedsAttention(target)) {
    await switchToTabInternal(target.id);
    const check = await confirmActiveTabClose({ quitting: false });
    if (!check.ok) return false;
    deleteDraft = check.deleteDraft;
    rememberPosition();
  }
  const wasActive = target.id === app.activeTabId;
  const result = closeTabState(app.tabs, app.activeTabId, target.id, app.closedTabs);
  app.tabs = result.tabs;
  app.closedTabs = result.closedStack;
  await api.closeTab(target.id, deleteDraft).catch(() => {});
  if (wasActive && result.activeId) {
    const next = app.tabs.find((tab) => tab.id === result.activeId);
    if (next) await mountTabState(next);
  } else {
    renderTabBar();
    updateGuard();
  }
  return true;
}

function closeTab(targetId = app.activeTabId) {
  return enqueueTabOp(() => closeTabInternal(targetId));
}

function closeOtherTabs(keepId) {
  return enqueueTabOp(async () => {
    const victims = app.tabs.filter((tab) => tab.id !== keepId).map((tab) => tab.id);
    for (const id of victims) {
      if (!(await closeTabInternal(id))) break;
    }
  });
}

function closeRightTabs(fromId) {
  return enqueueTabOp(async () => {
    const index = app.tabs.findIndex((tab) => tab.id === fromId);
    if (index < 0) return;
    const victims = app.tabs.slice(index + 1).map((tab) => tab.id);
    for (const id of victims) {
      if (!(await closeTabInternal(id))) break;
    }
  });
}

function reopenClosedTab() {
  return enqueueTabOp(async () => {
    const last = app.closedTabs.shift();
    if (!last) return toast('没有最近关闭的标签页');
    await openFileInternal(last.path, { keepRoot: true, mode: last.mode === 'split' ? undefined : last.mode });
  });
}

async function openFileInternal(path, { keepRoot = false, mode } = {}) {
  const existing = findTabByPath(app.tabs, path);
  if (existing) {
    if (existing.id !== app.activeTabId) await switchToTabInternal(existing.id);
    if (mode && currentMode() !== mode) await setMode(mode === 'split' ? 'source' : mode, mode === 'split');
    return;
  }
  return withProgress(() => openFileNow(path, keepRoot, mode));
}

function openFile(path, options = {}) {
  return enqueueTabOp(() => openFileInternal(path, options));
}

function readFirst(content, bytes = content.length) {
  if (bytes >= 2 * 1024 * 1024) return true;
  if (content.length <= 32 * 1024) return false;
  const separator = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
  let rows = 0;
  let previous = '';
  for (const line of content.split('\n')) {
    if (previous.includes('|') && separator.test(line)) rows = 1;
    else if (rows && line.trim() && !/^ {0,3}(?:#{1,6}\s|>[ \t]|[-+*][ \t]|```|~~~)/.test(line)) rows++;
    else rows = 0;
    if (rows >= 400) return true;
    previous = line;
  }
  return false;
}

async function openFileNow(path, keepRoot, requestedMode) {
  syncActiveTabFromApp({ captureContent: !app.doc.path && !!app.editor });
  const current = activeTab();
  const reuse = isReusableEmptyTab(current);
  let targetTab = current;
  let previousTabId = current?.id ?? null;

  if (!reuse) {
    await flushOutgoingTab();
    targetTab = createTab();
    app.tabs = insertTab(app.tabs, app.activeTabId, targetTab);
    app.activeTabId = targetTab.id;
  }

  let opened;
  try {
    performance.mark('mdpad:read-start');
    opened = await api.readDocument(path, targetTab.id);
    performance.mark('mdpad:read-done');
  } catch (error) {
    if (!reuse) {
      app.tabs = app.tabs.filter((tab) => tab.id !== targetTab.id);
      if (previousTabId) {
        app.activeTabId = previousTabId;
        await api.activateTab(previousTabId).catch(() => {});
      }
      renderTabBar();
    }
    toast(`无法打开“${basename(path)}”：${error}`);
    return;
  }
  if (reuse && app.doc.draftId) await api.draftDelete();
  app.doc = { path: opened.path, draftId: null, raw: opened.content, snapshot: null, saved: null };
  app.allowRemoteImages = false;
  app.hasDraftContent = false;
  app.pending = false;
  app.conflictReason = null;
  app.deletionGuard = null;
  targetTab.content = opened.content;
  targetTab.position = opened.position;
  targetTab.diskChanged = false;
  hideBanner();
  const preferred = requestedMode ?? (reuse ? (app.automaticReader ? 'rich' : app.mode) : 'rich');
  app.automaticReader = preferred === 'rich' && !requestedMode && readFirst(opened.content, opened.bytes);
  app.mode = app.automaticReader ? 'reader' : preferred;
  app.split = false;
  // A pinned file is usually outside the open folder: opening it must not tear that folder down.
  if (!keepRoot && (!app.root || !isInside(opened.path, app.root))) {
    try {
      await setRoot(dirname(opened.path));
    } catch {
      // The file itself is open. Its folder was not granted, which is what happens when
      // the path is a symlink and the target's directory was never chosen.
    }
  }
  await mountEditor(opened.content, opened.position);
  setStatus('saved');
  updateTitle();
  await sidebar.setActive(opened.path);
}

async function openFolder(path) {
  if (typewriter?.isActive()) return;
  path ??= await api.pickFolder();
  if (!path || typewriter?.isActive()) return;
  await setRoot(path);
  if (!app.settings.sidebar) setPanel('sidebar', true);
}

async function openFileDialog(mode) {
  const paths = await api.pickDocuments();
  for (const path of paths) await openFile(path, { mode });
}

// Downloads a pasted link into the library folder and opens it. A repository comes down as a whole
// folder, so the sidebar is pointed at the book instead of the single file inside it.
async function openFromUrl() {
  const url = await prompt({
    title: '粘贴链接：GitHub 上的书、一个 Markdown 文件，或 X 上的帖子',
    value: '',
    okLabel: '下载并打开',
  });
  if (!url?.trim()) return;
  const allowHosts = [];
  const download = async () => {
    try {
      return await api.openFromUrl(url.trim(), allowHosts);
    } catch (error) {
      const text = String(error);
      const marker = 'NEED_PRIVATE\t';
      const at = text.indexOf(marker);
      if (at < 0 || allowHosts.length >= 3) throw error;
      const host = text.slice(at + marker.length).split(/\s/)[0];
      const ok = await api.confirm(
        '允许这一次访问本机或局域网',
        `「${host}」不在公网上。只在这一次下载里允许它，跳到别的内网地址还会再问。`,
        '允许这一次',
      );
      if (!ok) throw new Error('已取消');
      allowHosts.push(host);
      return download();
    }
  };
  try {
    // Two steps on purpose: point the sidebar at the book first, then open the entry document —
    // opening would otherwise narrow the folder down to wherever that one file happens to live.
    const result = await withProgress(download);
    if (result.root) await setRoot(result.root);
    await openFile(result.path);
    // 图片失败时这句话里有张数和重试办法，2.4 秒读不完。
    const imageFailures = result.kind === 'tweet' && result.skipped;
    toast(downloadNotice(result), imageFailures ? 8000 : undefined);
  } catch (error) {
    await api.confirm('没有下载成功', String(error), '知道了');
  }
}

async function newDocument(dir) {
  dir ??= app.root ?? (app.doc.path && dirname(app.doc.path));
  if (!dir) return api.newWindow();
  try {
    const path = await api.createDocument(dir);
    await sidebar.refreshDirs([dir]);
    await openFile(path);
    if (samePath(app.doc.path, path)) await sidebar.startRename(path);
  } catch (error) {
    toast(`无法新建文档：${error}`);
  }
}

function onRenamed(from, to) {
  from = portablePath(from);
  to = portablePath(to);
  app.documents = null;
  for (const tab of app.tabs) {
    const tabPath = tab.path && portablePath(tab.path);
    if (tabPath && (samePath(tabPath, from) || isInside(tabPath, from))) {
      const nextPath = to + tabPath.slice(from.length);
      if (tab.id === app.activeTabId) {
        const previousKey = tableDocKey();
        app.doc.path = nextPath;
        tab.path = nextPath;
        moveTableWidths(previousKey, tableDocKey());
        updateTitle();
        sidebar.setActive(app.doc.path);
      } else {
        moveTableWidths(tab.path, nextPath);
        tab.path = nextPath;
      }
    }
  }
  renderTabBar();
  // The shell moved the stored path; the panel only needs to redraw.
  if (app.pinned.some((item) => samePath(item.path, from) || isInside(item.path, from))) refreshPinned();
}

// Pinned files: a bookmark list above the tree. Nothing is copied, so the document under the row is
// the one on disk — unpinning removes the row and nothing else.

const isPinned = (path) => app.pinned.some((item) => samePath(item.path, path));

async function refreshPinned() {
  app.pinned = await api.listPinned().catch(() => app.pinned);
  sidebar.setPinned(app.pinned);
}

async function pinPath(path, { quiet = false } = {}) {
  try {
    await api.pinFile(path);
  } catch (error) {
    toast(`无法置顶：${error}`);
    return false;
  }
  await refreshPinned();
  if (!quiet) {
    if (app.settings.pinHintSeen) toast(`已置顶《${basename(path)}》`);
    else {
      api.setSetting('pinHintSeen', true);
      app.settings.pinHintSeen = true;
      toast('已置顶。以后打开的就是这份文件，在任何编辑器里的修改都是同一份。', 6000);
    }
  }
  return true;
}

async function pinCurrent() {
  if (!app.doc.path) return toast('先把这个文档保存到磁盘，再置顶');
  await pinPath(app.doc.path);
}

/** The ＋ in the pinned block: any number of documents from disk. */
async function pinFromDisk() {
  const paths = await api.pickDocuments();
  if (!paths.length) return;
  const before = app.pinned.length;
  for (const path of paths) await pinPath(path, { quiet: true });
  await refreshPinned();
  // Count what actually landed: pinning the same file twice is a no-op, not an addition.
  const added = app.pinned.length - before;
  if (added) toast(added === 1 ? '已置顶 1 个文件' : `已置顶 ${added} 个文件`);
  else toast('选中的文件已经在置顶里');
}

async function unpinPath(path) {
  const item = app.pinned.find((pinned) => samePath(pinned.path, path));
  try {
    await api.unpinFile(path);
  } catch (error) {
    return toast(`无法取消置顶：${error}`);
  }
  await refreshPinned();
  // Say where it still is: "取消置顶" must never read as "删掉".
  toast(`已取消置顶，文件还在 ${item?.dir ?? dirname(path)}`);
}

/** Points a pin at a file that moved; the position in the list is kept. */
async function relinkPinned(from) {
  const [path] = await api.pickDocuments();
  if (!path) return;
  try {
    await api.relinkPinned(from, path);
  } catch (error) {
    return toast(`无法重新定位：${error}`);
  }
  await refreshPinned();
  toast(`已重新定位到《${basename(path)}》`);
}

async function renameCurrent() {
  if (!app.doc.path) return saveAs();
  const name = basename(app.doc.path);
  const value = await prompt({ title: '重命名', value: name, okLabel: '重命名', selectEnd: splitExtension(name)[0].length });
  if (!value || value === name) return;
  try {
    const from = app.doc.path;
    const target = await api.renamePath(from, value);
    onRenamed(from, target);
    await sidebar.refreshDirs([dirname(target)]);
  } catch (error) {
    toast(`无法重命名：${error}`);
  }
}

// Modes, panels and focus

async function setMode(mode, split) {
  if (!app.editor || typewriter?.isActive()) return;
  const previous = app.editor;
  if (mode === 'reader') {
    if (app.pending) await save();
    else await app.saving;
    if (app.editor !== previous) return;
    if (app.pending) return toast('请先处理保存提示，再进入阅读模式。');
  }
  const snapshot = previous.snapshot();
  const revision = app.revision;
  const matches = app.editor.matches(app.doc.snapshot);
  // Unedited documents are shown exactly as stored on disk.
  const unchanged = matches && app.doc.raw;
  const content = (mode === 'source' || mode === 'reader') && unchanged
    ? app.doc.raw
    : await previous.getMarkdownAsync(snapshot);
  if (app.editor !== previous || typewriter?.isActive()) return;
  if (app.revision !== revision) return toast('文档刚有新的输入，请再切换一次。');
  const pane = app.mode === 'source' ? els.sourcePane : els.richPane;
  const ratio = pane.scrollTop / Math.max(1, pane.scrollHeight - pane.clientHeight);
  const position = previous.getPosition();
  if (mode === 'reader') {
    const headings = previous.headings();
    position.heading = headings[previous.activeHeading(headings)]?.text;
    position.progress = ratio;
  }
  const pending = app.pending;
  app.mode = mode;
  app.split = split;
  app.automaticReader = false;
  await mountEditor(content, mode === 'reader' ? position : undefined);
  // Edits not yet on disk must still be written, so the new editor doesn't match the disk.
  if (!matches) app.doc.snapshot = null;
  if (pending) onChange({ preserveDeletionGuard: true });
  const next = mode === 'source' ? els.sourcePane : els.richPane;
  if (mode !== 'reader') {
    const editor = app.editor;
    requestAnimationFrame(() => {
      if (app.editor !== editor || typewriter?.isActive()) return;
      const heading = previous.kind === 'reader' && editor.headings().find((item) => item.text === position.heading);
      if (heading) editor.scrollToHeading(heading);
      else next.scrollTop = ratio * (next.scrollHeight - next.clientHeight);
    });
  }
  app.editor.focus();
}

const glideAnimations = new WeakMap();

/**
 * FLIP: apply a layout change in one step, then let the document and the top bar glide from
 * where they were. Only `translate` animates, so it stays smooth on high-refresh displays.
 */
function glide(change) {
  const targets = [els.panes, els.modeSwitch, document.querySelector('.topbar-left'), document.querySelector('#topbar .actions')];
  if (!els.empty.hidden) targets.push(els.empty.querySelector('.empty-card'));
  const anchor = (target) =>
    target === els.panes
      ? (els.richPane.hidden ? els.sourcePane.querySelector('.cm-content') : els.editorRoot.querySelector('.milkdown')) ?? target
      : target;
  const before = targets.map((target) => anchor(target).getBoundingClientRect().left);
  for (const target of targets) glideAnimations.get(target)?.cancel();
  change();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const style = getComputedStyle(document.documentElement);
  const timing = {
    duration: parseFloat(style.getPropertyValue('--t-small')),
    easing: style.getPropertyValue('--ease').trim(),
  };
  targets.forEach((target, i) => {
    const dx = before[i] - anchor(target).getBoundingClientRect().left;
    if (Math.abs(dx) <= 0.5) return;
    const animation = target.animate([{ translate: `${dx}px 0` }, { translate: '0px 0' }], timing);
    glideAnimations.set(target, animation);
    if (target === els.panes) animation.finished.then(() => smoothCaret?.refresh(true), () => {});
  });
}

const isReader = () => app.mode === 'reader';
// Resolve visibility without persisting changes to the user's normal dock.
let typewriter;
// The layout controller applies once before the optional module resolves.
const panelsEnabled = () => !(typewriter?.isActive() ?? Boolean(loadTypewriter));
const sidebarVisible = () => panelsEnabled() && (isReader() ? app.readerSidebar : app.settings.sidebar !== false);
const outlineVisible = () => panelsEnabled() && !!app.settings.outline;

function applyPanels() {
  document.body.classList.toggle('sidebar-hidden', !sidebarVisible());
  document.body.classList.toggle('outline-open', outlineVisible());
  panelLayout.apply();
  smoothCaret?.refresh(true);
}

function setPanel(name, visible) {
  if (typewriter?.isActive()) return;
  const position = app.editor?.getPosition();
  const editor = app.editor;
  if (name === 'sidebar' && isReader()) {
    app.readerSidebar = visible;
    glide(applyPanels);
  } else {
    app.settings[name] = visible;
    glide(applyPanels);
    api.setSetting(name, visible);
  }
  if (name === 'outline' && visible) refreshOutline();
  if (position) requestAnimationFrame(() => { if (app.editor === editor) editor.setPosition(position); });
}

function setFocus(on) {
  app.focus = on;
  glide(() => {
    document.body.classList.toggle('focus', on);
    document.body.classList.remove('reveal-topbar');
    renderTabBar();
    panelLayout.apply();
  });
  app.editor?.focus();
}

// Mode switch (阅读 / 编辑 / 源码 / 分屏)

const currentMode = () => (app.split ? 'split' : app.mode);

function syncModeSwitch() {
  const buttons = [...els.modeSwitch.querySelectorAll('button[data-mode]')];
  const index = Math.max(0, buttons.findIndex((b) => b.dataset.mode === currentMode()));
  buttons.forEach((button, i) => {
    button.classList.toggle('on', i === index);
    button.setAttribute('aria-selected', String(i === index));
  });
  els.modeSwitch.querySelector('.thumb').style.transform = `translateX(${index * 100}%)`;
}

els.modeSwitch.addEventListener('click', (event) => {
  const mode = event.target.closest('button[data-mode]')?.dataset.mode;
  if (!mode || mode === currentMode() || !app.editor) return;
  setMode(mode === 'split' ? 'source' : mode, mode === 'split');
});

// Empty state: an untouched untitled document shows what you can do; typing just starts writing.

function setEmpty(on) {
  document.body.classList.toggle('empty', on);
  els.empty.hidden = !on;
}

function updateEmpty() {
  const empty =
    !app.doc.path &&
    !app.hasDraftContent &&
    !app.pending &&
    app.editor?.kind === 'rich' &&
    (app.editor.isEmpty ? app.editor.isEmpty() : app.editor.getMarkdown().trim() === '');
  if (empty) renderEmpty();
  setEmpty(empty);
}

function renderEmpty() {
  const row = (icon, label, hint, run) => {
    const button = document.createElement('button');
    button.className = 'empty-row';
    button.innerHTML = `${icons[icon]}<span class="label"></span><span class="hint"></span>`;
    button.querySelector('.label').textContent = label;
    button.querySelector('.hint').textContent = hint;
    button.addEventListener('click', run);
    return button;
  };
  // Two entries only: typing straight into the editor is the third way in and needs no button.
  $('empty-actions').replaceChildren(
    row('folder', '打开文件夹…', formatKeys('Mod+Shift+O'), () => run('open-folder')),
    row('download', '从链接打开…', 'GitHub · X', () => run('open-from-url')),
  );
  // Pinned files already have their own block in the sidebar; do not repeat them here.
  const recent = app.recentFiles.filter((path) => !isPinned(path)).slice(0, 5);
  $('empty-recent-label').hidden = !recent.length;
  $('empty-recent').replaceChildren(
    ...recent.map((path) => row('clock', basename(path), basename(dirname(path)), () => openFile(path))),
  );
}

document.addEventListener('mousemove', (event) => {
  if (!app.focus) return;
  const near = event.clientY < 48 || els.topbar.contains(event.target);
  document.body.classList.toggle('reveal-topbar', near);
});

// Outline and split preview

let outlineTimer;
function scheduleOutline() {
  if (!outlineVisible()) return;
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(refreshOutline, 300);
}

function refreshOutline() {
  if (!outlineVisible() || !app.editor) return;
  app.headings = app.editor.headings();
  outline.update(app.headings, app.editor.activeHeading(app.headings));
}

let previewTimer;
const previewCache = createPreviewCache();
function schedulePreview() {
  if (!app.preview || !app.editor) return;
  clearTimeout(previewTimer);
  const snapshot = app.editor.snapshot();
  previewTimer = setTimeout(async () => {
    if (!app.preview || !app.editor) return;
    const markdown = await app.editor.getMarkdownAsync(snapshot);
    if (!app.editor.matches(snapshot)) return;
    previewCache.apply(markdown, (next) => app.preview.setMarkdown(next));
  }, 250);
}

let scrollTimer;
let scrollFrame;
function onScroll(pane) {
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    if (outlineVisible() && app.editor) outline.setActive(app.editor.activeHeading(app.headings));
    if (app.preview && pane === els.sourcePane) {
      const ratio = pane.scrollTop / Math.max(1, pane.scrollHeight - pane.clientHeight);
      els.richPane.scrollTop = ratio * (els.richPane.scrollHeight - els.richPane.clientHeight);
    }
  });
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(rememberPosition, 800);
}
els.richPane.addEventListener('scroll', () => onScroll(els.richPane), { passive: true });
els.sourcePane.addEventListener('scroll', () => onScroll(els.sourcePane), { passive: true });

// Export

/** The document to export: the rich editor's, or the split view's preview (brought up to date). */
async function exportDocument() {
  if (app.editor?.kind === 'reader') {
    const root = document.createElement('div');
    root.style.cssText = 'position:absolute;left:-10000px;width:760px;visibility:hidden;pointer-events:none';
    document.body.append(root);
    let preview;
    try {
      const content = await (app.editor.getMarkdownAsync?.() ?? app.editor.getMarkdown());
      preview = await createRichEditor({
        ...editorOptions(), root, content, readonly: true, scroller: root,
      });
      return preview.view.state.doc;
    } finally {
      await preview?.destroy();
      root.remove();
    }
  }
  if (app.editor?.kind !== 'rich' && !app.preview) await setMode('rich', false);
  if (app.preview) {
    clearTimeout(previewTimer);
    previewCache.reset();
    const content = await (app.editor.getMarkdownAsync?.() ?? app.editor.getMarkdown());
    previewCache.apply(content, (markdown) => app.preview.setMarkdown(markdown));
  }
  return (app.editor.kind === 'rich' ? app.editor : app.preview).view.state.doc;
}

const exportTitle = () => (app.doc.path ? splitExtension(basename(app.doc.path))[0] : '未命名');
const exportDiagram = async (code) => (await import('./diagram.js')).renderMermaid(code, 'light');
/** Pictures draw Mermaid labels as plain SVG text; the default labels are the fallback. */
const imageDiagram = async (code) => {
  const { renderMermaid } = await import('./diagram.js');
  try {
    return await renderMermaid(code, 'light', { htmlLabels: false });
  } catch {
    return renderMermaid(code, 'light');
  }
};

/** The exported page as a string (images and math fonts embedded). */
async function buildExportHtml() {
  const doc = await exportDocument();
  const { buildHtml } = await import('./export.js');
  return buildHtml(doc, exportTitle(), {
    image: exportImageSource,
    diagram: exportDiagram,
  });
}

async function exportHtml() {
  let html;
  try {
    html = await buildExportHtml();
  } catch (error) {
    toast(`导出失败：${error}`);
    return;
  }
  try {
    if (await api.exportHtml(html, `${exportTitle()}.html`)) toast('已导出为网页');
  } catch (error) {
    toast(`导出失败：${error}`);
  }
}

/** The exported .docx, built from the same document walk as the HTML export. */
async function buildExportDocx() {
  const doc = await exportDocument();
  const { buildDocx } = await import('./docx.js');
  return buildDocx(doc, {
    title: exportTitle(),
    image: exportImageSource,
  });
}

async function exportWord() {
  let bytes;
  try {
    bytes = await buildExportDocx();
  } catch (error) {
    toast(`导出失败：${error}`);
    return;
  }
  try {
    if (await api.exportDocx(bytes, `${exportTitle()}.docx`)) toast('已导出为 Word');
  } catch (error) {
    toast(`导出失败：${error}`);
  }
}

/** The exported picture (PNG data, possibly in several segments), built from the same render as the HTML export. */
async function buildExportImage(options = {}) {
  const doc = await exportDocument();
  const { buildImage } = await import('./export-image.js');
  return buildImage(doc, {
    image: exportImageSource,
    diagram: imageDiagram,
    ...options,
  });
}

let exportingImage = false;

async function exportImage() {
  if (exportingImage) return toast('正在导出图片，请稍候');
  exportingImage = true;
  try {
    const { isBlankDoc } = await import('./export-image.js');
    if (isBlankDoc(await exportDocument())) return toast('文档是空的，没有可导出的内容');
    toast('正在生成图片…', 60000);
    let result;
    try {
      result = await buildExportImage();
    } catch (error) {
      return toast(`导出失败：${error?.message ?? error}`);
    }
    if (result.tooLong) return toast('文档太长，无法导出为图片，请改用“导出为 PDF”');
    let written;
    try {
      written = await saveImageParts(result.parts.map((part) => part.bytes), `${exportTitle()}.png`);
    } catch (error) {
      return toast(`导出失败：${error}`);
    }
    if (!written) return hideToast(); // Cancelled: nothing to say, as with the other exports.
    const count = result.parts.length;
    const downloaded = !isTauri();
    let message =
      count > 1
        ? `${downloaded ? '已下载' : '已导出为'} ${count} 张图片${downloaded ? '' : '（文档较长，已按段落分开）'}`
        : downloaded
          ? '已下载图片'
          : result.reduced
            ? `已导出为图片（文档较长，已按 ${result.scale} 倍清晰度输出）`
            : '已导出为图片';
    if (result.failed) message += `，有 ${result.failed} 张图片无法载入，已用占位框代替`;
    toast(message);
  } finally {
    exportingImage = false;
  }
}

/** Fills the print-only container with the fully rendered document. */
async function preparePrintDocument() {
  const doc = await exportDocument();
  const { preparePrint } = await import('./export.js');
  return preparePrint(doc, { image: exportImageSource, diagram: exportDiagram });
}

const printLock = createPrintLock();
const isLinux = navigator.userAgent.includes('Linux');

async function exportPdf() {
  if (printLock.active) return;
  const previousTitle = document.title;
  await printLock.run(async () => {
    const restore = () => {
      document.documentElement.classList.remove('printing');
      document.getElementById('print-root')?.setAttribute('aria-hidden', 'true');
      document.title = previousTitle;
    };
    try {
      const height = await preparePrintDocument();
      if (!height) throw new Error('没有排出可打印的页面');
      // Same on-screen print tree that already printed in full on a Mac. It stays up until the
      // native panel reports that it is done, then the editor comes back by itself.
      document.getElementById('print-root')?.removeAttribute('aria-hidden');
      document.documentElement.classList.add('printing');
      document.title = exportTitle();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      toast('在系统打印面板中选择“存储为 PDF”', 4000);
      const platform = isMac ? 'macos' : isLinux ? 'linux' : 'windows';
      await finishNativePrint(platform, {
        start: () => api.print(),
        listenAfterprint: (fn) => {
          window.addEventListener('afterprint', fn);
          return () => window.removeEventListener('afterprint', fn);
        },
        listenFinished: async (fn) => {
          const unlisten = await appWindow.listen('print-finished', (event) => fn(event.payload?.success !== false));
          return unlisten;
        },
      });
      restore();
    } catch (error) {
      restore();
      toast(`导出失败：${error?.message ?? error}`);
    }
  });
}

// Commands

const actions = {
  'new-tab': () => newTab(),
  'new-window': () => api.newWindow(),
  'new-document': () => newDocument(),
  'open-file': openFileDialog,
  'open-source-file': () => openFileDialog('source'),
  'open-folder': () => openFolder(),
  'open-from-url': openFromUrl,
  'quick-open': () => showPalette('files'),
  'command-palette': () => showPalette('all'),
  save: saveNow,
  'save-as': saveAs,
  'restore-history': restoreHistory,
  rename: renameCurrent,
  'pin-file': pinCurrent,
  'unpin-file': () => app.doc.path && unpinPath(app.doc.path),
  reveal: () => (app.doc.path || app.root) && api.reveal(app.doc.path ?? app.root),
  'reopen-tab': () => reopenClosedTab(),
  'next-tab': () => app.tabs.length >= 2 && switchToTab(stepTab(app.tabs, app.activeTabId, 1)),
  'prev-tab': () => app.tabs.length >= 2 && switchToTab(stepTab(app.tabs, app.activeTabId, -1)),
  'export-html': exportHtml,
  'export-word': exportWord,
  'export-pdf': exportPdf,
  'export-image': exportImage,
  // 菜单栏和「···」都只留这一项；四种格式在抽屉里，行为和文案不变。
  export: () =>
    openExportDrawer({
      run,
      onClose: () => app.editor?.focus(),
      remoteImages: app.allowRemoteImages,
      onRemoteImages: (enabled) => {
        app.allowRemoteImages = enabled;
        refreshRemoteImages();
      },
    }),
  tidy: () => tidyHint.run(),
  'ai-settings': () => openAiSettings(),
  settings: (layoutExpanded = false) =>
    openSettings({
      settings: app.settings,
      setPanel,
      layout: typewriter?.isActive() ? null : panelLayout,
      layoutExpanded,
      run,
      voice: voiceBridge,
      update: () => updater.status(),
      onClose: () => {
        voice?.refresh();
        app.editor?.focus();
      },
    }),
  // 语音和 AI 一样，表单在自己的面板里；设置列表只留一行摘要。
  'voice-settings': () =>
    openVoiceSettings({
      voice: voiceBridge,
      onClose: () => {
        voice?.refresh();
        app.editor?.focus();
      },
    }),
  'theme-toggle': toggleTheme,
  find: () => findbar.show(false),
  replace: () => findbar.show(app.mode !== 'reader'),
  'find-next': () => findbar.go(1),
  'find-previous': () => findbar.go(-1),
  'toggle-reader': () => setMode(app.mode === 'reader' ? 'rich' : 'reader', false),
  'toggle-source': () => setMode(app.mode === 'source' && !app.split ? 'rich' : 'source', false),
  'toggle-split': () => (app.split ? setMode('rich', false) : setMode('source', true)),
  'toggle-focus': () => setFocus(!app.focus),
  'toggle-sidebar': () => panelLayout.toggle('sidebar'),
  'toggle-outline': () => panelLayout.toggle('outline'),
  'panel-layout': () => actions.settings(true),
  'check-update': () => updater.check(false),
  changelog: () => api.openUrl(CHANGELOG_URL),
  website: () => api.openUrl(HOMEPAGE_URL),
  help: () => openHelp({ run, commands: availableCommands(), onClose: () => app.editor?.focus() }),
  licenses: () => openLicenses({ onClose: () => app.editor?.focus() }),
  // Handled by the shell (native menu items on macOS).
  'zoom-in': () => api.nativeAction('zoom-in'),
  'zoom-out': () => api.nativeAction('zoom-out'),
  'zoom-reset': () => api.nativeAction('zoom-reset'),
  fullscreen: () => api.nativeAction('fullscreen'),
  close: () => closeTab(),
  'close-window': () => appWindow.close(),
};
for (let digit = 1; digit <= 9; digit++) {
  actions[`tab-${digit}`] = () => {
    const target = tabAtShortcut(app.tabs, digit);
    if (target) switchToTab(target.id);
  };
}
for (const id of ['bold', 'italic', 'strikethrough', 'inline-code', 'undo', 'redo']) {
  actions[id] = () => app.editor?.command(id);
}

const readerEditingActions = new Set(['save', 'save-as', 'rename', 'tidy', 'bold', 'italic', 'strikethrough', 'inline-code', 'undo', 'redo']);

function availableCommands() {
  return typewriter?.isActive() ? COMMANDS.filter(c => typewriter.allows(c.id)) : COMMANDS;
}

function run(id) {
  if (typewriter?.isActive() && !typewriter.allows(id)) return;
  if (app.mode === 'reader' && readerEditingActions.has(id)) return;
  actions[id]?.();
}

function showPalette(mode) {
  const fileItem = (path) => ({
    title: basename(path),
    hint: app.root && isInside(path, app.root) ? relative(dirname(path), app.root) || basename(app.root) : dirname(path),
    run: () => openFile(path),
  });
  openPalette({
    mode,
    commands: [
      ...paletteCommands(run, availableCommands()),
      // Rewrite skills live here in both Rich Mode and Source Mode.
      ...(mode === 'all' && ai.available() && app.editor?.kind === 'rich' ? skillCommands(app.editor.view) : []),
      ...(mode === 'all' && ai.available() && app.editor?.kind === 'source' ? sourceSkillCommands(app.editor.view) : []),
    ],
    recent: app.recentFiles.filter((p) => !samePath(p, app.doc.path)).slice(0, 8).map(fileItem),
    files: async () => {
      if (typewriter?.isActive() || !app.root) return [];
      app.documents ??= await api.listDocuments(app.root).catch(() => []);
      return app.documents.map(fileItem);
    },
  });
}

function showMore(anchor) {
  const item = (id, checked) => {
    const command = COMMANDS.find((c) => c.id === id);
    return { label: command.title, hint: formatKeys(command.keys), checked, run: () => run(id) };
  };
  // Without a native menu bar (Windows, Linux), file actions live here too.
  const writing = typewriter?.isActive();
  const fileItems = isMac
    ? (writing ? [item('new-tab'), item('open-file'), 'separator'] : [])
    : [
        item('new-tab'),
        item('new-window'),
        item('open-file'),
        ...(writing ? [] : [item('open-source-file'), item('open-folder')]),
        item('open-from-url'),
        item('quick-open'),
        'separator',
        item('save'),
        item('save-as'),
        item('restore-history'),
        item('rename'),
        item('close'),
        'separator',
      ];
  const historyItems = isMac && (app.doc.path || app.doc.draftId) ? [item('restore-history'), 'separator'] : [];
  showMenu(
    [
      ...fileItems,
      ...historyItems,
      item('find'),
      item('replace'),
      item('tidy'),
      'separator',
      ...(writing ? [] : [
        item('toggle-source', app.mode === 'source' && !app.split),
        item('toggle-split', app.split),
      ]),
      item('toggle-focus', app.focus),
      ...(loadTypewriter ? [item('toggle-typewriter', typewriter.isActive())] : []),
      'separator',
      { label: '导出…', run: () => run('export') },
      'separator',
      item('reveal'),
      ...(!writing && app.doc.path
        ? [
            isPinned(app.doc.path)
              ? item('unpin-file')
              : item('pin-file'),
          ]
        : []),
      'separator',
      { label: '命令面板…', hint: formatKeys('Mod+K'), run: () => run('command-palette') },
      item('help'),
      item('changelog'),
      item('check-update'),
      // Preferences (theme, panels, AI, updates) live behind one entry instead of crowding this list.
      item('settings'),
    ],
    anchor,
  );
}

// Wiring

const sidebar = createSidebar(els.sidebarBody, {
  api,
  revealLabel: isMac ? '在访达中显示' : '在资源管理器中显示',
  onOpen: openFile,
  onOpenInNewWindow: (path) => api.openInNewWindow(path),
  onOpenFolder: openFolder,
  onOpenFile: () => run('open-file'),
  onOpenFromUrl: () => run('open-from-url'),
  onNewDocument: newDocument,
  onRenamed,
  onError: toast,
  // Pinned rows always open in place: switching the tree root would hide the folder being browsed.
  onOpenPinned: (path) => openFile(path, { keepRoot: true }),
  onPinFile: pinFromDisk,
  onPinPath: (path) => pinPath(path),
  onUnpinPinned: unpinPath,
  onRelinkPinned: relinkPinned,
  onRevealPinned: (path) => api.reveal(path),
});
const outline = createOutline(els.outline, { onSelect: (heading) => app.editor?.scrollToHeading(heading) });
tabBar = createTabBar(els.tabbar, {
  onSelect: (id) => switchToTab(id),
  onClose: (id) => closeTab(id),
  onCloseOthers: (id) => closeOtherTabs(id),
  onCloseRight: (id) => closeRightTabs(id),
  onNewTab: () => newTab(),
  onReopenTab: () => reopenClosedTab(),
  onOpenInNewWindow: (path) => api.openInNewWindow(path),
  onReveal: (path) => api.reveal(path),
  onReorder: (from, to) => {
    app.tabs = reorderTab(app.tabs, from, to);
    renderTabBar();
  },
  onRetrySave: () => {
    if (app.status === 'error') saveNow();
  else if (app.deletionGuard && els.banner.hidden && els.banner.querySelector('.tw-dismiss-deletion')) {
    els.banner.hidden = false;
    smoothCaret?.refresh(true);
  }
  },
  revealLabel: isMac ? '在访达中显示' : '在资源管理器中显示',
  hasClosedTabs: () => app.closedTabs.length > 0,
});
const panelLayout = createPanelLayout({
  getSettings: () => app.settings,
  isVisible: name => (name === 'sidebar' ? sidebarVisible() : outlineVisible()),
  persist: preferences => api.setSetting('panelLayout', preferences),
  setPanel,
  beforeChange: () => app.editor ? { editor: app.editor, position: app.editor.getPosition() } : null,
  afterChange: saved => { if (app.editor === saved.editor) saved.editor.setPosition(saved.position); },
  onError: () => toast('布局已调整，但未能保存偏好。请稍后重试。'),
});
const findbar = createFindbar($('findbar'), { getEditor: () => app.editor });
smoothCaret = installSmoothCaret({ getEditor: () => app.editor });
if (loadTypewriter) {
  const { createTypewriterMode, sourceCaret } = await loadTypewriter();
  typewriter = createTypewriterMode({
    panes: els.panes,
    getEditor: () => app.editor,
    onLayout: () => smoothCaret.refresh(true),
    onToggle: () => {
      applyPanels();
      refreshOutline();
    },
    syncNative: (active) => {
      api.nativeAction(active ? 'typewriter-on' : 'typewriter-off').catch(() => {});
    },
  });
  actions['toggle-typewriter'] = async () => {
    if (!app.editor) return;
    if (!typewriter.isActive() && currentMode() !== 'rich') {
      const tab = app.activeTabId;
      const mapCaret = sourceCaret(app.editor);
      await setMode('rich', false);
      if (app.activeTabId !== tab || app.editor?.kind !== 'rich' || typewriter.isActive()) return;
      if (mapCaret) typewriter.restore(app.editor, mapCaret(app.editor));
    }
    typewriter.toggle();
  };
  actions['theme-toggle'] = () => typewriter.isActive() ? typewriter.toggleLamp() : toggleTheme();
}
const updater = createUpdater($('update-banner'), {
  api,
  toast,
  beforeRestart: async () => {
    await save();
    rememberPosition();
  },
  onClose: () => app.editor?.focus(),
});

// A window left open for days never runs the launch check twice, so look again whenever the user
// comes back to it and on a timer while it stays in front. The shell gates the requests (half an
// hour after one that answered, ten minutes after one that failed), so these are cheap. The nudge
// is shorter than the gate on purpose: a timer aligned with it would drift just past the boundary
// and end up checking every other tick.
window.addEventListener('focus', () => updater.recheck());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') updater.recheck();
});
setInterval(() => {
  if (document.visibilityState === 'visible') updater.recheck();
}, 5 * 60 * 1000);

const buttons = {
  'toggle-sidebar': [icons.sidebar, null, () => run('toggle-sidebar')],
  'sidebar-search': [icons.search, `快速打开（${formatKeys('Mod+P')}）`, () => run('quick-open')],
  'toggle-outline': [icons.outline, null, () => run('toggle-outline')],
  'open-more': [icons.more, '更多', (event) => showMore(event.currentTarget)],
};
for (const [id, [icon, title, onClick]] of Object.entries(buttons)) {
  $(id).innerHTML = icon;
  if (title) $(id).title = title;
  $(id).addEventListener('click', onClick);
}

// Appearance and layout preferences live in 设置; panel visibility remains in the toolbar.
document.querySelector('#empty-state .empty-icon').innerHTML = icons.file;
$('exit-focus').addEventListener('click', () => setFocus(false));
els.status.addEventListener('click', () => {
  if (app.status === 'error') saveNow();
  else if (app.deletionGuard && els.banner.hidden && els.banner.querySelector('.tw-dismiss-deletion')) {
    els.banner.hidden = false;
    smoothCaret?.refresh(true);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (findbar.open) findbar.close();
  else if (app.focus) setFocus(false);
});

const dropOverlay = $('drop-overlay');
function unsupportedDrop() {
  toast(typewriter?.isActive() ? '支持拖入 Markdown 或纯文本文稿。' : '支持拖入 Markdown、纯文本文件或文件夹。');
}
function showDrop(hint) {
  const writing = typewriter?.isActive();
  if (writing && hint?.folders) hint = { ...hint, folders: false };
  const message = hint?.folders && hint?.files ? '松开打开文件和文件夹'
    : hint?.folders ? '松开打开文件夹'
    : hint?.files ? '松开打开文档'
    : hint?.images && app.mode === 'rich' ? '松开插入图片'
    : hint?.generic ? (writing ? '松开打开文档' : '松开打开文件或文件夹')
    : hint ? (writing ? '请拖入 Markdown 或纯文本文稿' : '请拖入 Markdown、纯文本文件或文件夹') : '';
  dropOverlay.querySelector('.drop-message').textContent = message;
  dropOverlay.classList.toggle('unsupported', !!hint && !hint.generic && !hint.files && !hint.folders && (!hint.images || app.mode !== 'rich'));
  dropOverlay.hidden = !message;
}
api.on('file-drop-hover', showDrop);
api.on('file-drop-unsupported', unsupportedDrop);
api.on('file-drop-images', (images) => {
  if (app.mode !== 'rich') return toast('切到编辑模式后可拖入图片。');
  const editor = app.editor?.view;
  if (!editor?.editable) return;
  const transfer = new DataTransfer();
  for (const { data, name } of images) {
    const [header, bytes] = data.split(',', 2);
    transfer.items.add(new File([Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0))],
      name || '图片.png', { type: header.slice(5).split(';')[0] }));
  }
  editor.focus();
  editor.dom.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
});

// Finder drops are opened by the native WKWebView hook; HTML5 stays responsible for image insertion.
document.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  const items = [...event.dataTransfer.items].filter((item) => item.kind === 'file');
  const imageDrop = items.length && items.every((item) => item.type.startsWith('image/'));
  if (imageDrop && app.mode === 'rich' && event.target.closest('#editor')) return;
  showDrop(imageDrop ? { images: items.length } : { generic: true });
});
document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) showDrop(null); });
window.addEventListener('blur', () => showDrop(null));
document.addEventListener('drop', (event) => {
  showDrop(null);
  const files = [...(event.dataTransfer?.files ?? [])];
  if (!files.length || (app.mode === 'rich' && event.target.closest('#editor') &&
      files.every((file) => file.type.startsWith('image/')))) return;
  event.preventDefault();
  event.stopPropagation();
  unsupportedDrop();
}, true);
document.addEventListener('dragover', (event) => event.preventDefault());

api.on('menu', run);
api.on('open-path', ({ path, isDir, tabId }) => {
  showDrop(null);
  if (tabId && app.tabs.some((tab) => tab.id === tabId)) return switchToTab(tabId);
  if (isDir && typewriter?.isActive()) return unsupportedDrop();
  return isDir ? openFolder(path) : openFile(path);
});
api.on('open-paths', ({ paths }) => {
  showDrop(null);
  if (!Array.isArray(paths)) return;
  for (const path of paths) void openFile(path);
});
api.on('fs-changed', async ({ docChanged, dirs, changedPaths }) => {
  app.documents = null;
  await sidebar.refreshDirs(dirs);
  if (Array.isArray(changedPaths) && changedPaths.length) {
    for (const tab of app.tabs) {
      if (tab.id !== app.activeTabId && tab.path && changedPaths.some((p) => samePath(p, tab.path))) {
        tab.diskChanged = true;
      }
    }
  }
  if (!docChanged || !app.doc.path || app.status === 'conflict') return;
  const seenRevision = app.revision;
  await app.saving;
  const check = await api.checkDocument().catch(() => null);
  if (!check || check.status === 'unchanged') return;
  if (check.status === 'missing') return showConflict('missing');
  if (app.pending || app.revision !== seenRevision) return showConflict('changed');
  await reloadFromDisk(seenRevision);
  toast('文件已在其他程序中修改，已载入最新内容');
});
api.on('close-requested', ({ quitting }) =>
  enqueueTabOp(async () => {
    const activeCheck = await confirmActiveTabClose({ quitting });
    if (!activeCheck.ok) return api.cancelQuit();
    rememberPosition();
    const others = app.tabs.filter((tab) => tab.id !== app.activeTabId && tabNeedsAttention(tab));
    for (const tab of others) {
      await switchToTabInternal(tab.id);
      const check = await confirmActiveTabClose({ quitting });
      if (!check.ok) return api.cancelQuit();
      rememberPosition();
    }
    api.closeWindow();
  }),
);
appWindow.onFocusChanged(({ payload: focused }) => {
  if (!focused) {
    save();
    rememberPosition();
  } else {
    // The native window event is the reliable one on macOS: DOM focus alone can be missed when the
    // app is brought back from the Dock. The shell's gate keeps this from becoming a request storm.
    updater.recheck();
  }
});
appWindow.onResized(async () => {
  document.documentElement.classList.toggle('fullscreen', await appWindow.isFullscreen());
});

function setupWindowControls() {
  const controls = $('window-controls');
  controls.hidden = false;
  const maximize = controls.querySelector('.maximize');
  controls.querySelector('.minimize').innerHTML = icons.minimize;
  controls.querySelector('.close').innerHTML = icons.closeWindow;
  const sync = async () => {
    const maximized = await appWindow.isMaximized();
    maximize.innerHTML = maximized ? icons.restore : icons.maximize;
    maximize.title = maximized ? '还原' : '最大化';
  };
  controls.querySelector('.minimize').addEventListener('click', () => appWindow.minimize());
  maximize.addEventListener('click', () => appWindow.toggleMaximize());
  controls.querySelector('.close').addEventListener('click', () => appWindow.close());
  appWindow.onResized(sync);
  sync();
}

// Startup

const init = await api.init();
document.documentElement.classList.add(init.platform);
if (!isMac) {
  installShortcuts({ run, isRichEditor: () => app.editor?.kind === 'rich', hasMultipleTabs: () => app.tabs.length >= 2 });
} else {
  // macOS: native menu handles Cmd+T/W/Shift+W; handle Cmd+1..9 and Ctrl+Tab directly in page.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing || app.tabs.length < 2) return;
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.code === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        run(event.shiftKey ? 'prev-tab' : 'next-tab');
        return;
      }
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && /^Digit[1-9]$/.test(event.code)) {
        event.preventDefault();
        event.stopPropagation();
        run(`tab-${event.code.slice(5)}`);
      }
    },
    true,
  );
}
if (init.platform === 'windows') setupWindowControls();
app.settings = { ...app.settings, ...init.settings };
tableWidths = { ...(init.settings?.tableWidths ?? {}) };
// One-time tips: each shows once per profile and is remembered locally (no telemetry). Created
// after the settings merge so the object it writes to is the one the page keeps using.
const hints = createHints({ settings: app.settings, persist: (key, value) => api.setSetting(key, value), toast });
// The empty screen's low-key line is static markup; fill in the platform's key names once.
const emptyHint = $('empty-hint');
emptyHint.querySelector('.keys').textContent =
  `${formatKeys('Mod+K')} 命令面板 · ${formatKeys('Mod+P')} 快速打开`;
emptyHint.querySelector('button').addEventListener('click', () => run('command-palette'));
// The store is the truth; the value mirrored in localStorage only covered the first paint.
initTheme(init.settings?.theme);
app.recentFiles = init.recentFiles;
// Ask the shell once, before any editor mounts, whether AI is configured.
await ai.refresh();
// 语音按钮只在配置好识别服务时出现；AI 的 Key 变了也要重新判断（语音可以借它）。
voice = createVoiceInput({ getEditor: () => app.editor });
els.panes.appendChild(voice.element);
await voice.refresh();
onAiChange(() => voice.refresh());
applyPanels();
sidebar.setRecent(init.recentFiles, init.recentFolders);
app.pinned = init.pinnedFiles ?? [];
sidebar.setPinned(app.pinned);

await api.activateTab(app.activeTabId).catch(() => {});
const startup = init.startup;
if (startup.kind === 'file') await openFile(startup.path, { mode: startup.mode });
else if (startup.kind === 'folder') {
  if (typewriter?.isActive()) toast('打字机模式下请直接打开文稿。');
  else await setRoot(startup.path);
}
if (startup.kind === 'draft') {
  app.doc.draftId = startup.id;
  app.hasDraftContent = true;
  await mountEditor(startup.content);
  setStatus('draft');
  toast('已恢复上次未保存的草稿');
}
if (Array.isArray(init.queuedPaths)) {
  for (const path of init.queuedPaths) await openFile(path);
}
if (!app.editor) await mountEditor('');
updateTitle();
renderTabBar();
updateGuard();
app.editor.focus();
// Check immediately on launch: Rust starts a mirror-first background check during app setup,
// so an available release opens the centered update modal right away.
updater.recheck();

// Lets tests/scenarios.sh drive the editor through ProseMirror's own input handling.
window.__mdpadDebug = app;
// Lets tests check the export output without a save dialog.
window.__mdpadExport = { html: buildExportHtml, print: preparePrintDocument, docx: buildExportDocx, image: buildExportImage };
