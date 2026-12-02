// "Tidy format": the command and the floating button that offers it. Text logic lives in tidy.js.
// The model is chosen in Rust behind api.aiLabel: the user's own key when one is set, the team gateway otherwise.
// This page only sends lines in chunks and gets labels back; a chunk that fails keeps the rule labels.
import { api } from './bridge.js';
import {
  applyLabels,
  chunkLines,
  chunkNeedsAi,
  needsTidy,
  normalizeChunkHeadings,
  previewLineForAi,
  ruleLabels,
  sameWords,
  splitLines,
  validateLabels,
} from './tidy.js';
import { formatKeys, toast } from './ui.js';

const MAX_CHECK_CHARS = 200_000; // beyond this the button check is skipped to keep typing smooth
const RETRY_MS = 1500; // a long document means many requests; a busy provider means slow down, not give up
const DEFAULT_CONCURRENCY = 2;
let labelSeq = 0;

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('已取消'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** One chunk. Retried once when the provider says it is being asked too often. */
async function labelChunk(part, { onRateLimit, signal, callLabel = api.aiLabel, cancelLabel = api.aiCancel } = {}) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new Error('已取消');
    const requestId = `tidy-${++labelSeq}-${Date.now()}`;
    const onAbort = () => {
      cancelLabel?.(requestId)?.catch?.(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await callLabel(part, requestId);
    } catch (error) {
      if (signal?.aborted) throw new Error('已取消');
      if (/频繁|429/.test(String(error))) {
        onRateLimit?.();
        if (attempt < 1) {
          await sleepAbortable(RETRY_MS, signal);
          continue;
        }
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Labels for all lines: the model when it is reachable and answers well, the rules otherwise.
 * Runs up to `concurrency` chunks in flight (default 2) and automatically drops to 1 on HTTP 429.
 */
export async function labelLines(
  lines,
  { onProgress, concurrency = DEFAULT_CONCURRENCY, signal, checkAvailable = api.aiAvailable, callLabel = api.aiLabel } = {},
) {
  const rules = ruleLabels(lines);
  const configured = await checkAvailable().catch(() => false);
  if (!configured) return { labels: rules, ai: false, configured: false, failed: 0, cancelled: false };
  const labels = [...rules];
  const chunks = chunkLines(lines).filter(([from, to]) => chunkNeedsAi(lines, rules, from, to));
  if (!chunks.length) {
    return {
      labels: normalizeChunkHeadings(lines, labels),
      ai: false,
      configured: true,
      failed: 0,
      cancelled: false,
      error: '',
      chunks: 0,
    };
  }
  let failed = 0;
  let completed = 0;
  let firstError = '';
  let maxActive = Math.max(1, Math.min(concurrency, chunks.length || 1));
  let nextIndex = 0;
  let active = 0;

  onProgress?.(0, chunks.length);
  await new Promise((resolve) => {
    const pump = () => {
      if (signal?.aborted) {
        if (active === 0) resolve();
        return;
      }
      if (nextIndex >= chunks.length && active === 0) {
        resolve();
        return;
      }
      while (!signal?.aborted && active < maxActive && nextIndex < chunks.length) {
        const index = nextIndex++;
        const [from, to] = chunks[index];
        const part = lines.slice(from, to);
        const preview = part.map((line) => previewLineForAi(line));
        active++;
        labelChunk(preview, {
          signal,
          callLabel,
          onRateLimit: () => {
            maxActive = 1;
          },
        })
          .then((raw) => {
            if (signal?.aborted) return;
            const checked = validateLabels(raw, part);
            if (!checked) throw new Error('标签对不上原文');
            checked.forEach((label, i) => {
              labels[from + i] = label;
            });
          })
          .catch((error) => {
            if (signal?.aborted) return;
            failed++;
            firstError ||= String(error);
          })
          .finally(() => {
            active--;
            if (!signal?.aborted) {
              completed++;
              onProgress?.(completed, chunks.length);
            }
            pump();
          });
      }
    };
    pump();
  });

  if (signal?.aborted) {
    return { labels: rules, ai: false, configured: true, failed, cancelled: true, error: '已取消', chunks: chunks.length };
  }
  return {
    labels: normalizeChunkHeadings(lines, labels),
    ai: failed < chunks.length,
    configured: true,
    failed,
    cancelled: false,
    error: firstError,
    chunks: chunks.length,
  };
}

/** Tidies the document in `editor`. One replace, so one undo brings the old text back. Returns true when it changed the text. */
export async function tidyDocument(editor, { onProgress, signal, getEditor } = {}) {
  const before = editor.getMarkdown();
  if (!before.trim()) {
    toast('文档是空的');
    return false;
  }
  const lines = splitLines(before);
  const { labels, ai, configured, failed, cancelled, error, chunks } = await labelLines(lines, { onProgress, signal });
  if (cancelled || signal?.aborted) {
    toast('已取消整理');
    return false;
  }
  // Never clobber edits typed while waiting for AI, or write into a replaced/switched editor.
  if ((getEditor && getEditor() !== editor) || editor.getMarkdown() !== before) {
    toast('整理期间文档已变动，已保留你的最新内容');
    return false;
  }
  const after = applyLabels(lines, labels);
  // Safety net: markers and blank lines may change, words may not.
  if (!sameWords(before, after)) {
    toast('整理结果和原文的文字对不上，已放弃，原文没有改动');
    return false;
  }
  if (after.trim() === before.trim()) {
    toast('格式已经很整齐了');
    return false;
  }
  editor.setMarkdown(after);
  // A long document goes to the model in pieces, so the receipt says how many requests it took.
  const effort = chunks > 1 ? `分 ${chunks} 段` : '';
  const how = ai
    ? `AI 整理${effort ? `（${effort}）` : ''}${failed ? `，其中 ${failed} 段改用规则：${error}` : ''}`
    : configured
      ? `规则整理（AI 没有成功：${error}）`
      : '规则整理';
  toast(`已${how}，可以用撤销恢复`, configured && !ai ? 8000 : 4000);
  return true;
}

const NS = 'http://www.w3.org/2000/svg';
const GAP = 5; // space between the button and the progress ring
const STROKE = 3;
const LABEL = '<span class="spark">✦</span> 一键整理';
const HOLD_MS = 1100; // how long a finished ring stays on screen so 100% can be seen
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The floating button. It pops in a moment after editing stops when the text looks untidy, and goes away when it is
 * tidy again, when the user closes it for this document, or when a tidy finishes. While a tidy runs, a ring around the
 * button fills as the work goes: one full lap is 100%. With nothing to measure (a single request) an arc circles instead.
 */
export function createTidyHint({ button, getEditor, docKey }) {
  const dismissed = new Set();
  let timer;
  let running = false;
  let abortController = null;
  const go = button.querySelector('.go');
  const closeBtn = button.querySelector('.close');
  const idleTitle = `一键整理格式（${formatKeys('Mod+Alt+L')}）`;
  go.title = idleTitle;

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(NS, 'path');
  const arc = document.createElementNS(NS, 'path');
  for (const [el, cls] of [[track, 'track'], [arc, 'arc']]) {
    el.setAttribute('class', cls);
    el.setAttribute('pathLength', '100'); // so dash lengths are percentages whatever the button size
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke-width', String(STROKE));
    el.setAttribute('stroke-linecap', 'round');
    svg.appendChild(el);
  }
  button.appendChild(svg);

  /** A pill outline around the button that starts at the top centre and runs clockwise. */
  function fitRing() {
    const { width, height } = button.getBoundingClientRect();
    const w = width + GAP * 2;
    const h = height + GAP * 2;
    const m = STROKE / 2;
    const r = h / 2 - m;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.style.cssText = `width:${w}px;height:${h}px;left:${-GAP}px;top:${-GAP}px`;
    const d = `M ${w / 2} ${m} H ${w - m - r} A ${r} ${r} 0 0 1 ${w - m - r} ${h - m} H ${m + r} A ${r} ${r} 0 0 1 ${m + r} ${m} Z`;
    track.setAttribute('d', d);
    arc.setAttribute('d', d);
  }

  function setProgress(done, total) {
    if (total > 1) {
      const percent = Math.round((done / total) * 100);
      button.classList.remove('spinning');
      arc.setAttribute('stroke-dasharray', `${percent} ${100 - percent + 0.01}`);
      go.textContent = `整理中 ${percent}%`;
    } else {
      // One request: there is nothing to measure, so an arc circles the button.
      button.classList.add('spinning');
      arc.setAttribute('stroke-dasharray', '22 78');
      go.textContent = '整理中…';
    }
  }

  const hide = () => button.classList.remove('show');

  async function check() {
    const editor = getEditor();
    if (!editor || running || dismissed.has(docKey())) return hide();
    const text = await (editor.getMarkdownAsync?.() ?? editor.getMarkdown());
    if (text.length > MAX_CHECK_CHARS) return hide();
    const ai = await api.aiAvailable().catch(() => false);
    // Re-read after awaiting: the editor may have been replaced meanwhile.
    if (getEditor() !== editor) return;
    const show = needsTidy(text, ai);
    button.hidden = false;
    // Pop in only when it was not already showing, so typing does not replay the animation.
    button.classList.toggle('show', show);
  }

  async function run() {
    if (running) {
      abortController?.abort();
      return;
    }
    const editor = getEditor();
    if (!editor) return;
    running = true;
    abortController = new AbortController();
    if (closeBtn) closeBtn.title = '取消整理';
    go.title = '点击取消整理';
    // Lock the width at the widest label so the ring keeps its shape while the text changes.
    button.classList.add('busy');
    go.textContent = '整理完成 100%'; // the widest label, measured once
    button.style.minWidth = `${button.getBoundingClientRect().width}px`;
    fitRing();
    setProgress(0, 1);
    let shouldRecheck = false;
    try {
      const changed = await tidyDocument(editor, {
        onProgress: setProgress,
        signal: abortController.signal,
        getEditor,
      });
      if (changed) {
        shouldRecheck = true;
        // A full lap and a moment to look at it, before the button goes away.
        button.classList.remove('spinning');
        arc.setAttribute('stroke-dasharray', '100 0.01');
        go.textContent = '整理完成 100%';
        await wait(HOLD_MS);
      }
    } catch (error) {
      if (!abortController?.signal.aborted) toast(`整理失败：${error}`);
    } finally {
      running = false;
      abortController = null;
      go.title = idleTitle;
      if (closeBtn) closeBtn.title = '本篇不再提示';
      button.classList.remove('busy', 'spinning');
      button.style.removeProperty('min-width');
      go.innerHTML = LABEL;
      hide();
      if (shouldRecheck) schedule(300);
    }
  }

  function schedule(delay = 1500) {
    clearTimeout(timer);
    timer = setTimeout(() => check().catch(() => hide()), delay);
  }

  go.addEventListener('click', run);
  closeBtn.addEventListener('click', () => {
    if (running) {
      abortController?.abort();
      return;
    }
    dismissed.add(docKey());
    hide();
  });
  return { schedule, run, hide, cancel: () => abortController?.abort() };
}
