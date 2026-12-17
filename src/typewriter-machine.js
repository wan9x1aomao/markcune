import { keyLayout, typeKey } from './typewriter-keys.js';
import { createPaper } from './typewriter-paper.js';
import { createImprint } from './typewriter-imprint.js';
import { createMovement, contactMs } from './typewriter-motion.js';

// Vite resolves URLs at build time. Only the selected finish is decoded when the machine is shown.
const assets = import.meta.glob('./assets/typewriter-*-{front,back,lever}.webp', { eager: true, import: 'default' });
const motion = matchMedia('(prefers-reduced-motion: reduce)');

// Emphasise the original red/green difference to separate polished brass
// from green lacquer without tinting the highlights or storing a second photo.
const christmasLacquer = `
  <svg width="0" height="0" aria-hidden="true" style="position:absolute">
    <filter id="tw-lacquer" color-interpolation-filters="sRGB" x="0" y="0" width="100%" height="100%">
      <feColorMatrix values="2.85 -2.25 .4 0 0  .48 .52 0 0 0  -.39 .60 .66 0 0  0 0 0 1 0"/>
      <feComponentTransfer>
        <feFuncR type="gamma" amplitude="1.05" exponent="1.36" offset="0"/>
        <feFuncG type="gamma" amplitude=".98" exponent="1.18" offset="0"/>
        <feFuncB type="gamma" amplitude=".97" exponent="1.06" offset="0"/>
      </feComponentTransfer>
    </filter>
  </svg>`;

function buildMachine(finish) {
  // Both green finishes use the same casting, key centres and pivot.
  const casting = finish === 'christmas' ? 'green' : finish;
  const url = (part) => assets['./assets/typewriter-' + casting + '-' + part + '.webp'];
  const machine = document.createElement('div');
  machine.className = 'tw-machine';
  machine.dataset.finish = finish;
  machine.dataset.casting = casting;
  machine.style.setProperty('--tw-front', 'url("' + url('front') + '")');
  machine.innerHTML = `
    ${finish === 'christmas' ? christmasLacquer : ''}
    <div class="tw-carriage">
      <img class="tw-back" src="${url('back')}" alt="">
      <div class="tw-wrap"></div>
      <div class="tw-platen"></div>
    </div>
    <div class="tw-bed"><img class="tw-chassis" src="${url('front')}" alt=""></div>
    <div class="tw-joint" style="--tw-arm:url('${url('lever')}')" aria-hidden="true">
      <div class="tw-socket"></div>
      <div class="tw-lever">${finish === 'christmas' ? '<i class="tw-bell"></i>' : ''}</div>
    </div>
    <div class="tw-pressure" aria-hidden="true"></div>
    <div class="tw-ribbon"></div>
    ${['left','right'].map((side) => `
      <canvas class="tw-reel ${side}" aria-hidden="true"></canvas>`).join('')}
    ${[0,1,2].map(() => `
      <div class="tw-hammer" aria-hidden="true">
        <div class="tw-stem"></div><div class="tw-slug"><i></i></div>
      </div>`).join('')}
    <button type="button" tabindex="-1" class="tw-return" data-code="Enter" title="回车" aria-label="回车拨杆"></button>
    <button type="button" tabindex="-1" class="tw-rail"><span></span></button>`;
  for (const { code, label, x, y, w, h } of keyLayout(casting)) {
    const button = document.createElement('button');
    button.className = 'tw-key';
    button.type = 'button';
    button.tabIndex = -1;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.code = code;
    Object.assign(button.style, { left: x + '%', top: y + '%', width: w + '%', height: h + '%' });
    const cap = document.createElement('span');
    // Include the strip of enamel directly above each cap. When the key
    // travels, it covers the photographed rim with its own surroundings.
    const padX = 4 * 100 / 1840;
    const above = (code.startsWith('Shift') ? 20 : 14) * 100 / 1140;
    const below = 3 * 100 / 1140;
    const width = w + padX * 2, height = h + above + below;
    // Below the third row the photo is transparent between the stems.
    if (y >= 70) cap.className = 'tw-open-key';
    cap.style.inset = `${-100 * above / h}% ${-100 * padX / w}% ${-100 * below / h}%`;
    cap.style.backgroundSize = `${10000 / width}% ${10000 / height}%`;
    cap.style.backgroundPosition = `${100 * (x - width / 2) / (100 - width)}% ${100 * (y - h / 2 - above) / (100 - height)}%`;
    button.append(cap);
    machine.append(button);
  }
  return machine;
}

