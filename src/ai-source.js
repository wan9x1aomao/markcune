// AI selection rewrite & lightweight generation for Source Mode (CodeMirror).
//
// Mirrors the Rich Mode contract: never mutates the document until the user clicks 「采纳」 (or presses ⌘↵),
// streams tokens live with instant Esc / 「停止」 cancellation, and applies in a single CodeMirror transaction
// so one Undo brings the original Markdown back.
import { ai, onAiChange } from './ai-core.js';
import { allSkills } from './ai-skills.js';
import { formatKeys, prompt, showMenu, toast } from './ui.js';

let activeCleanup = null;

function cleanPreview(raw) {
  let s = String(raw ?? '').trimStart();
  if (s.startsWith('```')) {
    const nl = s.indexOf('\n');
    if (nl === -1) return '';
    if (nl <= 19 && !s.slice(3, nl).includes(' ')) s = s.slice(nl + 1);
  }
  const end = s.trimEnd();
  if (end.endsWith('```')) s = end.slice(0, -3).trimEnd();
  return s;
}

function placeFloatingCard(card, view, from, to) {
  let startBox;
  let endBox;
  try {
    startBox = view.coordsAtPos(Math.min(from, view.state.doc.length));
    endBox = view.coordsAtPos(Math.min(to, view.state.doc.length));
  } catch {
    return;
  }
  if (!startBox || !endBox) return;
  const hostRect = view.dom.getBoundingClientRect();
  const width = card.offsetWidth || 320;
  const height = card.offsetHeight || 80;
  card.style.maxWidth = `${Math.max(260, Math.round(hostRect.width - 24))}px`;
  const left = Math.max(12, Math.min(startBox.left, window.innerWidth - width - 12));
  let top = endBox.bottom + 8;
  if (top + height > window.innerHeight - 12) {
    top = Math.max(12, startBox.top - height - 8);
  }
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

export async function proposeSourceRange(view, from, to, instruction, label, { light = false } = {}) {
  if (from === to) {
    toast('先选中要改的文字');
    return;
  }
  const source = view.state.sliceDoc(from, to);
  if (!source.trim()) {
    toast('先选中要改的文字');
    return;
  }

  activeCleanup?.();
  const controller = new AbortController();
  let cancelled = false;
  let settled = false;
  let finalText = '';

  const card = document.createElement('div');
  card.className = 'ai-source-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'AI 源码改写建议');
  card.innerHTML = `
    <div class="ai-source-preview ai-streaming" hidden></div>
    <div class="ai-bar ai-bar-busy ai-source-bar">
      <span class="ai-bar-tag">AI</span>
      <span class="ai-bar-note"></span>
      <span class="ai-bar-actions">
        <button type="button" data-act="cancel">停止<kbd>esc</kbd></button>
      </span>
    </div>`;

  const previewEl = card.querySelector('.ai-source-preview');
  const barEl = card.querySelector('.ai-source-bar');
  const noteEl = card.querySelector('.ai-bar-note');
  const actionsEl = card.querySelector('.ai-bar-actions');
  noteEl.textContent = '正在改写…';

  const reposition = () => placeFloatingCard(card, view, from, to);

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      teardown(true);
    } else if (settled && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      applyAccept();
    }
  };

  function teardown(abortStream = false) {
    if (abortStream && !settled && !cancelled) {
      cancelled = true;
      controller.abort();
    }
    window.removeEventListener('scroll', reposition, true);
    window.removeEventListener('resize', reposition);
    document.removeEventListener('keydown', onKey, true);
    card.remove();
    if (activeCleanup === teardown) activeCleanup = null;
  }

  function applyAccept() {
    if (!settled) return;
    if (view.state.doc.length < to || view.state.sliceDoc(from, to) !== source) {
      teardown(false);
      toast('文档已经变了，请重新选中');
      return;
    }
    view.dispatch({
      changes: { from, to, insert: finalText },
      selection: { anchor: from + finalText.length },
    });
    teardown(false);
    view.focus();
  }

  activeCleanup = teardown;
  card.addEventListener('mousedown', (event) => event.preventDefault());
  card.addEventListener('click', (event) => {
    const act = event.target.closest('button')?.dataset.act;
    if (!act) return;
    if (act === 'cancel' || act === 'reject') {
      teardown(!settled);
      view.focus();
    } else if (act === 'accept') {
      applyAccept();
    } else if (act === 'retry') {
      teardown(false);
      proposeSourceRange(view, from, to, instruction, label, { light });
    }
  });

  document.body.appendChild(card);
  window.addEventListener('scroll', reposition, { capture: true, passive: true });
  window.addEventListener('resize', reposition);
  document.addEventListener('keydown', onKey, true);
  requestAnimationFrame(reposition);

  let raf = 0;
  let latest = '';
  try {
    const raw = await ai.rewrite(source, instruction, {
      light,
      signal: controller.signal,
      onChunk: (_delta, fullText) => {
        if (cancelled) return;
        const cleaned = cleanPreview(fullText);
        if (!cleaned) return;
        latest = cleaned;
        if (previewEl.hidden) {
          previewEl.hidden = false;
          noteEl.textContent = '正在生成…';
        }
        if (!raf) {
          raf = requestAnimationFrame(() => {
            raf = 0;
            if (cancelled) return;
            previewEl.textContent = latest;
            reposition();
          });
        }
      },
    });
    cancelAnimationFrame(raf);
    if (cancelled) return;
    finalText = raw.trim();
    if (!finalText) {
      teardown(false);
      toast('AI 没有给出改写结果');
      return;
    }
    if (finalText === source.trim()) {
      teardown(false);
      toast('AI 认为这里不用改');
      return;
    }
    if (view.state.doc.length < to || view.state.sliceDoc(from, to) !== source) {
      teardown(false);
      toast('文档已经变了，请重新选中');
      return;
    }
    settled = true;
    previewEl.hidden = false;
    previewEl.classList.remove('ai-streaming');
    previewEl.textContent = finalText;
    barEl.classList.remove('ai-bar-busy');
    noteEl.textContent = label || '改写';
    noteEl.title = instruction;
    actionsEl.innerHTML = `
      <button type="button" data-act="accept">采纳<kbd>${formatKeys('Mod+↵')}</kbd></button>
      <button type="button" data-act="retry">重来</button>
      <button type="button" data-act="reject">拒绝<kbd>esc</kbd></button>`;
    requestAnimationFrame(reposition);
  } catch (error) {
    cancelAnimationFrame(raf);
    if (cancelled) return;
    teardown(false);
    toast(String(error?.message ?? error));
  }
}

