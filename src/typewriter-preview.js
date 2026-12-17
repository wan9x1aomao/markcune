// Browser-only shell for the Vite ?typewriter preview. Paths identify localStorage
// entries and are never passed to the filesystem. Load before importing main.js.
import { detectDestructiveDeletion } from './autosave-recovery.js';

const sample = `# MarkCune · 2027 新年随想
> 岁序更替，笔耕不辍。在数字与复古的交融中，重拾敲击的诗意。

- **沉浸式写作**：机械打字机的击键触感、墨香与节奏
- **Markdown 支持**：实时排版 \`# 标题\`、\`**粗体**\`、\`> 引用\` 与列表
- **声效联动**：敲击清脆、段末回车铃声，沉浸式创作体验

## 岁序常易，万象更新
在时间的轴线上，留下一页真实墨痕。

2027 元旦快乐，万象更新`;

const root = '/浏览器草稿/';
const welcome = root + 'MarkCune';
const prefix = 'mdpad-typewriter-preview:';
const activeKey = prefix + 'active';
const tabs = new Map();
let active;
const current = () => tabs.get(active);
const paths = () => [...new Set([welcome, ...Object.keys(localStorage)
  .filter((key) => key.startsWith(prefix + root)).map((key) => key.slice(prefix.length))])];

if (localStorage.getItem('mdpad-typewriter-active') === null) localStorage.setItem('mdpad-typewriter-active', 'true');

function nextPath() {
  let i = 1;
  while (localStorage.getItem(prefix + root + '草稿 ' + i) !== null) i++;
  return root + '草稿 ' + i;
}

function persist(content) {
  const path = current() ?? nextPath();
  localStorage.setItem(prefix + path, content);
  tabs.set(active, path);
  localStorage.setItem(activeKey, path);
  return path;
}

// A refresh can land between the last keystroke and the editor's debounced autosave.
addEventListener('pagehide', () => {
  const app = window.__mdpadDebug;
  if (!app?.pending || !app.editor || app.deletionGuard) return;
  const text = app.editor.getMarkdown();
  const previous = app.doc.path ? app.doc.raw : app.doc.saved;
  if (!detectDestructiveDeletion(previous, text).destructive) persist(text);
});

function download(content, name, type) {
  const href = URL.createObjectURL(new Blob([content], { type }));
  Object.assign(document.createElement('a'), { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
  return true;
}

const callbacks = new Map();
let id = 0;
let menu;
let printed;
addEventListener('keydown', (event) => {
  if (!menu || event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return;
  const shortcuts = event.shiftKey
    ? { KeyS: 'save-as', KeyY: 'toggle-typewriter', KeyD: 'theme-toggle' }
    : { KeyS: 'save-as', KeyT: 'new-tab', KeyK: 'command-palette' };
  const action = shortcuts[event.code];
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  menu({ payload: action });
}, true);

window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, token) => callbacks.delete(token) };
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
  transformCallback(fn) { callbacks.set(++id, fn); return id; },
  unregisterCallback(token) { callbacks.delete(token); },
  convertFileSrc() { return ''; },
  async invoke(cmd, args = {}, options) {
    switch (cmd) {
      case 'plugin:event|listen':
        if (args.event === 'menu') menu = callbacks.get(args.handler);
        if (args.event === 'print-finished') printed = callbacks.get(args.handler);
        return args.handler;
      case 'window_init': {
        const path = localStorage.getItem(activeKey);
        return {
          platform: 'browser', settings: { sidebar: false, outline: false, theme: localStorage.getItem('mdpad-theme') || 'light', hintFolderSeen: true },
          recentFiles: [], recentFolders: [], pinnedFiles: [],
          startup: { kind: 'file', path: paths().includes(path) ? path : welcome, mode: 'rich' },
        };
      }
      case 'read_document': {
        active = args.tabId;
        const path = args.path;
        const content = localStorage.getItem(prefix + path) ?? (path === welcome ? sample : '');
        tabs.set(active, path);
        localStorage.setItem(activeKey, path);
        return { path, content, position: { mode: 'rich', anchor: Number.MAX_SAFE_INTEGER }, bytes: content.length };
      }
      case 'activate_tab':
        active = args.tabId;
        if (current()) localStorage.setItem(activeKey, current());
        return;
      case 'close_tab': return tabs.delete(args.tabId);
      case 'create_document': {
        const path = nextPath();
        localStorage.setItem(prefix + path, '');
        return path;
      }
      case 'rename_path': {
        const path = root + args.name;
        if (!args.name || /[\\/]/.test(args.name) || paths().includes(path)) throw new Error('名称无效或已存在');
        localStorage.setItem(prefix + path, localStorage.getItem(prefix + args.path) ?? sample);
        localStorage.removeItem(prefix + args.path);
        for (const [tab, old] of tabs) if (old === args.path) tabs.set(tab, path);
        if (current() === path) localStorage.setItem(activeKey, path);
        return path;
      }
      case 'open_from_url':
      case 'pin_file': throw new Error('此操作需要 MarkCune 桌面版');
      case 'list_dir': return paths().map((path) => ({ name: path.slice(root.length), path, isDir: false }));
      case 'list_documents': return paths();
      case 'draft_write': return persist(args.content);
      case 'draft_delete':
        if (current()) localStorage.removeItem(prefix + current());
        return tabs.delete(active);
      case 'write_document':
        persist(args.content);
        return { status: 'saved' };
      case 'save_as':
        download(args.content, (current() ?? welcome).slice(root.length).replace(/\.md$/i, '') + '.md', 'text/markdown;charset=utf-8');
        return null; // A download does not associate a draft with a disk file.
      case 'new_window': return menu?.({ payload: 'new-tab' });
      case 'confirm': return confirm(args.message);
      case 'confirm_close_draft': return confirm('丢弃这份浏览器草稿并关闭？') ? 'discard' : 'cancel';
      case 'pick_documents':
      case 'list_pinned': return [];
      case 'ai_status': return { hasKey: false, completion: false };
      case 'voice_status': return { hasKey: false, ready: false };
      case 'update_status': return { currentVersion: 'dev' };
      case 'plugin:app|version': return 'dev';
      case 'print_page':
        window.print();
        return printed?.({ payload: { success: true } });
      case 'export_html': return download(args.html, args.name, 'text/html;charset=utf-8');
      case 'export_docx': return download(args, decodeURIComponent(options.headers['x-file-name']), 'application/octet-stream');
      default: return null;
    }
  },
};