export function createMachine({ panes, getEditor, audio, caretVisible, expand, changeSize, sizes }) {
  const stage = document.createElement('section');
  stage.id = 'typewriter-stage';
  stage.setAttribute('aria-label', '打字机键盘');
  panes.append(stage);
  const snow = document.createElement('div');
  snow.className = 'tw-snow';
  snow.setAttribute('aria-hidden', 'true');
  const abort = new AbortController();
  const { signal } = abort;
  const paper = createPaper(getEditor, stage, motion);
  const imprint = createImprint(panes, paper);
  // A flexible spacer consumes only the blank paper above a short document.
  // Stationery never enters the editor's content, selection or undo history.
  const margin = document.createElement('div');
  margin.className = 'tw-stationery';
  margin.setAttribute('aria-hidden', 'true');
  margin.innerHTML = '<div class="tw-postage"></div>';
  let machine, movement, rail;
  let keys = new Map();
  let shifted = false;
  let composing = false;
  let lastKey = -Infinity;
  let confirmed;
  const releases = new Map();

  function reset() {
    paper.reset();
    movement?.reset();
    imprint.reset();
    for (const timer of releases.values()) clearTimeout(timer);
    releases.clear();
    for (const button of keys.values()) {
      button.classList.remove('pressed', 'latched');
      if (button.hasAttribute('aria-pressed')) button.setAttribute('aria-pressed', 'false');
    }
    shifted = composing = false;
    lastKey = -Infinity;
    confirmed = null;
  }

  function render(finish, size) {
    if (machine) paper.park();
    if (machine?.dataset.finish !== finish) {
      reset();
      movement?.destroy();
      machine = buildMachine(finish);
      movement = createMovement(machine);
      rail = machine.querySelector('.tw-rail');
      keys = new Map([...machine.querySelectorAll('.tw-key')].map((b) => [b.dataset.code, b]));
      if (finish === 'green') snow.remove();
      else document.getElementById('workspace').prepend(snow);
      if (finish === 'christmas') panes.querySelector('#rich-pane').prepend(margin);
      else margin.remove();
      stage.replaceChildren(machine);
    }
    const action = size === 'full' ? '收起键盘' : '展开键盘';
    rail.firstElementChild.textContent = action + ' · 拖动调整高度';
    rail.setAttribute('aria-label', action + '，上下拖动调节机身高度');
    rail.setAttribute('aria-expanded', String(size === 'full'));
  }

  const reveal = paper.reveal;

  function press(code) {
    const key = keys.get(code);
    if (!key) return;
    clearTimeout(releases.get(code));
    key.classList.add('pressed');
  }

  function release(code) {
    const key = keys.get(code);
    if (!key?.classList.contains('pressed')) return;
    clearTimeout(releases.get(code));
    releases.set(code, setTimeout(() => {
      key.classList.remove('pressed');
      releases.delete(code);
    }, 80));
  }

  function strike(code, text) {
    if (['Enter', 'Delete', 'Backspace'].includes(code)) imprint.reset();
    // A committed glyph can arrive without a hardware code. Give it a
    // repeatable slot on the same basket without depressing a fictitious key.
    const key = keys.get(code);
    const origin = key ? parseFloat(key.style.left) : 53.8 + (text ? text.codePointAt(0) % 41 - 20 : 0);
    const line = motion.matches ? null : paper.contact();
    audio.play(code);
    const start = performance.now();
    if (line !== null) movement.play(code, origin, line);
    return start;
  }

  // One physical press can yield keydown + input, or an IME commit can
  // arrive with no keydown at all. Consume each key timestamp at most once.
  function printText(text) {
    const now = performance.now();
    let start = lastKey;
    lastKey = -Infinity;
    if (now - start > 64) {
      start = strike(text === ' ' ? 'Space' : 'Text', text);
    }
    imprint.stamp(getEditor(), text, start + contactMs);
  }

  // Listen only inside the editable surface. IME confirmation is not a carriage return.
  const fromEditor = (e) => e.target.closest('[contenteditable="true"]') && getEditor()?.view?.dom.contains(e.target);
  panes.addEventListener('keydown', (e) => {
    if (!fromEditor(e)) return;
    if ((e.key.length !== 1 && e.key !== 'Shift') || e.ctrlKey || e.metaKey || e.altKey) paper.park();
    confirmed = null;
    lastKey = -Infinity;
    if (e.ctrlKey || e.metaKey || e.altKey) {
      imprint.reset();
      return;
    }
    const code = e.code === 'NumpadEnter' ? 'Enter' : e.code || e.key;
    if (e.key === 'Shift') return press(code);
    if (composing || e.isComposing || e.keyCode === 229) {
      if (!/^(Key[A-Z]|Digit\d|Backspace)$/.test(code)) return;
    } else if (e.key.length !== 1 && !['Backspace', 'Enter', 'Delete'].includes(code)) return;
    paper.before();
    press(code);
    const start = strike(code);
    if (!['Enter', 'Backspace', 'Delete'].includes(code)) lastKey = start;
    reveal();
  }, { capture: true, signal });
  window.addEventListener('keyup', (e) => release(e.code === 'NumpadEnter' ? 'Enter' : e.code), { signal });
  window.addEventListener('blur', reset, { signal });
  motion.addEventListener('change', reset, { signal });
  // A reader may scroll away from the insertion point. Preserve that intent
  // on resize rather than pulling the page back down to the last line.
  let reviewing = false;
  panes.querySelector('#rich-pane').addEventListener('scroll', () => {
    reviewing = !caretVisible(getEditor());
  }, { passive: true, signal });
  window.addEventListener('resize', () => {
    imprint.reset();
    paper.reset();
    if (!reviewing) reveal();
  }, { signal });
  panes.addEventListener('pointerdown', (e) => {
    if (fromEditor(e)) {
      if (e.pointerType !== 'mouse') imprint.reset();
    } else if (e.target === panes || e.target === getEditor()?.view.dom.closest('.pane')) {
      e.preventDefault();
      getEditor()?.focus();
    }
  }, { signal });
  panes.addEventListener('mousedown', (event) => {
    if (!fromEditor(event)) return;
    if (event.button === 0) paper.point(event);
    imprint.reset();
  }, { signal, capture: true });
  panes.addEventListener('mousemove', paper.point, { signal, capture: true });
  window.addEventListener('mouseup', paper.releasePoint, { signal, capture: true });
  panes.addEventListener('wheel', () => paper.park(), { signal, passive: true });
  panes.addEventListener('compositionstart', (e) => {
    if (!fromEditor(e)) return;
    paper.park();
    composing = true;
    confirmed = null;
    imprint.reset();
  }, { signal });
  panes.addEventListener('compositionend', (e) => {
    composing = false;
    if (!fromEditor(e) || !e.data) return;
    confirmed = { text: e.data, time: performance.now() };
    printText(e.data);
    reveal();
  }, { signal });
  panes.addEventListener('beforeinput', (e) => {
    if (fromEditor(e) && !composing && !e.isComposing) paper.before(e.inputType);
  }, { signal });
  panes.addEventListener('input', (e) => {
    if (!fromEditor(e) || e.isComposing || composing) return;
    if (['insertText', 'insertFromComposition'].includes(e.inputType)
        && e.data && e.data.length <= 16 && !/[\r\n]/.test(e.data)) {
      if (e.data !== confirmed?.text || performance.now() - confirmed.time > 45) printText(e.data);
    } else imprint.reset();
    confirmed = null;
    reveal();
  }, { signal });

  // The photographed rail doubles as a height control, without an extra row of controls.
  let drag;
  let dragged = false;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (e.target === rail) {
      dragged = false;
      rail.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, size: document.body.dataset.twSize, moved: false };
    } else if (e.target.closest('[data-code]')) {
      const button = e.target.closest('[data-code]');
      press(button.dataset.code);
      typeButton(button.dataset.code, e.shiftKey);
      const lift = (end) => {
        if (end.pointerId !== e.pointerId) return;
        release(button.dataset.code);
        window.removeEventListener('pointerup', lift, true);
        window.removeEventListener('pointercancel', lift, true);
      };
      window.addEventListener('pointerup', lift, { capture: true, signal });
      window.addEventListener('pointercancel', lift, { capture: true, signal });
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = drag.y - e.clientY;
    if (Math.abs(dy) < 15 && !drag.moved) return;
    drag.moved = true;
    const steps = Math.ceil(Math.max(0, Math.abs(dy) - 15) / 90);
    const index = sizes.indexOf(drag.size) + Math.sign(dy) * steps;
    const size = sizes[Math.max(0, Math.min(sizes.length - 1, index))];
    if (size !== document.body.dataset.twSize) changeSize(size);
  });
  stage.addEventListener('pointercancel', () => { drag = null; });
  stage.addEventListener('pointerup', () => {
    if (drag?.moved) dragged = true;
    drag = null;
  });
  stage.addEventListener('click', (e) => {
    if (e.target === rail) {
      if (!dragged) expand();
      dragged = false;
      getEditor()?.focus();
      return;
    }
    // Pointer input has already printed on the downstroke. Assistive clicks
    // have no pointerdown and still need to operate the key.
    if (e.detail === 0) typeButton(e.target.closest('[data-code]')?.dataset.code, e.shiftKey);
  });

  function typeButton(code, shiftKey) {
    const editor = getEditor();
    if (!code || !editor || composing || editor.view.composing) return;
    if (!editor.view.dom.contains(document.activeElement)) editor.focus();
    if (code.startsWith('Shift')) {
      shifted = !shifted;
    } else {
      paper.before();
      const changed = typeKey(editor, code, shifted || shiftKey);
      shifted = false;
      const start = strike(code);
      if (changed && !['Enter', 'Backspace'].includes(code)) {
        imprint.stamp(editor, code === 'Space' ? ' ' : null, start + contactMs);
      }
      reveal();
    }
    for (const side of ['ShiftLeft', 'ShiftRight']) {
      keys.get(side).classList.toggle('latched', shifted);
      keys.get(side).setAttribute('aria-pressed', String(shifted));
    }
  }

  // Trackpad scrolling over the desk, wheels or keys should also feed the current sheet.
  panes.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.target.closest('.pane') || !e.deltaY) return;
    const pane = getEditor()?.view?.dom.closest('.pane');
    if (pane) pane.scrollTop += e.deltaY * (e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? pane.clientHeight : 1);
  }, { passive: true, signal });

  function destroy() {
    reset();
    movement?.destroy();
    imprint.destroy();
    abort.abort();
    stage.remove();
    snow.remove();
    margin.remove();
  }
  return { render, reset, reveal, destroy };
}
