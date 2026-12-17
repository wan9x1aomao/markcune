import { findClusterBreak } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import './typewriter-imprint.css';

// Resolve only the new graphemes on the upstream side of the caret. A Chinese
// commit may span a soft wrap; a single glyph can contain several code units.
function impressions(editor, text) {
  let view = editor?.view;
  if (!view?.dom.isConnected || view.isDestroyed || !view.dom.contains(document.activeElement)) return;
  if (editor.kind === 'rich' && document.activeElement.closest('.cm-content')) {
    view = EditorView.findFromDOM(document.activeElement);
  }
  if (!view || view.composing) return;
  const { selection } = view.state;
  const caret = selection.main ?? selection;
  if (!caret.empty || !caret.head || selection.ranges?.length > 1) return;
  let pos = caret.head;
  const result = [];
  do {
    const { node, offset } = view.domAtPos(pos, -1);
    if (node.nodeType !== Node.TEXT_NODE || !offset) return;
    const start = findClusterBreak(node.data, offset, false);
    const glyph = node.data.slice(start, offset);
    // A Markdown input rule may have consumed or replaced the text.
    if (text && !text.endsWith(glyph) && !glyph.endsWith(text)) return;
    if (glyph.trim() || glyph === ' ') {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, offset);
      result.push({ range, glyph, view, pos });
    }
    pos -= glyph.length;
    text = text?.slice(0, -glyph.length);
  } while (pos > 0 && text);
  return result.reverse();
}

// WebKit does not paint text-shadow in ::highlight. Mask the actual ink
// until impact and press a matching glyph in the same scroll container.
// Nothing is inserted in contenteditable or its undo/clipboard history.
function measure({ range, glyph, view, pos }, bounds, pane) {
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.bottom < bounds.top || rect.top > bounds.bottom) return;
  const ink = document.createElement('span');
  ink.className = 'tw-imprint';
  ink.setAttribute('aria-hidden', 'true');
  ink.dataset.glyph = glyph;
  const style = getComputedStyle(range.startContainer.parentElement);
  for (const key of ['fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'fontVariant', 'letterSpacing']) {
    ink.style[key] = style[key];
  }
  // Regular ink inherits the live sheet colour. A frozen RGB value would
  // leave the last line dark for a second if the lamp switched mid-stroke.
  if (style.color !== getComputedStyle(view.dom).color) ink.style.color = style.color;
  ink.style.left = rect.left - bounds.left - pane.clientLeft + pane.scrollLeft + 'px';
  ink.style.top = rect.top - bounds.top - pane.clientTop + pane.scrollTop + 'px';
  ink.style.width = rect.width + 'px';
  ink.style.lineHeight = rect.height + 'px';
  return { range, ink, view, pos };
}

export function createImprint(panes, paper) {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const registry = globalThis.CSS?.highlights;
  const mask = registry && globalThis.Highlight ? new Highlight() : null;
  const running = new Set();
  // ProseMirror can rebuild its text node a frame after a native IME commit.
  // Reattach only masks whose original range no longer covers its character.
  const observer = new MutationObserver(() => {
    for (const item of running) item.refresh();
  });
  let generation = 0;

  function reset() {
    generation++;
    paper.park();
    for (const item of running) item.finish();
  }

  function press(pane, { ink, range, view, pos }, delay) {
    if (mask) {
      observer.observe(view.dom, { subtree: true, childList: true, characterData: true });
      mask.add(range);
      registry.set('tw-imprint-start', mask);
    }
    const held = pane.classList.contains('tw-print-row');
    pane.append(ink);
    // Travel is blank. Contact, compression and rebound are discrete, with
    // the deposited ink settling in place while the bar is still returning.
    const animation = ink.animate([
      { transform: 'scale(1.085,.89)', opacity: 1, easing: 'ease-out' },
      { transform: 'scale(.995,1.026)', opacity: 1, offset: .17 },
      { transform: 'none', opacity: 1, offset: .38 },
      { transform: 'none', opacity: held ? 1 : 0 },
    ], { duration: 135, delay, fill: 'forwards' });
    function refresh() {
      if (!mask?.has(range) || range.toString() === ink.dataset.glyph) return;
      if (view.isDestroyed || pos > (view.state.doc.content?.size ?? view.state.doc.length)) return finish();
      const { node, offset } = view.domAtPos(pos, -1);
      const start = offset - ink.dataset.glyph.length;
      if (node.nodeType !== Node.TEXT_NODE || start < 0 || node.data.slice(start, offset) !== ink.dataset.glyph) return finish();
      range.setStart(node, start);
      range.setEnd(node, offset);
    }
    const item = { finish, refresh };
    running.add(item);
    function reveal() {
      if (mask?.delete(range) && !mask.size) {
        observer.disconnect();
        registry.delete('tw-imprint-start');
      }
    }
    function finish() {
      clearTimeout(timer);
      reveal();
      animation.cancel();
      ink.remove();
      running.delete(item);
    }
    const timer = setTimeout(reveal, delay + 64);
    animation.onfinish = () => {
      if (held && ink.isConnected) {
        ink.className = 'tw-printed';
        animation.cancel();
        running.delete(item);
        clearTimeout(timer);
        reveal();
      } else finish();
    };
  }

  function stamp(editor, text, impact) {
    if (motion.matches || (text != null && (text.length > 16 || /[\r\n]/.test(text)))) return;
    const current = generation;
    function commit(retry) {
      if (current !== generation || motion.matches) return;
      const glyphs = impressions(editor, text);
      if (!glyphs) {
        if (retry) requestAnimationFrame(() => commit(false));
        return;
      }
      const pane = editor.view.dom.closest('.pane');
      if (!pane || !panes.contains(pane)) return;
      const delay = Math.max(0, impact - performance.now());
      const interval = Math.min(27, 86 / Math.max(1, glyphs.length - 1));
      const line = paper.prepare(glyphs, delay, interval, measure);
      const bounds = pane.getBoundingClientRect();
      glyphs.forEach((glyph, i) => {
        const item = measure(glyph, bounds, pane);
        if (item && glyph.glyph.trim()) press(line?.printable.includes(glyph) ? line.row : pane, item, delay + i * interval);
      });
    }
    // Let the editor commit its DOM transaction, still before the first paint.
    queueMicrotask(() => commit(true));
  }

  return { stamp, reset, destroy: reset };
}
