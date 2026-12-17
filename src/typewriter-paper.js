import { TextSelection } from '@milkdown/kit/prose/state';

// The sheet is the actual editor. Only the row currently passing the type
// guide needs horizontal escapement. Finished paragraphs keep their margins.
export function createPaper(getEditor, stage, motion) {
  let pane, frame, travel, settle, start;
  const feeds = new Set();
  const row = document.createElement('div');
  row.className = 'tw-print-row';
  row.setAttribute('aria-hidden', 'true');

  function park() {
    clearTimeout(settle);
    if (travel) { travel.onfinish = null; travel.cancel(); travel = null; }
    pane?.style.removeProperty('--tw-strike-mask');
    pane?.removeAttribute('data-tw-printing');
    row.remove();
    row.replaceChildren();
  }
  function read() {
    const editor = getEditor();
    const view = editor?.view;
    if (!view?.dom.isConnected || view.isDestroyed) return;
    const next = view.dom.closest('.pane');
    if (!next) return;
    if (next !== pane) { park(); pane = next; }
    const sel = view.state.selection;
    const caret = view.coordsAtPos(sel.head);
    if (!caret) return;
    const bounds = pane.getBoundingClientRect();
    const last = view.state.doc.content.size - 1;
    const middle = (caret.top + caret.bottom) / 2;
    return { view, caret, bounds, middle, tail: sel.head >= last && sel.empty };
  }
  function align(state) {
    const { caret, bounds, middle, tail } = state;
    if (tail) {
      const dy = middle - bounds.bottom + 16;
      if (caret.bottom > bounds.bottom || dy < -3) pane.scrollTop += dy;
    } else if (caret.bottom > bounds.bottom || caret.top < bounds.top) {
      pane.scrollTop += caret.bottom - bounds.bottom + 6;
    }
  }
  // A native edit in WebKit replaces the backing text node before the
  // selection catches up. A mask on the editor survives that replacement.
  // Stop at the current baseline, never the row above a soft wrap.
  function cover(top) {
    const root = pane.querySelector('#editor');
    const depth = Math.max(0, Math.ceil(root.getBoundingClientRect().bottom - top + 1));
    pane.style.setProperty('--tw-strike-mask', depth + 'px');
    pane.setAttribute('data-tw-printing', '');
  }
  function before(input) {
    const state = read();
    start = state?.tail ? state.view.dom.getBoundingClientRect().top : null;
    if (state?.tail && input === 'insertText' && !motion.matches && !row.isConnected) {
      cover(state.caret.top);
      // An editor input rule can consume a native edit without inserting ink.
      clearTimeout(settle);
      settle = setTimeout(park, 96);
    }
  }
  function reveal() {
    cancelAnimationFrame(frame);
    const editor = getEditor();
    frame = requestAnimationFrame(() => {
      if (getEditor() !== editor || editor?.view?.composing) return;
      const state = read();
      if (!state) return;
      align(state);
      const { view, tail } = state;
      // Measure the real line advance, including a soft wrap or a paragraph
      // change. Animate only the printed text. No second scroll on Enter.
      const distance = start == null ? 0 : start - view.dom.getBoundingClientRect().top;
      start = null;
      if (!tail || motion.matches || distance < 7 || distance > 64) return;
      // Moving the active block itself makes CM and WebKit scroll the
      // caret twice. Feed only already printed, visible blocks instead.
      const blocks = [];
      for (let block = (view.contentDOM ?? view.dom).lastElementChild?.previousElementSibling; block; block = block.previousElementSibling) {
        if (block.classList.contains('prosemirror-virtual-cursor')) continue;
        if (block.getBoundingClientRect().bottom < state.bounds.top - distance) break;
        blocks.push(block);
      }
      for (const block of blocks) {
        const feed = block.animate([
          { transform: 'translateY(' + distance + 'px)' }, { transform: 'translateY(0)' },
        ], { duration: 128, easing: 'cubic-bezier(.3,0,.24,1)', composite: 'add' });
        feeds.add(feed);
        feed.onfinish = feed.oncancel = () => feeds.delete(feed);
      }
    });
  }
  // The impression floats over a masked native line. Only intercept presses on
  // that moving text. Map through the live displacement, including mid-recoil.
  let hit, anchor;
  function point(event) {
    const dragging = event.type === 'mousemove';
    if (dragging && (anchor == null || event.buttons !== 1)) return;
    const view = getEditor()?.view;
    if (!dragging) anchor = null;
    if (!view || view.isDestroyed || view.composing || event.metaKey || event.altKey || event.ctrlKey) return;
    const { clientX: x, clientY: y } = event;
    if (!dragging && (event.detail <= 1 || row.isConnected)) {
      hit = null;
      if (!row.isConnected) return;
      const run = [...row.children].map(el => el.getBoundingClientRect()).find(r =>
        x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
      if (!run) return;
      const dx = parseFloat(getComputedStyle(row).translate);
      if (dx) hit = { dx, top: run.top, bottom: run.bottom };
    }
    if (!hit) return;
    const left = x - (y >= hit.top && y <= hit.bottom ? hit.dx : 0);
    const pos = view.posAtCoords({ left, top: y })?.pos;
    if (pos == null) return;
    event.preventDefault();
    event.stopPropagation();
    const { doc, selection, tr } = view.state;
    const $pos = doc.resolve(pos);
    let head = pos;
    if (!dragging) {
      anchor = event.shiftKey ? selection.anchor : pos;
      if (event.detail >= 3 && $pos.parent.inlineContent) {
        anchor = $pos.start();
        head = $pos.end();
      } else if (event.detail === 2 && $pos.parent.inlineContent && Intl.Segmenter) {
        const text = $pos.parent.textBetween(0, $pos.parent.content.size, '', '\uFFFC');
        // A hit on the right half of a glyph resolves to the caret after it.
        const index = $pos.parentOffset - (view.coordsAtPos(pos).left > left ? 1 : 0);
        const word = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)
          .containing(Math.max(0, Math.min(index, text.length - 1)));
        if (word) {
          anchor = $pos.start() + word.index;
          head = anchor + word.segment.length;
        }
      }
      view.focus();
    }
    const next = TextSelection.between(doc.resolve(anchor), doc.resolve(head));
    if (!selection.eq(next)) view.dispatch(tr.setSelection(next).setMeta('pointer', true));
  }
  function releasePoint() { anchor = null; }

  function contact() {
    const state = read();
    const width = stage.firstElementChild.getBoundingClientRect().width;
    const offset = state?.tail ? state.bounds.bottom - state.middle : 16;
    return 121.44 - Math.max(10, Math.min(26, offset)) * 1840 / width;
  }

  // Read only the last visual row, even when a paragraph wraps. Use real
  // DOM ranges so a CJK character is never assumed to be one Latin space.
  function prepare(glyphs, delay, interval, measure) {
    park();
    const state = read();
    if (!state) return;
    align(state);
    const { tail, view, bounds } = state;
    if (!tail || motion.matches || view !== glyphs.at(-1)?.view) return;
    const last = glyphs.at(-1).range.getBoundingClientRect();
    if (!last.width || last.bottom < bounds.bottom - 40 || last.top > bounds.bottom) return;
    const middle = (last.top + last.bottom) / 2;
    const printable = glyphs.filter(g => {
      const r = g.range.getBoundingClientRect();
      return r.top <= middle && r.bottom >= middle;
    });
    let pos = printable[0].pos - printable[0].glyph.length;
    while (pos > 0) {
      const { node, offset } = view.domAtPos(pos, -1);
      if (node.nodeType !== Node.TEXT_NODE || !offset) break;
      const range = document.createRange();
      range.setEnd(node, offset);
      // Binary search for the first offset sharing the strike baseline.
      let lo = 0, hi = offset;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        range.setStart(node, mid);
        if (range.getBoundingClientRect().top < last.top - last.height * .5) lo = mid + 1;
        else hi = mid;
      }
      if (lo === offset) break;
      range.setStart(node, lo);
      const rect = range.getBoundingClientRect();
      if (rect.bottom < middle || rect.top > middle || !rect.width) break;
      const run = measure({ range, glyph: range.toString(), view, pos }, bounds, pane);
      if (!run) break;
      run.ink.className = 'tw-printed';
      row.append(run.ink);
      pos -= offset - lo;
      if (lo) break;
    }
    const center = bounds.left + bounds.width / 2;
    const end = center - last.right;
    const cursor = document.createElement('i');
    cursor.className = 'tw-print-caret';
    cursor.style.left = last.right - bounds.left + 'px';
    cursor.style.top = last.top - bounds.top + pane.scrollTop + 'px';
    cursor.style.height = last.height + 'px';
    row.append(cursor);
    const duration = 90 + (printable.length - 1) * interval;
    const positions = printable.map((item, index) => {
      const rect = item.range.getBoundingClientRect();
      return {
        translate: (center - (rect.left + rect.right) / 2) + 'px',
        offset: index * interval / duration,
      };
    });
    if (printable.length === 1 && printable[0].glyph === ' ') {
      // One blank step of the escapement, without a typebar or ribbon feed.
      positions[0].translate = (center - last.left) + 'px';
      delay = 0;
    }
    // Hold the impression until the type clears the ribbon, then let the
    // escapement catch its next tooth. The rest of the page stays put.
    positions.push(
      { ...positions.at(-1), offset: 1 - 58 / duration, easing: 'cubic-bezier(.32,0,.19,1)' },
      { translate: (end - .8) + 'px', offset: 1 - 20 / duration },
      { translate: end + 'px' },
    );
    cover(last.top);
    pane.append(row);
    row.style.translate = end + 'px';
    travel = row.animate(positions, { duration, delay: delay + (glyphs.length - printable.length) * interval, fill: 'backwards' });
    settle = setTimeout(() => {
      travel = row.animate([{ translate: end + 'px' }, { translate: '0px' }], { duration: 155, easing: 'ease-out', fill: 'forwards' });
      travel.onfinish = park;
    }, end < -24 ? 430 : 1050);
    return { row, printable };
  }
  function reset() {
    cancelAnimationFrame(frame);
    for (const feed of feeds) feed.cancel();
    feeds.clear();
    anchor = hit = null;
    start = null;
    park();
  }
  return { before, reveal, contact, prepare, reset, park, point, releasePoint };
}