export function openSourceSkillMenu(view, anchor) {
  const sel = view.state.selection.main;
  const from = sel.from;
  const to = sel.to;
  const sample = from < to ? view.state.sliceDoc(from, to) : '';
  const items = allSkills(sample).map((skill) => ({
    label: skill.label,
    hint: skill.hint,
    run: () => proposeSourceRange(view, from, to, skill.instruction, skill.label, { light: Boolean(skill.light) }),
  }));
  showMenu(items, anchor, {
    title: '改写选中文字',
    input: {
      placeholder: '输入怎么改，回车直接生成…',
      onSubmit: (instruction) => proposeSourceRange(view, from, to, instruction, instruction),
    },
  });
}

export function installSourceAiActions(view) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ai-pick';
  button.title = '用 AI 改写选中的文字';
  button.textContent = '✦ AI';
  button.hidden = true;
  document.body.appendChild(button);

  let pointerDown = false;
  let dragging = false;

  const hide = () => {
    button.hidden = true;
    button.classList.remove('ai-pick-banner');
  };

  const endDrag = () => {
    if (!pointerDown && !dragging) return;
    pointerDown = false;
    dragging = false;
    refresh();
  };

  const onPointerDown = (event) => {
    if (event.button !== 0 || !view.dom.contains(event.target)) return;
    pointerDown = true;
    dragging = false;
    hide();
  };

  const onPointerMove = (event) => {
    if (!pointerDown) return;
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    dragging = true;
    hide();
  };

  const place = () => {
    if (dragging || !ai.available() || !view.hasFocus) return hide();
    const sel = view.state.selection.main;
    if (sel.empty) return hide();
    const paneRect = view.dom.getBoundingClientRect();
    const isAll = sel.from === 0 && sel.to >= view.state.doc.length && view.state.doc.length > 0;
    if (isAll) {
      button.classList.add('ai-pick-banner');
      button.hidden = false;
      const bw = button.offsetWidth || 56;
      const centerX = paneRect.left + paneRect.width / 2 - bw / 2;
      button.style.left = `${Math.max(12, Math.min(centerX, window.innerWidth - bw - 12))}px`;
      button.style.top = `${Math.max(54, paneRect.top + 12)}px`;
      return;
    }
    let box;
    try {
      box = view.coordsAtPos(sel.from);
    } catch {
      box = null;
    }
    const inView = box && box.bottom >= paneRect.top && box.top <= paneRect.bottom;
    if (!inView) {
      button.classList.add('ai-pick-banner');
      button.hidden = false;
      const bw = button.offsetWidth || 56;
      const centerX = paneRect.left + paneRect.width / 2 - bw / 2;
      button.style.left = `${Math.max(12, Math.min(centerX, window.innerWidth - bw - 12))}px`;
      button.style.top = `${Math.max(54, paneRect.top + 12)}px`;
      return;
    }
    button.classList.remove('ai-pick-banner');
    button.hidden = false;
    const bw = button.offsetWidth || 52;
    const bh = button.offsetHeight || 26;
    button.style.left = `${Math.max(12, Math.min(box.left, window.innerWidth - bw - 12))}px`;
    button.style.top = `${Math.max(paneRect.top + 8, Math.min(box.top - bh - 8, window.innerHeight - bh - 12))}px`;
  };

  let frame = 0;
  const refresh = () => {
    if (dragging) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(place);
  };

  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', endDrag, true);
  window.addEventListener('pointercancel', endDrag, true);
  window.addEventListener('blur', endDrag);
  document.addEventListener('selectionchange', refresh);
  view.dom.addEventListener('keyup', refresh);
  window.addEventListener('scroll', refresh, { capture: true, passive: true });
  window.addEventListener('resize', refresh);
  const stopWatching = onAiChange(refresh);

  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    const box = button.getBoundingClientRect();
    hide();
    openSourceSkillMenu(view, { x: box.left, y: box.bottom + 4, origin: 'top left' });
  });

  return {
    destroy() {
      endDrag();
      activeCleanup?.(true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', endDrag, true);
      window.removeEventListener('pointercancel', endDrag, true);
      window.removeEventListener('blur', endDrag);
      document.removeEventListener('selectionchange', refresh);
      view.dom.removeEventListener('keyup', refresh);
      window.removeEventListener('scroll', refresh, { capture: true });
      window.removeEventListener('resize', refresh);
      stopWatching();
      cancelAnimationFrame(frame);
      button.remove();
    },
  };
}

export function sourceSkillCommands(view) {
  const items = allSkills().map((skill) => ({
    id: `ai-${skill.id}`,
    title: `AI 改写：${skill.label}`,
    hint: skill.hint,
    keys: '',
    run: () => {
      const { from, to } = view.state.selection.main;
      proposeSourceRange(view, from, to, skill.instruction, skill.label, { light: Boolean(skill.light) });
    },
  }));
  items.push({
    id: 'ai-freeform',
    title: 'AI 自由改写…',
    hint: '输入临时要求',
    keys: '',
    run: async () => {
      const { from, to } = view.state.selection.main;
      if (from === to) {
        toast('先选中要改的文字');
        return;
      }
      const instruction = await prompt({ title: '输入改写或生成要求', okLabel: '开始生成' });
      if (instruction?.trim()) {
        proposeSourceRange(view, from, to, instruction.trim(), instruction.trim());
      }
    },
  });
  return items;
}
