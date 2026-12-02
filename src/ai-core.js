// Whether AI is configured, and the two calls the editing features make.
//
// The shell owns the key and the prompts: this file never sees either. `status` carries only
// `hasKey`, and every error arrives already worded by the shell, so the UI never invents a cause.
import { api } from './bridge.js';

const none = {
  mode: 'none',
  enabled: true,
  builtin: false,
  direct: false,
  gateway: false,
  baseUrl: '',
  model: '',
  fastModel: '',
  reasoningEffort: '',
  hasKey: false,
  completion: false,
};

let status = { ...none };
let rewriteSeq = 0;
const listeners = new Set();

function syncBodyState() {
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('ai-ready', status.mode !== 'none');
  }
}

function emit() {
  syncBodyState();
  for (const fn of listeners) fn(status);
}

/** Subscribes to configuration changes. Returns the unsubscribe function. */
export function onAiChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const ai = {
  get status() {
    return status;
  },
  /** True once a provider or the gateway answers. */
  available() {
    return status.mode !== 'none';
  },
  /** True when the user turned inline completion on. */
  completionOn() {
    return status.completion && status.mode !== 'none';
  },
  async refresh() {
    status = await api.aiStatus().catch(() => ({ ...none }));
    emit();
    return status;
  },
  async configure(options) {
    status = await api.aiConfigure(options);
    emit();
    return status;
  },
  /** A round trip that proves the configuration works; the message is ready to show. */
  test() {
    return api.aiTest();
  },
  /** Fetches selectable model IDs from the provider's OpenAI-compatible `/models` endpoint. */
  async models(options = {}) {
    const list = await api.aiModels(options);
    return Array.isArray(list) ? list : [];
  },
  /**
   * Continues the text at the cursor. Returns '' when there is nothing worth suggesting,
   * which is a normal answer, not a failure.
   */
  async complete(before, after) {
    if (!status.mode || status.mode === 'none' || !before.trim()) return '';
    const text = await api.aiComplete(before, after);
    return typeof text === 'string' ? text : '';
  },
  async rewrite(text, instruction, { onChunk, signal, light = false } = {}) {
    if (!status.mode || status.mode === 'none') throw new Error('还没有配置 AI 服务');
    const requestId = onChunk || signal ? `rw-${++rewriteSeq}-${Date.now()}` : '';
    let unlisten = null;
    const onAbort = () => {
      if (requestId) api.aiCancel(requestId).catch(() => {});
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw new Error('已取消');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (onChunk && typeof api.on === 'function') {
      try {
        unlisten = await api.on('ai-rewrite-chunk', (payload) => {
          if (!payload || payload.id !== requestId || signal?.aborted) return;
          onChunk(String(payload.delta ?? ''), String(payload.text ?? ''));
        });
      } catch {
        unlisten = null;
      }
    }
    try {
      const result = await api.aiRewrite(text, instruction, requestId || undefined, light);
      return typeof result === 'string' ? result : '';
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (typeof unlisten === 'function') {
        await Promise.resolve()
          .then(() => unlisten())
          .catch(() => {});
      }
    }
  },
};
