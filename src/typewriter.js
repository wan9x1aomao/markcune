import './typewriter.css';
export { sourceCaret } from './typewriter-position.js';
import { icons } from './icons.js';
import { icons as machineIcons } from './typewriter-icons.js';
import { formatKeys } from './ui.js';
import { isDark, onThemeChange } from './theme.js';
import { createTypewriterAudio } from './typewriter-audio.js';
import { createMachine } from './typewriter-machine.js';

const prefix = 'mdpad-typewriter-';
// One small fibre tile, generated only on first activation. The flat sheet
// and the wrapped part of the paper travel under the same illumination.
let paper;
function paperTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return 'none';
  const tile = ctx.createImageData(128, 128);
  for (let i = 0; i < tile.data.length; i += 4) {
    const light = Math.random() > .47;
    tile.data[i] = light ? 255 : 58;
    tile.data[i + 1] = light ? 247 : 36;
    tile.data[i + 2] = light ? 223 : 11;
    tile.data[i + 3] = Math.random() * (light ? 7 : 9);
  }
  ctx.putImageData(tile, 0, 0);
  return 'url("' + canvas.toDataURL() + '")';
}

function read(key, choices, fallback = choices[0]) {
  try {
    const value = localStorage.getItem(prefix + key);
    if (choices.includes(value)) return value;
  } catch {}
  return fallback;
}
function store(key, value) {
  try { localStorage.setItem(prefix + key, value); } catch {}
}

const choices = {
  size: { compact: '精简', standard: '标准', classic: '三排', full: '全键' },
  finish: { green: '复古绿', crimson: '故宫红', christmas: '圣诞夜' },
  ink: { black: '墨黑', vermilion: '朱砂红' },
};

function buildControls() {
  const controls = document.createElement('div');
  controls.id = 'tw-controls';
  controls.hidden = true;
  controls.innerHTML = `
    <button id="tw-lamp" type="button" class="icon-button" aria-label="台灯">${machineIcons.deskLamp}</button>
    <div class="tw-sound-group">
      <button id="tw-sound" type="button" aria-label="打字音效"></button>
      <button id="tw-options" type="button" aria-label="打字机设置" title="主题与打字机设置" aria-expanded="false" aria-controls="tw-settings">${icons.down}</button>
    </div>
    <section id="tw-settings" role="group" aria-label="打字机设置" hidden>
      <div class="tw-heading">打字机<button class="icon-button" type="button" data-close title="关闭设置" aria-label="关闭设置">${icons.close}</button></div>
      ${[['finish','主题'], ['size','机身'], ['ink','色带']].map(([key,label]) => `
        <div class="tw-row" role="group" aria-label="${label}"><span>${label}</span>
          <div class="tw-choices">${Object.entries(choices[key]).map(([value, name]) => `
            <button type="button" data-pref="${key}" value="${value}">${name}</button>`).join('')}
          </div>
        </div>`).join('')}
      <label class="tw-row">音量<input type="range" min="0" max="100" aria-label="音量"><output></output></label>
      <button type="button" id="tw-exit">退出打字机模式<span>${formatKeys('Mod+Shift+Y')}</span></button>
    </section>`;
  document.getElementById('toggle-outline').before(controls);
  return controls;
}

