// Exercise the same MarkCune renderer as the app with an isolated Vite-only document.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import { open, sleep } from './cdp.mjs';

const server = await createServer({ server: { port: Number(process.env.TYPEWRITER_PORT || 5263), host: '127.0.0.1' } });
const output = process.env.TYPEWRITER_TEST_OUTPUT;
if (output) mkdirSync(output, { recursive: true });
let page;

async function capture(name) {
  if (!output) return;
  await sleep(200);
  await page.shot(join(output, name + '.png'));
}
async function click(selector) {
  const point = await page.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    const r = button?.getBoundingClientRect();
    if (!r?.width) return;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return {x, y, hit: button.contains(document.elementFromPoint(x, y))};
  })()`);
  assert.ok(point?.hit, selector + ' not clickable ' + JSON.stringify(point));
  await page.clickAt(point.x, point.y);
  await sleep(75);
}
const key = (code) => click('.tw-key[data-code="' + code + '"]');
const contents = () => page.evaluate('__mdpadDebug.editor.getMarkdown()');
const text = () => page.evaluate('__mdpadDebug.editor.view.state.doc.textContent');
const toggle = () => page.key('Y', { code: 'KeyY', modifiers: 10 });
const editing = `window.__mdpadDebug?.editor?.kind === 'rich' && __mdpadDebug.mode === 'rich'
  && !__mdpadDebug.split && !__mdpadDebug.preview && document.querySelector('#source-pane').hidden
  && !!document.querySelector('#rich-pane:not([hidden]) .ProseMirror[contenteditable="true"]')
  && document.body.classList.contains('typewriter-mode') && !!document.querySelector('#typewriter-stage')
  && !document.querySelector('#mode-switch').getClientRects().length`;

async function checkCommands(active) {
  const labels = (selector) => page.evaluate(`Array.from(document.querySelectorAll('${selector} .label'), e => e.textContent)`);
  const unavailable = ['源码模式', '分屏预览', '阅读模式', '以源码打开…', '打开文件夹…', '文件列表', '大纲'];
  const formats = ['导出为网页', '导出为 Word', '导出为 PDF', '导出为图片'];
  function verify(items, name) {
    const exports = name === 'menu' ? ['导出…'] : formats.map(title => title + '…');
    for (const title of ['专注模式', '新建标签页', '打开文件…', ...exports]) {
      assert.ok(items.includes(title), name + ' keeps ' + title);
    }
    for (const title of unavailable) {
      // Reading and the two panel buttons normally live on the toolbar.
      const normallyVisible = name !== 'menu' || !['阅读模式', '文件列表', '大纲'].includes(title);
      assert.equal(items.includes(title), normallyVisible && !active, name + ' / ' + title);
    }
  }
  await click('#open-more');
  verify(await labels('.popup-menu .item'), 'menu');
  await page.evaluate(`Array.from(document.querySelectorAll('.popup-menu .item'))
    .find(el => el.querySelector('.label').textContent === '导出…').click()`);
  assert.deepEqual(await page.evaluate(`Array.from(document.querySelectorAll('.export-overlay .export-row:enabled .export-name'),
    el => el.textContent)`), formats, 'More opens all four export options');
  await page.key('Escape');
  await click('#open-more');
  await page.evaluate(`Array.from(document.querySelectorAll('.popup-menu .item'))
    .find(el => el.textContent.includes('键盘快捷键与功能')).click()`);
  verify(await labels('.help-overlay .help-row'), 'help');
  await page.key('Escape');
  await page.key('k', { code: 'KeyK', modifiers: 2 });
  verify(await labels('.palette .result'), 'palette');
  await page.key('Escape');
  await page.evaluate('__mdpadDebug.editor.focus()');
}

async function checkWorkspace() {
  const visible = await page.evaluate(`Array.from(document.querySelectorAll(
    '#toggle-sidebar, #toggle-outline, #tw-new, #tw-export, #sidebar, #outline, .panel-dock-tabs, .panel-resizer, .panel-drawer-scrim'
  )).filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
    .map(el => el.id || el.className)`);
  assert.deepEqual(visible, [], 'no panel, grip, drawer or redundant toolbar button in the typewriter');
  assert.equal(await page.evaluate(`(() => {
    const workspace = document.querySelector('#workspace').getBoundingClientRect();
    const content = document.querySelector('#content').getBoundingClientRect();
    return Math.abs(content.left - workspace.left) < 1 && Math.abs(content.right - workspace.right) < 1;
  })()`), true, 'no space reserved for the file list or outline');
}

async function checkPanelShortcuts(active) {
  // The preview picker always returns null. Count actual requests so a forbidden
  // shortcut cannot silently pass simply because the picker was cancelled.
  await page.evaluate(`(() => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    window.folderRequests = 0;
    ipc.invoke = function (cmd, ...args) {
      if (cmd === 'pick_folder') window.folderRequests++;
      return invoke.call(this, cmd, ...args);
    };
    window.restoreInvoke = () => { ipc.invoke = invoke; };
  })()`);
  for (const letter of ['O', 'L', 'T']) await page.key(letter, { code: 'Key' + letter, modifiers: 10 });
  assert.equal(await page.evaluate('restoreInvoke(); folderRequests'), active ? 0 : 1, 'Ctrl+Shift+O folder requests');
  assert.deepEqual(await page.evaluate('[__mdpadDebug.settings.sidebar, __mdpadDebug.settings.outline]'),
    [!active, !active], 'Ctrl+Shift+L and Ctrl+Shift+T only change panel preferences in ordinary mode');
}

async function checkPanelRestoration() {
  const open = `['#toggle-sidebar', '#toggle-outline', '#sidebar', '#outline'].every(selector => {
    const el = document.querySelector(selector);
    return !el.hidden && el.offsetWidth > 0 && getComputedStyle(el).visibility === 'visible';
  }) && document.querySelector('#content').getBoundingClientRect().left > 0
    && document.querySelector('#content').getBoundingClientRect().right < innerWidth`;
  await checkPanelShortcuts(false);
  assert.ok(await page.waitFor(open), 'ordinary mode can display both panels');
  await toggle();
  assert.ok(await page.waitFor(editing));
  await sleep(300);
  await checkWorkspace();
  await toggle();
  assert.ok(await page.waitFor(open), 'leaving the typewriter restores both open panels and their space');
}

async function checkModeLock() {
  const initial = await contents();
  await page.evaluate('window.initialEditor = __mdpadDebug.editor');
  const check = async () => {
    await sleep(90);
    assert.equal(await page.evaluate(editing + ' && initialEditor === __mdpadDebug.editor'), true,
      'typewriter keeps a single rich editor, including its undo stack');
    assert.equal(await contents(), initial);
  };
  await checkCommands(true);
  await checkPanelShortcuts(true);
  await checkWorkspace();
  for (const mode of ['reader', 'source', 'split']) {
    await page.evaluate(`document.querySelector('#mode-switch [data-mode="${mode}"]').click()`);
    await check();
  }
  for (const modifiers of [2, 3]) {
    await page.key('/', { code: 'Slash', modifiers });
    await check();
  }
  await page.evaluate('delete window.initialEditor');
}

async function size(width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
  await sleep(180);
}
async function layout() {
  return page.evaluate(`(() => {
    const view = __mdpadDebug.editor.view;
    const sheet = view.dom.closest('.pane').getBoundingClientRect();
    const caret = view.coordsAtPos(view.state.selection.head);
    const rail = document.querySelector('.tw-rail').getBoundingClientRect();
    const hit = document.elementFromPoint(caret.left, caret.top + 2);
    return {
      sheet: Math.round(sheet.height),
      gap: sheet.bottom - caret.bottom,
      aligned: Math.abs(sheet.x+sheet.width/2 - (rail.x+rail.width/2)) < 6,
      visible: caret.bottom <= sheet.bottom + 1 && caret.top >= sheet.top - 1 && !!hit?.closest('.pane'),
      aboveBar: sheet.bottom <= rail.top + rail.height/2,
    };
  })()`);
}

try {
  await server.listen();
  page = await open(null, { width: 1020, height: 712, scale: 1 });
  // Exercise the page's real Ctrl+/ and Ctrl+Alt+/ handlers even on Mac
  // test hosts (the browser fixture has no native macOS menu).
  const userAgent = await page.evaluate('navigator.userAgent');
  await page.send('Network.setUserAgentOverride', { userAgent: userAgent.replace(/\([^)]*\)/, '(X11; Linux x86_64)') });
  await page.send('Page.addScriptToEvaluateOnNewDocument', {source: `
    window.errors = [];
    addEventListener('error', e => errors.push(e.error?.stack ?? e.message));
    addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
    if (!sessionStorage.testStarted) {
      localStorage.clear();
      localStorage.setItem('mdpad-theme', 'system');
      sessionStorage.testStarted = 'true';
    }
  `});
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  const url = server.resolvedUrls.local[0] + '?typewriter';
  await page.goto(url);
  assert.ok(await page.waitFor(editing));
  await sleep(250);
  // The sample includes list items whose first animation frame may try
  // to restore a stale selection at the beginning of the document.
  assert.equal(await page.evaluate('__mdpadDebug.editor.view.state.selection.head === __mdpadDebug.editor.view.state.doc.content.size - 1'),
    true, 'the sample opens at its last paragraph');
  await checkModeLock();
  assert.equal(await page.evaluate('document.getElementById("panes").hasAttribute("data-native-caret")'), true);
  const original = await contents();
  const standard = await layout();
  console.log('Standard', standard);
  await capture('standard');
  assert.ok(standard.gap >= -1 && standard.gap < 12, 'the last line rests at the platen');
  assert.ok(standard.visible && standard.aboveBar && standard.aligned && standard.sheet > 350);
  await click('#tw-options');
  await capture('options');
  assert.deepEqual(await page.evaluate(`Array.from(document.querySelectorAll('[data-pref="finish"]'), b => b.value)`),
    ['green', 'crimson', 'christmas']);
  assert.ok(await page.evaluate(`!document.querySelector('#toggle-typewriter')
    && getComputedStyle(document.querySelector('#topbar')).backgroundColor === 'rgba(0, 0, 0, 0)'`));
  const checkRoom = async name => {
    const [lit, unlit] = await page.evaluate(`['::after', '::before'].map(part =>
      getComputedStyle(document.querySelector('#workspace'), part).backgroundImage)`);
    assert.ok(lit.includes('writing-' + name + '.webp'), 'the lamp illuminates the ' + name + ' desk');
    assert.ok(unlit.includes('writing-' + name + '-off.webp'), 'switching off uses a separate exposure');
  };
  await checkRoom('lake');
  assert.ok(await page.evaluate("!document.querySelector('.tw-snow')"));
  const originalSelection = await page.evaluate('__mdpadDebug.editor.view.state.selection.head');
  await click('[value="christmas"]');
  await checkRoom('noel');
  assert.ok(await page.evaluate("getComputedStyle(document.querySelector('.tw-snow')).pointerEvents === 'none'"));
  assert.equal(await page.evaluate('__mdpadDebug.editor.view.state.selection.head'), originalSelection);
  assert.equal(await contents(), original);
  assert.ok(await page.evaluate(`document.querySelector('.tw-bell') && document.querySelector('.tw-stationery')
    && !document.querySelector('#editor .tw-postage')`));
  await click('[value="crimson"]');
  await checkRoom('palace');
  assert.ok(await page.evaluate(`!document.querySelector('.tw-bell, .tw-stationery')`));
  await click('[value="green"]');
  await click('[value="classic"]');
  await click('[data-close]');
  await capture('classic');
  assert.ok((await layout()).visible);
  const selection = () => page.evaluate('__mdpadDebug.editor.view.state.selection.head');
  const originalPos = await selection();
  await click('#tw-lamp');
  await sleep(380);
  assert.equal(await page.evaluate(`document.body.dataset.twLamp === 'dark'
    && document.documentElement.dataset.theme === 'light'
    && localStorage.getItem('mdpad-theme') === 'system'
    && localStorage.getItem('mdpad-typewriter-lamp') === 'dark'
    && document.querySelector('#tw-lamp').getAttribute('aria-pressed') === 'false'
    && getComputedStyle(document.querySelector('#workspace'), '::after').opacity === '0'
    && document.activeElement.closest('#rich-pane') !== null`), true);
  assert.equal(await selection(), originalPos);
  await capture('lamplight-off');
  await page.key('D', { code:'KeyD', modifiers: 10 });
  assert.equal(await page.evaluate('document.body.dataset.twLamp'), 'light');
  assert.equal(await page.evaluate('localStorage.getItem("mdpad-theme")'), 'system');
  assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'light');
  assert.equal(await contents(), original);
  await click('.tw-desk-lamp');
  assert.equal(await page.evaluate('document.body.dataset.twLamp'), 'dark');
  await click('.tw-desk-lamp');
  assert.equal(await page.evaluate('document.body.dataset.twLamp'), 'light');
  assert.equal(await selection(), originalPos);
  await sleep(380);
  await click('#tw-options');
  await click('[value="compact"]');
  await click('[data-close]');
  const compact = await layout();
  console.log('Compact', compact);
  assert.ok(compact.sheet > standard.sheet + 90);
  await capture('compact');
  const rail = await page.evaluate(`(() => {
    const r = document.querySelector('.tw-rail').getBoundingClientRect();
    return { x: r.x + r.width/2, y: r.y + r.height/2 };
  })()`);
  await page.send('Input.dispatchMouseEvent', { type:'mousePressed', ...rail, buttons:1, button:'left', clickCount:1 });
  await page.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:rail.x, y:rail.y-60, button:'left', buttons:1 });
  await page.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:rail.x, y:rail.y-60, button:'left', clickCount:1 });
  assert.equal(await page.evaluate('document.body.dataset.twSize'), 'standard');
  await click('.tw-rail');
  assert.equal(await page.evaluate('document.body.dataset.twSize'), 'full');
  await capture('full');
  assert.ok((await layout()).visible);
  assert.equal(await page.evaluate('document.querySelectorAll(".tw-key").length'), 49);
  // Hold a number key against the painted casing. The hit area is fixed,
  // while the cap alone travels and covers the old rim with the enamel above.
  const keyState = () => page.evaluate(`(() => {
    const key = document.querySelector('.tw-key[data-code="Digit5"]');
    const cap = key.firstElementChild;
    return {
      pressed: key.classList.contains('pressed'),
      background: getComputedStyle(key).backgroundColor,
      keyY: key.getBoundingClientRect().top,
      capY: cap.getBoundingClientRect().top,
      opacity: Number(getComputedStyle(cap).opacity),
    };
  })()`);
  const rest = await keyState();
  await page.send('Input.dispatchKeyEvent', {type:'rawKeyDown', key:'5', code:'Digit5'});
  // Seek the active bar to contact, independent of frame rate. Its slug
  // must land on the pressure point at the actual writing baseline.
  const contact = await page.evaluate(`(() => {
    const hammer = [...document.querySelectorAll('.tw-hammer')].find(el => el.getAnimations().length);
    const swing = hammer.getAnimations()[0];
    const initialTime = swing.currentTime;
    const slug = hammer.querySelector('.tw-slug');
    const guide = document.querySelector('.tw-pressure').getBoundingClientRect();
    const view = __mdpadDebug.editor.view;
    const caret = view.coordsAtPos(view.state.selection.head);
    swing.currentTime = 0;
    const start = slug.getBoundingClientRect();
    swing.currentTime = 54;
    const hit = slug.getBoundingClientRect();
    const opacity = getComputedStyle(hammer).opacity;
    swing.currentTime = initialTime;
    return {
      verticalTravel: start.top - hit.top,
      dx: (hit.left + hit.right - guide.left - guide.right) / 2,
      dy: (hit.top + hit.bottom - caret.top - caret.bottom) / 2,
      opaque: opacity === '1',
    };
  })()`);
  assert.ok(contact.opaque && contact.verticalTravel > 30 && Math.abs(contact.dx) < 2 && Math.abs(contact.dy) < 2,
    'typebar misses the point of impact ' + JSON.stringify(contact));
  await sleep(130);
  const held = await keyState();
  assert.equal(held.pressed, true);
  assert.equal(held.background, 'rgba(0, 0, 0, 0)');
  assert.equal(held.keyY, rest.keyY);
  assert.ok(held.capY > rest.capY && held.capY < rest.keyY && held.opacity === 1);
  await capture('key-down');
  await page.send('Input.dispatchKeyEvent', {type:'keyUp', key:'5', code:'Digit5'});
  await sleep(260);
  assert.deepEqual(await keyState(), rest);
  assert.equal(await contents(), original);
  // Sample actual ribbon pixels during travel. The print line must change
  // from paper to the selected band, then return to paper when the bar falls.
  await page.evaluate(`(() => {
    const view = __mdpadDebug.editor.view;
    window.trackRibbon = () => {
      const canvas = document.querySelector('.tw-ribbon canvas');
      const ctx = canvas.getContext('2d');
      const bounds = canvas.getBoundingClientRect();
      const caret = view.coordsAtPos(view.state.selection.head);
      const line = Math.round(((caret.top + caret.bottom) / 2 - bounds.top) * canvas.height / bounds.height);
      window.bands = [];
      function sample() {
        const [r, g, , a] = ctx.getImageData(970 - 500, line, 1, 1).data;
        bands.push(a === 255 ? r - g : null);
        if (window.recordingBand) requestAnimationFrame(sample);
      }
      window.recordingBand = true;
      sample();
    };
    window.marks = [];
    window.strikes = [];
    const pane = document.querySelector('#panes');
    new MutationObserver((changes) => {
      for (const change of changes) for (const node of change.addedNodes) {
        if (!node.classList?.contains('tw-imprint')) continue;
        marks.push(node.dataset.glyph);
        if (!node.isConnected || !node.closest('.tw-print-row')) continue;
        const stamp = node.getBoundingClientRect();
        const machine = pane.querySelector('.tw-machine').getBoundingClientRect();
        strikes.push({
          glyph: node.dataset.glyph,
          x: stamp.left + stamp.width / 2 - (machine.left + machine.width * .538),
          y: node.closest('.pane').getBoundingClientRect().bottom - (stamp.top + stamp.height / 2),
        });
      }
    }).observe(pane, {subtree:true, childList:true});
    window.trackReturn = () => {
      const fixed = [...pane.querySelectorAll('.tw-carriage,.tw-platen,.tw-socket,.tw-back,.tw-chassis,.tw-wrap,.tw-rail,.tw-reel')];
      const positions = () => fixed.map(e => {
        const {x,y} = e.getBoundingClientRect();
        return [x,y];
      });
      const first = JSON.stringify(positions());
      const lever = pane.querySelector('.tw-lever');
      const block = view.nodeDOM(view.state.selection.$head.before());
      window.returnFrames = [];
      function frame() {
        if (!window.tracking) return;
        returnFrames.push({
          fixed: JSON.stringify(positions()) === first,
          swung: getComputedStyle(lever).transform !== 'none',
          left: view.dom.getBoundingClientRect().left,
          paperY: block.isConnected ? block.getBoundingClientRect().top : null,
          scroll: document.querySelector('#rich-pane').scrollTop,
        });
        if (window.tracking) requestAnimationFrame(frame);
      }
      window.tracking = true;
      frame();
    };
  })()`);
  async function checkReturn(action) {
    await page.evaluate('trackReturn()');
    await action();
    await sleep(340);
    const samples = await page.evaluate('window.tracking = false; window.returnFrames');
    assert.ok(samples.some(f => f.swung), 'handle moved');
    assert.ok(samples.every(f => f.fixed && f.left === samples[0].left), 'only the handle pivots');
    const advance = samples[0].paperY - samples.at(-1).paperY;
    assert.ok(advance > 8 && advance < 45, 'old paragraph feeds upward by one row, moved ' + advance);
    assert.ok(new Set(samples.map(f => f.scroll)).size <= 2, 'at most one paper feed per return ' + [...new Set(samples.map(f => f.scroll))]);
    console.log('Return sampled', samples.length, 'frames, scroll positions', [...new Set(samples.map(f => f.scroll))]);
  }
  // Inspect the rendered metal as well as the winding angles. A detached
  // animation or a wheel that moves its axle must not pass on angles alone.
  const reelState = () => page.evaluate(`[...document.querySelectorAll('canvas.tw-reel')].map(el => {
    const ctx = el.getContext('2d');
    const x = el.width / 2, y = el.height / 2;
    const sample = (left, top, w, h) => ctx.getImageData(left, top, w, h).data.reduce((a, b) => a + b, 0);
    return {
      angle: Number(el.dataset.angle),
      axle: sample(x - 6, y - 6, 12, 12),
      spokes: sample(x * .4, y * .65, 12, y * .7),
    };
  })`);
  const idle = await reelState();
  assert.equal(idle.length, 2);
  await key('ShiftLeft');
  await page.evaluate('trackRibbon()');
  await key('KeyQ');
  await key('KeyU');
  await sleep(220);
  const printed = await reelState();
  printed.forEach((wheel, i) => {
    assert.ok(wheel.axle > 0 && wheel.axle === idle[i].axle, 'fixed spindle');
    assert.notEqual(wheel.spokes, idle[i].spokes, 'spokes rotate across the ribbon');
  });
  const angles = printed.map(wheel => wheel.angle);
  assert.ok(angles[1] > angles[0] && angles[0] > 0, 'take-up reel steps farther than supply reel');
  assert.equal(await page.evaluate("marks.includes('Q') && marks.includes('u')"), true, 'printed glyphs at rich caret');
  assert.equal(await page.evaluate("strikes.some(s => s.glyph === 'Q' && Math.abs(s.x) < 2 && s.y > 6 && s.y < 26)"), true, 'new glyph hits the fixed type guide just above the rail');
  const black = await page.evaluate('window.recordingBand = false; bands');
  assert.ok(black[0] === null && black.at(-1) === null && black.some(c => c != null && c < 30),
    'upper ribbon rises to the baseline and returns ' + JSON.stringify(black));
  await key('Space');
  assert.equal(await page.evaluate("document.querySelector('.tw-print-row') && !marks.includes(' ')"), true, 'space advances without printing');
  await key('Backspace');
  await checkReturn(() => key('Enter'));
  assert.deepEqual(await reelState(), printed, 'no ribbon feed without printing');
  assert.ok((await text()).endsWith('Qu'));
  await page.type('中文输入');
  assert.ok((await text()).endsWith('Qu中文输入'));
  assert.ok(await page.waitFor("marks.slice(-4).join('') === '中文输入'"), 'every character of a committed word is printed');
  assert.ok(await page.waitFor("!document.querySelector('.tw-imprint') && !CSS.highlights.has('tw-imprint-start')"), 'ink settles cleanly');
  await page.evaluate('__mdpadDebug.editor.command("undo")');
  assert.ok(!(await text()).endsWith('中文输入'));
  await page.evaluate(`(() => {
    const target = document.querySelector('#editor .ProseMirror');
    const lever = document.querySelector('.tw-lever');
    window.bellCount = 0;
    const animate = lever.animate.bind(lever);
    lever.animate = (...args) => { window.bellCount++; return animate(...args); };
    target.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
    target.dispatchEvent(new KeyboardEvent('keydown', {code:'Enter', key:'Enter', isComposing:true, bubbles:true}));
    target.dispatchEvent(new CompositionEvent('compositionend', {data:'中', bubbles:true}));
  })()`);
  assert.equal(await page.evaluate('bellCount'), 0, 'confirming an IME candidate does not trigger carriage return');
  await key('Enter');
  assert.equal(await page.evaluate('bellCount'), 1, 'a regular return moves the lever');
  await click('#tw-sound');
  await click('#tw-options');
  await click('[value="crimson"]');
  await click('[value="vermilion"]');
  await page.key('Escape');
  await capture('crimson');
  assert.ok(await page.waitFor('document.querySelector(".tw-chassis").naturalWidth > 0'));
  await page.evaluate('trackRibbon()');
  await key('KeyD');
  await sleep(180);
  const red = await page.evaluate('window.recordingBand = false; bands');
  assert.ok(red[0] === null && red.at(-1) === null && red.some(c => c > 35),
    'red ribbon rises to the baseline and returns ' + JSON.stringify(red));
  assert.ok((await text()).endsWith('d'));
  await click('.tw-rail');
  assert.equal(await page.evaluate('document.body.dataset.twSize'), 'standard');
  await checkReturn(() => page.key('Enter'));
  assert.ok((await layout()).gap < 12, 'return feeds paper instead of lowering the next line');
  assert.equal(await page.evaluate(editing), true);
  await click('.tw-rail');
  const before = await contents();
  await key('KeyZ');
  assert.notEqual(await contents(), before);
  assert.equal(await page.evaluate("marks.includes('z')"), true, 'printed glyph at rich caret');
  await key('Backspace');
  assert.equal(await contents(), before);
  await key('Enter');
  await key('KeyT');
  assert.ok((await contents()).includes('t'));
  await sleep(180);
  assert.ok((await layout()).visible);
  await capture('rich');
  await click('#tw-options');
  await click('[value="standard"]');
  await click('[value="green"]');
  await click('[value="black"]');
  await click('[data-close]');
  // A single long paragraph wraps naturally. CDP's multiline insertText
  // counts each newline as one character, unlike ProseMirror block breaks.
  await page.type('写作。'.repeat(450));
  await sleep(200);
  const long = await layout();
  assert.ok(long.visible && long.gap < 12, 'last line of long document rests on the platen ' + JSON.stringify(long));
  assert.equal(await page.evaluate('__mdpadDebug.editor.view.state.selection.head === __mdpadDebug.editor.view.state.doc.content.size - 1'), true);
  await capture('long');
  await page.evaluate('document.querySelector("#rich-pane").scrollTop = 100');
  await sleep(120);
  await size(1019, 712);
  assert.ok(await page.evaluate('document.querySelector("#rich-pane").scrollTop < 200'), 'resizing while reviewing keeps the earlier passage visible');
  await click('#tw-options');
  await page.clickAt(80, 300);
  assert.ok(await page.evaluate('__mdpadDebug.editor.view.hasFocus()'), 'clicking the desk returns focus to the editor');
  await page.evaluate('document.querySelector("#rich-pane").scrollTop = document.querySelector("#rich-pane").scrollHeight');
  await size(1020, 712);
  await page.evaluate('document.querySelector("#rich-pane").scrollTop -= 140');
  await sleep(180);
  assert.equal(await page.evaluate('document.querySelector("#mc-smooth-caret").classList.contains("is-visible")'), false);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(200);
  const previousMarks = await page.evaluate('marks.length');
  const restingReels = await reelState();
  await page.type('继续');
  await sleep(80);
  assert.equal(await page.evaluate('document.querySelector(".tw-machine").getAnimations({ subtree: true }).length'), 0);
  assert.equal(await page.evaluate('marks.length'), previousMarks);
  assert.deepEqual(await reelState(), restingReels, 'reduced motion freezes both reels');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  for (const [w,h] of [[520,360],[720,500],[1280,800],[390,680]]) {
    await size(w,h);
    await checkWorkspace();
    await page.type('行尾');
    await sleep(180);
    const box = await layout();
    console.log(w, h, box);
    await capture('rich-' + w);
    assert.ok(box.aboveBar && box.aligned && box.visible && box.gap >= -1 && box.gap < 12);
  }
  await page.evaluate('document.documentElement.classList.add("windows")');
  for (const w of [520, 760, 900, 1100]) {
    await size(w, 600);
    assert.equal(await page.evaluate(`document.getElementById('open-more').getBoundingClientRect().right <= innerWidth - 138`), true);
    assert.equal(await page.evaluate(editing), true);
  }
  await page.evaluate('document.documentElement.classList.remove("windows")');
  await size(1100,760);
  await click('#tw-lamp');
  await sleep(360);
  await capture('dark');
  const saved = await contents();
  await click('#tw-options');
  await click('[value="christmas"]');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.ok(await page.waitFor("getComputedStyle(document.querySelector('.tw-snow')).display === 'none'"));
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  assert.equal(await page.evaluate('document.querySelector(".tw-postage").offsetHeight'), 0, 'full sheet leaves no space for a stamp');
  await click('#tw-exit');
  assert.equal(await contents(), saved);
  assert.ok(await page.evaluate("!document.querySelector('.tw-print-row,[data-tw-printing]') && !document.querySelector('[style*=\"--tw-strike-mask\"]')"));
  assert.ok(await page.evaluate(`!document.querySelector('#typewriter-stage, #toggle-typewriter, .tw-stationery, .tw-snow, .tw-desk-lamp, #panes[data-native-caret]')
    && !Object.keys(document.body.dataset).some(k => k.startsWith('tw'))
    && localStorage.getItem('mdpad-theme') === 'system'`));
  await checkCommands(false);
  await checkPanelRestoration();
  assert.deepEqual(await page.evaluate('errors'), []);
  const previous = await page.evaluate('performance.timeOrigin');
  await page.send('Page.reload');
  assert.ok(await page.waitFor(`performance.timeOrigin !== ${previous} && !!window.__mdpadDebug?.editor`));
  assert.equal(await page.evaluate('document.querySelector("#tw-controls").hidden'), true);
  assert.equal(await page.evaluate('document.body.classList.contains("typewriter-mode")'), false);
  assert.equal(await contents(), saved);
  assert.ok(await page.evaluate(`!document.querySelector('#toggle-typewriter')`));
  const theme = await page.evaluate('document.documentElement.dataset.theme');
  await page.key('D', { code:'KeyD', modifiers: 10 });
  assert.notEqual(await page.evaluate('document.documentElement.dataset.theme'), theme);
  await page.key('D', { code:'KeyD', modifiers: 10 });
  assert.equal(await page.evaluate('document.documentElement.dataset.theme'), theme);
  await toggle();
  assert.ok(await page.waitFor(editing));
  assert.equal(await page.evaluate('document.body.dataset.twLamp'), 'dark');
  assert.equal(await page.evaluate('document.querySelector("#tw-sound").getAttribute("aria-pressed")'), 'false');
  assert.equal(await page.evaluate('document.querySelector("#tw-lamp").getAttribute("aria-pressed")'), 'false');
  assert.equal(await page.evaluate('document.body.dataset.twFinish'), 'christmas', 'restore the selected desk after reload');
  const previousTabs = await page.evaluate('__mdpadDebug.tabs.length');
  await page.key('t', { code: 'KeyT', modifiers: 2 });
  assert.ok(await page.waitFor('document.body.classList.contains("empty")'));
  assert.equal(await page.evaluate('__mdpadDebug.tabs.length'), previousTabs + 1, 'Ctrl+T opens a new document');
  await checkWorkspace();
  assert.equal(await page.evaluate(editing), true);
  await sleep(220);
  const blank = await layout();
  assert.ok(blank.visible && blank.gap >= -1 && blank.gap < 12, 'an empty document starts above the platen');
  await capture('blank');
  assert.ok(await page.evaluate(`(() => {
    const stamp = document.querySelector('.tw-postage').getBoundingClientRect();
    return stamp.height > 20 && stamp.bottom < document.querySelector('#editor').getBoundingClientRect().top;
  })()`));
  await page.type('开始写作');
  assert.ok((await contents()).includes('开始写作'));
  await sleep(180);
  const firstGap = (await layout()).gap;
  await page.key('Enter');
  await sleep(45);
  assert.ok(await page.evaluate(`document.querySelector('.tw-bell').getAnimations().length > 0`), 'the Christmas bell swings with the return handle');
  await page.type('新一行');
  await sleep(210);
  assert.ok(Math.abs((await layout()).gap - firstGap) < 2, 'rapid return and next word share a baseline');
  assert.ok((await contents()).includes('新一行'));
  // The short-lived impression should change ink with the paper, even
  // when the lamp is toggled before the row returns to the margin.
  await click('#tw-lamp');
  await sleep(300);
  assert.ok(await page.evaluate(`(() => {
    const ink = document.querySelector('.tw-print-row .tw-printed');
    return ink && getComputedStyle(ink).color === getComputedStyle(__mdpadDebug.editor.view.dom).color;
  })()`), 'fresh ink follows the lamp without a low-contrast frame');
  // The last paragraph is 新一行. Only its impression moves to the centre.
  const inkHit = await page.evaluate(`(() => {
    const view = __mdpadDebug.editor.view;
    const row = document.querySelector('.tw-print-row');
    const first = row.querySelector('.tw-printed').getBoundingClientRect();
    const x = first.left + 2, y = first.top + first.height / 2;
    const dx = parseFloat(getComputedStyle(row).translate);
    return { x, y, dx, expected: view.state.selection.$head.start() };
  })()`);
  assert.ok(Math.abs(inkHit.dx) > 10, 'row is still over the type guide');
  await page.clickAt(inkHit.x, inkHit.y);
  assert.ok(await page.waitFor('__mdpadDebug.editor.view.state.selection.head === ' + inkHit.expected),
    'clicking the visible first glyph moves the actual caret there');
  assert.equal(await text(), '开始写作新一行');
  // Check that the same shortcuts blocked above really work once the
  // machine is off. Re-enter from all three views without losing the draft.
  for (const mode of ['source', 'split', 'reader']) {
    if (mode === 'source') {
      await click('#tw-options');
      await click('#tw-exit');
    } else await toggle();
    assert.equal(await page.evaluate(`!document.querySelector('#typewriter-stage')
      && document.querySelectorAll('#mode-switch [data-mode]').length === 4
      && document.querySelector('#mode-switch').offsetWidth > 0`), true);
    if (mode === 'reader') await click('[data-mode="reader"]');
    else await page.key('/', { code: 'Slash', modifiers: mode === 'source' ? 2 : 3 });
    assert.ok(await page.waitFor(`__mdpadDebug.editor?.kind === '${mode === 'split' ? 'source' : mode}'
      && !!__mdpadDebug.preview === ${mode === 'split'}
      && document.querySelector('[data-mode="${mode}"]').classList.contains('on')`), mode + ' available after exit');
    await toggle();
    assert.ok(await page.waitFor(editing), 'return to the typewriter from ' + mode);
    assert.equal(await text(), '开始写作新一行');
  }
  // A source offset includes Markdown markers. The second occurrence, not
  // the first one, should still be under the caret after the editor remount.
  for (const modifiers of [2, 3]) {
    await toggle();
    await page.key('/', { code: 'Slash', modifiers });
    assert.ok(await page.waitFor("__mdpadDebug.editor?.kind === 'source'"));
    await page.evaluate(`(() => {
      const editor = __mdpadDebug.editor;
      const md = '# 前言\\n\\n第一段**重复定位**。\\n\\n第二段**重复定位**。\\n\\n结尾。';
      editor.setMarkdown(md);
      editor.view.dispatch({ selection: { anchor: md.lastIndexOf('重复定位') + 2 } });
    })()`);
    await toggle();
    assert.ok(await page.waitFor(editing));
    await sleep(200);
    assert.equal(await page.evaluate(`(() => {
      const { doc, selection } = __mdpadDebug.editor.view.state;
      return doc.textBetween(0, selection.head).endsWith('第二段重复') &&
        doc.textBetween(selection.head, doc.content.size).startsWith('定位');
    })()`), true, 'source caret lands within the same marked phrase');
    assert.ok((await layout()).visible);
  }

  // The close button should dismiss just the warning, without approving,
  // undoing or restarting the guarded save. Use a new, autosaved draft.
  await page.key('t', { code: 'KeyT', modifiers: 2 });
  assert.ok(await page.waitFor('document.body.classList.contains("empty")'));
  await page.type('保留这份草稿的撤销机会。');
  assert.ok(await page.waitFor('__mdpadDebug.status === "draft"'));
  const eraseDraft = async () => {
    await page.evaluate(`(() => {
      const view = __mdpadDebug.editor.view;
      view.focus();
      view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, 1, view.state.doc.content.size - 1)));
    })()`);
    await page.key('Backspace');
    assert.ok(await page.waitFor('!!__mdpadDebug.deletionGuard && !document.querySelector("#banner").hidden'));
    await sleep(240);
  };
  await eraseDraft();
  const deadline = await page.evaluate('__mdpadDebug.deletionGuard.deadline');
  await click('#banner .tw-dismiss-deletion');
  assert.equal(await page.evaluate('__mdpadDebug.deletionGuard.deadline'), deadline);
  assert.ok(await page.evaluate(`document.querySelector('#banner').hidden && __mdpadDebug.pending &&
    !__mdpadDebug.deletionGuard.approved && __mdpadDebug.editor.view.hasFocus()`));
  await page.evaluate('__mdpadDebug.editor.command("undo")');
  assert.ok(await page.waitFor('!__mdpadDebug.deletionGuard'));
  assert.equal(await text(), '保留这份草稿的撤销机会。');
  await eraseDraft();
  await click('#banner .text-button:nth-child(2)');
  assert.ok(await page.waitFor('!__mdpadDebug.deletionGuard && document.querySelector("#banner").hidden && __mdpadDebug.status === "idle"'));
  assert.deepEqual(await page.evaluate('errors'), []);
  console.log('typewriter browser ok');
} finally {
  page?.close();
  await server.close();
}
