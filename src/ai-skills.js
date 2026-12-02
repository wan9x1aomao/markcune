// The rewrite commands, and the small button that appears next to a selection.
//
// There is no chat panel: a selection plus one click is the whole interface.
// The instructions below are rewritten for this editor, not copied from anywhere.
import { AllSelection } from '@milkdown/kit/prose/state';
import { onAiChange, ai } from './ai-core.js';
import { blocksIn, propose, proposeEach, proposePrevious, proposeRange } from './ai-proposal.js';
import { prompt, showMenu, toast } from './ui.js';

const TRANSLATE_AUTO = {
  id: 'translate',
  label: '中英互译',
  hint: '自动识别 · 保留 Markdown',
  instruction:
    '自动识别这段文字的主要语言：若为中文则翻译成自然地道的英文，若为英文或其他外文则翻译成自然流畅的简体中文，严格保留 Markdown 标记与代码原样。',
};

/**
 * Inspects `text` to pick the natural translation direction:
 * Chinese-heavy text → English; English-heavy text → Simplified Chinese; otherwise auto-detect.
 */
export function detectTranslateSkill(text) {
  const raw = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ');
  const cjk = (raw.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const latin = (raw.match(/[A-Za-z]/g) || []).length;
  if (latin > 0 && (cjk === 0 || (latin >= 4 && cjk < latin * 0.15))) {
    return {
      id: 'translate',
      label: '译成中文',
      hint: '英 → 中 · 保留 Markdown',
      instruction: '把这段文字翻译成自然流畅的简体中文，保留 Markdown 标记与代码原样。',
    };
  }
  if (cjk > 0) {
    return {
      id: 'translate',
      label: '译成英文',
      hint: '中 → 英 · 保留 Markdown',
      instruction: '把这段文字翻译成自然地道的英文，保留 Markdown 标记与代码原样。',
    };
  }
  return TRANSLATE_AUTO;
}

/** `instruction` is the sentence the model receives; keep it short and about the text, not the UI. */
export const SKILLS = [
  { id: 'polish', label: '润色', hint: '更通顺，不改意思', instruction: '把这段文字改得更通顺自然，保持原意、语气和信息量不变。' },
  { id: 'tighten', label: '精简', hint: '删掉冗余', instruction: '删掉冗余和重复的表述，让句子更紧，但不要丢掉任何信息。' },
  { id: 'formal', label: '更正式', hint: '书面表达', instruction: '把这段文字改成正式、书面的表达，适合文档或公文。' },
  { id: 'casual', label: '更轻松', hint: '口语一点', instruction: '把这段文字改得更轻松、口语化，像在跟人讲话。' },
  TRANSLATE_AUTO,
  { id: 'fix', label: '改错别字', hint: '只动错字和标点', instruction: '只修正错别字和标点，其余一字不改。' },
];

/** Lightweight generation tasks routed through `fastModel` (`fast` / `gemini-3.8-flash-c-pg`). */
export const LIGHT_SKILLS = [
  {
    id: 'summary',
    label: '提炼摘要',
    hint: '轻量快模型',
    light: true,
    instruction: '提炼这段文字的核心摘要（1～3 句话），保留关键结论与数字，不要寒暄。',
  },
  {
    id: 'heading',
    label: '生成标题',
    hint: '轻量快模型',
    light: true,
    instruction: '为这段文字拟一个简明准确的 Markdown 二级标题（## 标题），并在标题下一行完整保留原文。',
  },
];

/**
 * The user's own rewrites, added in the settings panel. They are ordinary instructions typed by the
 * user and sent like any other — the shell still owns the built-in prompts above.
 */
export function customSkills() {
  const list = Array.isArray(ai.status.custom) ? ai.status.custom : [];
  return list
    .filter((item) => item && typeof item.instruction === 'string' && item.instruction.trim())
    .map((item, index) => ({
      id: `custom-${index + 1}`,
      label: String(item.label || '').trim() || `自定义 ${index + 1}`,
      hint: '自定义',
      instruction: String(item.instruction).trim(),
      custom: true,
    }));
}

/** Built-in rewrite skills, lightweight generation skills, then the user's own. */
export function allSkills(sampleText) {
  const base = sampleText == null
    ? SKILLS
    : SKILLS.map((skill) => (skill.id === 'translate' ? detectTranslateSkill(sampleText) : skill));
  return [...base, ...LIGHT_SKILLS, ...customSkills()];
}

/** How many paragraphs the current selection touches, or 0 when it cannot be split. */
function selectedBlocks(view) {
  const { from, to } = view.state.selection;
  if (from === to) return 0;
  return blocksIn(view.state.doc, from, to)?.length ?? 0;
}

/** Opens the skill list at `anchor`. `mode` decides what happens after a skill is picked. */
export function openSkillMenu(view, mode, anchor, title) {
  const { from, to } = view.state.selection;
  const sample = from < to ? view.state.doc.textBetween(from, to, '\n', ' ') : '';
  const resolvedAnchor = anchor ?? (() => {
    const pane = view.dom.closest('#rich-pane') || view.dom;
    const rect = pane.getBoundingClientRect();
    return { x: Math.max(16, rect.left + rect.width / 2 - 110), y: Math.max(54, rect.top + 16), origin: 'top left' };
  })();
  const run = (skill) =>
    mode === 'each'
      ? proposeEach(view, skill.instruction, skill.label, { from, to, light: Boolean(skill.light) })
      : proposeRange(view, from, to, skill.instruction, skill.label, { light: Boolean(skill.light) });
  const items = allSkills(sample).map((skill) => ({
    label: skill.label,
    hint: skill.hint,
    run: () => run(skill),
  }));
  if (mode !== 'each') {
    const count = selectedBlocks(view);
    if (count > 1) {
      // One request per paragraph, then a list to settle them in. Only offered when there is more
      // than one paragraph: for a single one it is just a slower rewrite.
      items.push('separator', {
        label: `逐段改写（${count} 段）…`,
        hint: '每段一条建议',
        run: () => openSkillMenu(view, 'each', resolvedAnchor, '逐段改写：选一个技能'),
      });
    }
  }
  showMenu(items, resolvedAnchor, {
    title: title ?? (mode === 'each' ? '逐段改写：选一个技能' : '改写选中文字'),
    input: {
      placeholder: mode === 'each' ? '输入逐段改写要求，回车生成…' : '输入怎么改，回车直接生成…',
      onSubmit: (instruction) =>
        mode === 'each'
          ? proposeEach(view, instruction, instruction, { from, to })
          : proposeRange(view, from, to, instruction, instruction),
    },
  });
}

function visibleToolbarAiButton(view) {
  const host = view.dom.closest('.milkdown');
  const toolbar = host?.querySelector('.milkdown-toolbar');
  if (!toolbar || toolbar.dataset.show !== 'true') return null;
  const rect = toolbar.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const btn = toolbar.querySelector('[data-toolbar-item="ai"]');
  if (!btn || getComputedStyle(btn).display === 'none') return null;
  return btn;
}

/**
 * Coordinates the AI selection trigger:
 * - On normal text selections, the AI button lives directly inside `.milkdown-toolbar` (never
 *   floating on top of selected text), and `.ai-pick` stays hidden.
 * - On AllSelection (`Cmd/Ctrl+A`) or when Crepe hides its formatting toolbar, `.ai-pick` appears
 *   at the top-center of the visible editor pane instead of falling to the bottom of the document.
 * - Suppresses floating toolbar/button layout churn while the user is actively dragging a selection.
 */
export function installAiActions(view) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ai-pick';
  button.title = '用 AI 改写选中的文字';
  button.textContent = '✦ AI';
  button.hidden = true;
  document.body.appendChild(button);

  let pointerDown = false;
  let draggingSelection = false;

  const hide = () => {
    button.hidden = true;
    button.classList.remove('ai-pick-banner');
  };

  const endDrag = () => {
    if (!pointerDown && !draggingSelection) return;
    pointerDown = false;
    draggingSelection = false;
    document.body.classList.remove('is-selecting');
    refresh();
  };

  const onPointerDown = (event) => {
    if (event.button !== 0 || !view.dom.contains(event.target)) return;
    pointerDown = true;
    draggingSelection = false;
    hide();
  };

  const onPointerMove = (event) => {
    if (!pointerDown) return;
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    if (!draggingSelection) {
      draggingSelection = true;
      document.body.classList.add('is-selecting');
      hide();
    }
  };

  const place = () => {
    if (draggingSelection || !ai.available() || !view.hasFocus()) return hide();
    const { selection } = view.state;
    const { from, to } = selection;
    if (from === to) return hide();
    // When Crepe's floating formatting toolbar is visible, its built-in AI button handles the action
    // so no second pill floats over the selected words.
    if (visibleToolbarAiButton(view)) return hide();

    const pane = view.dom.closest('#rich-pane') || view.dom;
    const paneRect = pane.getBoundingClientRect();
    const isAll = selection instanceof AllSelection || (from <= 1 && to >= view.state.doc.content.size - 1);

    if (isAll) {
      button.classList.add('ai-pick-banner');
      button.hidden = false;
      const bw = button.offsetWidth || 56;
      const centerX = paneRect.left + paneRect.width / 2 - bw / 2;
      const top = Math.max(54, paneRect.top + 12);
      button.style.left = `${Math.max(12, Math.min(centerX, window.innerWidth - bw - 12))}px`;
      button.style.top = `${Math.min(top, window.innerHeight - 40)}px`;
      return;
    }

    let box = null;
    try {
      box = view.coordsAtPos(from);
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
    const top = Math.max(paneRect.top + 8, Math.min(box.top - bh - 8, window.innerHeight - bh - 12));
    const left = Math.max(12, Math.min(box.left, window.innerWidth - bw - 12));
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;
  };

  let frame = 0;
  let toolbarTimer = 0;
  const refresh = () => {
    if (draggingSelection) return;
    cancelAnimationFrame(frame);
    clearTimeout(toolbarTimer);
    frame = requestAnimationFrame(() => {
      place();
      // Crepe's TooltipProvider debounces by 20ms; re-check right after so `.ai-pick` yields
      // cleanly once `.milkdown-toolbar` finishes showing (or appears if it stayed hidden).
      toolbarTimer = window.setTimeout(place, 40);
    });
  };

  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', endDrag, true);
  window.addEventListener('pointercancel', endDrag, true);
  window.addEventListener('blur', endDrag);
  document.addEventListener('selectionchange', refresh);
  window.addEventListener('scroll', refresh, { capture: true, passive: true });
  window.addEventListener('resize', refresh);
  const stopWatching = onAiChange(refresh);

  // mousedown would collapse the selection we are about to use.
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    // Measure before hiding: a hidden element reports a zero rect, which pins the menu to the corner.
    const box = button.getBoundingClientRect();
    hide();
    openSkillMenu(view, 'single', { x: box.left, y: box.bottom + 4, origin: 'top left' });
  });

  return {
    destroy() {
      endDrag();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', endDrag, true);
      window.removeEventListener('pointercancel', endDrag, true);
      window.removeEventListener('blur', endDrag);
      document.removeEventListener('selectionchange', refresh);
      window.removeEventListener('scroll', refresh, { capture: true });
      window.removeEventListener('resize', refresh);
      stopWatching();
      cancelAnimationFrame(frame);
      clearTimeout(toolbarTimer);
      button.remove();
    },
  };
}

