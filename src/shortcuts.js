// Keyboard shortcuts on Windows and Linux, which have no native menu bar to handle them.
// macOS gets these from the native menu (src-tauri/src/main.rs).
import { COMMANDS } from './commands.js';

// Shortcuts that live only in the native menu on macOS.
const EXTRA = {
  'Mod+N': 'new-window',
  'Mod+K': 'command-palette',
  'Mod+G': 'find-next',
  'Mod+Shift+G': 'find-previous',
  'Mod+=': 'zoom-in',
  'Mod+-': 'zoom-out',
  'Mod+0': 'zoom-reset',
  'Mod+Tab': 'next-tab',
  'Mod+Shift+Tab': 'prev-tab',
  'Mod+1': 'tab-1',
  'Mod+2': 'tab-2',
  'Mod+3': 'tab-3',
  'Mod+4': 'tab-4',
  'Mod+5': 'tab-5',
  'Mod+6': 'tab-6',
  'Mod+7': 'tab-7',
  'Mod+8': 'tab-8',
  'Mod+9': 'tab-9',
  F11: 'fullscreen',
  // Windows/Linux have no Help menu; F1 is the desktop convention people try first.
  F1: 'help',
};
// The editors already handle these themselves in rich mode.
const EDITOR_KEYS = new Set(['bold', 'italic', 'strikethrough', 'inline-code']);
const MULTI_TAB_ONLY = new Set(['next-tab', 'prev-tab', 'tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5', 'tab-6', 'tab-7', 'tab-8', 'tab-9']);

const CODE_KEYS = {
  Tab: 'Tab',
  Slash: '/',
  Comma: ',',
  Equal: '=',
  Minus: '-',
  NumpadAdd: '=',
  NumpadSubtract: '-',
  Numpad0: '0',
};

function keyOf(event) {
  const code = event.code;
  let key = CODE_KEYS[code] ?? (/^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : event.key);
  if (/^F\d+$/.test(event.key)) key = event.key;
  const parts = [];
  if (event.ctrlKey) parts.push('Mod');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

/** `run(id)` runs a command; `isRichEditor()` tells whether the editor handles formatting keys. */
export function installShortcuts({ run, isRichEditor, hasMultipleTabs = () => false }) {
  const table = { ...EXTRA };
  for (const command of COMMANDS) {
    if (command.keys) table[command.keys.replace('Ctrl+', 'Mod+')] = command.id;
  }
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing || event.metaKey) return;
      const id = table[keyOf(event)];
      if (!id || (EDITOR_KEYS.has(id) && isRichEditor())) return;
      if (MULTI_TAB_ONLY.has(id) && !hasMultipleTabs()) return;
      event.preventDefault();
      event.stopPropagation();
      run(id);
    },
    true,
  );
}