export function createTypewriterMode({ panes, getEditor, onLayout, onToggle, syncNative }) {
  const audio = createTypewriterAudio();
  const settings = {
    size: read('size', Object.keys(choices.size), 'standard'),
    finish: read('finish', Object.keys(choices.finish)),
    ink: read('ink', Object.keys(choices.ink)),
  };
  const controls = buildControls();
  const panel = controls.querySelector('#tw-settings');
  const options = controls.querySelector('#tw-options');
  const sound = controls.querySelector('#tw-sound');
  const lamp = controls.querySelector('#tw-lamp');
  // The photographed shade and the accessible toolbar button share one switch.
  const shade = document.createElement('div');
  shade.className = 'tw-desk-lamp';
  shade.setAttribute('aria-hidden', 'true');
  shade.addEventListener('pointerdown', e => e.preventDefault());
  shade.addEventListener('click', () => lamp.click());
  // Banners and the find bar move the panes, but the photographed lamp is fixed.
  const shadePosition = new ResizeObserver(() => {
    shade.style.setProperty('--pane-top', panes.getBoundingClientRect().top + 'px');
  });
  const volume = panel.querySelector('input');
  const output = panel.querySelector('output');
  let active = read('active', ['true', '1', 'false'], 'false') !== 'false';
  let lampTheme = read('lamp', ['light', 'dark'], null);
  let audible = read('sound', ['1', '0']) !== '0';
  let level = 50;
  try {
    const saved = Number(localStorage.getItem(prefix + 'volume'));
    if (saved > 0 && saved <= 100) level = saved;
  } catch {}
  let machine;
  let lastSize = settings.size === 'full' ? 'standard' : settings.size;

  function changeSize(value) {
    if (value !== 'full') lastSize = value;
    select('size', value);
  }

  function caretVisible(editor) {
    const view = editor?.view;
    if (!view || view.isDestroyed || editor.kind !== 'rich') return false;
    const caret = view.coordsAtPos(view.state.selection.head);
    const bounds = view.dom.closest('.pane').getBoundingClientRect();
    return caret.bottom >= bounds.top && caret.top <= bounds.bottom;
  }

  function select(key, value) {
    const follow = key !== 'ink' && caretVisible(getEditor());
    settings[key] = value;
    store(key, value);
    syncLayout();
    if (follow) machine?.reveal();
  }

  function syncLayout() {
    document.body.classList.toggle('typewriter-mode', active);
    // The built-in editor carets advance in discrete stops and stay clipped to
    // their own scroll pane. Leave the app's normal smooth cursor untouched.
    panes.toggleAttribute('data-native-caret', active);
    controls.hidden = !active;
    if (active) {
      if (!shade.isConnected) {
        panes.append(shade);
        shadePosition.observe(panes);
      }
      updateLamp();
      const { size, ink, finish } = settings;
      panes.style.setProperty('--tw-grain', paper ??= paperTexture());
      Object.assign(document.body.dataset, { twSize: size, twInk: ink, twFinish: finish });
      machine ??= createMachine({
        panes, getEditor, audio, caretVisible,
        expand: () => changeSize(settings.size === 'full' ? lastSize : 'full'),
        changeSize, sizes: Object.keys(choices.size),
      });
      machine.render(finish, size);
      for (const b of panel.querySelectorAll('[data-pref]')) {
        b.setAttribute('aria-pressed', String(settings[b.dataset.pref] === b.value));
      }
    } else {
      showPanel(false);
      machine?.destroy();
      machine = null;
      shadePosition.disconnect();
      shade.remove();
      audio.stop();
      panes.style.removeProperty('--tw-grain');
      for (const name of ['twSize', 'twInk', 'twFinish', 'twLamp']) delete document.body.dataset[name];
    }
    onLayout();
  }

  function updateSound() {
    const value = audible ? level : 0;
    audio.setVolume(value / 100);
    sound.innerHTML = (audible ? machineIcons.bell : machineIcons.bellOff) + '<span>音效' + (audible ? '开' : '关') + '</span>';
    sound.setAttribute('aria-pressed', String(audible));
    sound.title = audible ? '关闭打字音效' : '开启打字音效';
    volume.value = String(value);
    output.value = value + '%';
  }

  function showPanel(visible) {
    panel.hidden = !visible;
    options.setAttribute('aria-expanded', String(visible));
    if (visible) {
      const right = innerWidth - options.getBoundingClientRect().right;
      panel.style.right = Math.max(8, Math.min(right, innerWidth - panel.offsetWidth - 8)) + 'px';
    }
  }

  function toggle() {
    const editor = getEditor();
    const follow = active && caretVisible(editor);
    active = !active;
    store('active', active);
    syncNative(active);
    syncLayout();
    onToggle();
    editor?.focus();
    machine?.reveal();
    if (follow) requestAnimationFrame(() => {
      if (active || getEditor() !== editor || editor.view.isDestroyed || editor.view.composing) return;
      if (!caretVisible(editor)) editor.view.dispatch(editor.view.state.tr.scrollIntoView());
    });
  }

  function restore(editor, position) {
    const { doc, selection } = editor.view.state;
    if (position?.mode !== 'rich') position = { mode: 'rich', anchor: doc.content.size };
    editor.setPosition(position);
    // Crepe list views restore the selection captured while mounting on the
    // first frame. Repair only that stale restore, never a subsequent edit.
    if (!editor.view.dom.querySelector('.milkdown-list-item-block')) return;
    requestAnimationFrame(() => {
      if (getEditor() !== editor || !active || editor.view.composing) return;
      const state = editor.view.state;
      if (state.doc === doc && state.selection.eq(selection)) {
        editor.setPosition(position);
        machine?.reveal();
      }
    });
  }

  function editorChanged() {
    showPanel(false);
    if (active) {
      syncLayout();
      machine?.reset();
      machine?.reveal();
    }
  }

  // Use the current app theme only until the writer sets a lamp preference.
  // Never write the global theme or disable its system-following setting.
  function updateLamp() {
    if (!active) return;
    const dark = lampTheme ? lampTheme === 'dark' : isDark();
    document.body.dataset.twLamp = dark ? 'dark' : 'light';
    lamp.setAttribute('aria-pressed', String(!dark));
    shade.title = lamp.title = (dark ? '开灯' : '关灯') + '（' + formatKeys('Mod+Shift+D') + '）';
  }
  function toggleLamp() {
    lampTheme = document.body.dataset.twLamp === 'dark' ? 'light' : 'dark';
    store('lamp', lampTheme);
    updateLamp();
  }
  onThemeChange(updateLamp);
  lamp.addEventListener('click', () => {
    toggleLamp();
    getEditor()?.focus();
  });
  options.addEventListener('click', () => {
    showPanel(panel.hidden);
    if (panel.hidden) getEditor()?.focus();
    else panel.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  });
  sound.addEventListener('click', () => {
    audible = !audible;
    store('sound', audible ? '1' : '0');
    updateSound();
    if (audible) audio.play('KeyA');
    getEditor()?.focus();
  });
  volume.addEventListener('input', () => {
    audible = volume.valueAsNumber > 0;
    if (audible) level = volume.valueAsNumber;
    store('volume', level);
    store('sound', audible ? '1' : '0');
    updateSound();
  });
  volume.addEventListener('change', () => audio.play('KeyA'));
  panel.addEventListener('click', (event) => {
    const b = event.target.closest('button');
    if (!b) return;
    const key = b.dataset.pref;
    if (key === 'size') changeSize(b.value);
    else if (key) select(key, b.value);
    else if (b.id === 'tw-exit') toggle();
    else {
      showPanel(false);
      getEditor()?.focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!panel.hidden && !panel.contains(event.target) && !options.contains(event.target)) showPanel(false);
  }, true);
  document.addEventListener('keydown', (event) => {
    if (panel.hidden || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    showPanel(false);
    getEditor()?.focus();
  }, true);
  controls.addEventListener('focusout', (event) => {
    if (!panel.hidden && event.relatedTarget && !controls.contains(event.relatedTarget)) showPanel(false);
  });
  window.addEventListener('resize', () => { if (!panel.hidden) showPanel(true); });

  updateSound();
  if (active) {
    document.body.classList.add('typewriter-mode');
    updateLamp();
  }
  const excludedCommands = new Set([
    'open-source-file', 'toggle-reader', 'toggle-source', 'toggle-split',
    'open-folder', 'new-document', 'toggle-sidebar', 'toggle-outline', 'panel-layout',
    'pin-file', 'unpin-file',
  ]);
  // macOS shares a single menu bar among all windows.
  window.addEventListener('focus', () => syncNative(active));
  syncNative(active);
  return { toggle, toggleLamp, editorChanged, restore, isActive: () => active, allows: id => !excludedCommands.has(id) };
}