/** Command-palette entries, so a keyboard-only user never needs the button. */
export function skillCommands(view) {
  const items = allSkills().map((skill) => ({
    id: `ai-${skill.id}`,
    title: `AI 改写：${skill.label}`,
    hint: skill.hint,
    keys: '',
    run: () => propose(view, skill.instruction, skill.label, { light: Boolean(skill.light) }),
  }));
  items.push({
    id: 'ai-freeform',
    title: 'AI 自由改写…',
    hint: '输入临时要求',
    keys: '',
    run: async () => {
      const { from, to } = view.state.selection;
      if (from === to) {
        toast('先选中要改的文字');
        return;
      }
      const instruction = await prompt({ title: '输入改写或生成要求', okLabel: '开始生成' });
      if (instruction?.trim()) {
        proposeRange(view, from, to, instruction.trim(), instruction.trim());
      }
    },
  });
  items.push({
    id: 'ai-each',
    title: 'AI 逐段改写…',
    hint: '每段一条建议',
    keys: '',
    run: () => {
      const { from } = view.state.selection;
      let point = { x: 80, y: 120 };
      try {
        const box = view.coordsAtPos(from);
        point = { x: box.left, y: box.bottom + 4, origin: 'top left' };
      } catch {
        // A caret outside the viewport still gets a usable menu.
      }
      openSkillMenu(view, 'each', point);
    },
  });
  return items;
}

/**
 * The slash-menu entries. A slash command can only be typed in a block that holds nothing but the
 * command, so it acts on the paragraph above — the one the user just finished writing.
 * Returns nothing at all when AI is not configured: an unused feature leaves no trace in the menu.
 */
export function slashItems() {
  if (!ai.available()) return [];
  return allSkills().map((skill) => ({
    key: `ai-${skill.id}`,
    label: `${skill.label}（上一段）`,
    run: (view) => proposePrevious(view, skill.instruction, skill.label, { light: Boolean(skill.light) }),
  }));
}
