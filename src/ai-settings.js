// The AI settings panel: provider, address, model, key, and the completion switch.
//
// The key is write-only. The shell reports whether one is stored and never sends the value back,
// so the field starts empty and its placeholder says what leaving it empty means.
import { ai } from './ai-core.js';

export const BUILTIN_AI_BASE = 'https://wsmknows.top/markcune-ai/v1';
export const HUAWEI_GEMINI_MODEL = 'gemini-3.8-flash-c-pg';

const BUILTIN_MODELS = ['balanced', 'fast', 'gemini-3.8-flash-c-pg', 'auto'];
const MODEL_LABELS = {
  balanced: 'balanced · 均衡主模型（QuickAPI + Gemini 3.8 兜底）',
  fast: 'fast · 极速轻量（续写与一键整理）',
  'gemini-3.8-flash-c-pg': 'gemini-3.8-flash-c-pg · 华为云 Gemini 3.8 长期底座',
  auto: 'auto · 自动路由',
};

const PROVIDERS = [
  {
    id: 'builtin-dual',
    name: '默认双通道（QuickAPI 优先 + 华为云 Gemini 3.8 兜底）',
    baseUrl: BUILTIN_AI_BASE,
    model: 'balanced',
    fastModel: 'fast',
    models: BUILTIN_MODELS,
    builtin: true,
  },
  {
    id: 'huawei-gemini',
    name: '华为云 Gemini 3.8（gemini-3.8-flash-c-pg · 长期底座）',
    baseUrl: BUILTIN_AI_BASE,
    model: HUAWEI_GEMINI_MODEL,
    fastModel: HUAWEI_GEMINI_MODEL,
    models: BUILTIN_MODELS,
    builtin: true,
  },
  {
    id: 'quickapi',
    name: 'QuickAPI（临时直连 · 断连自动切 Gemini 3.8）',
    baseUrl: 'https://wsmknows.top/quickapi/v1',
    model: 'balanced',
    fastModel: 'fast',
    models: ['balanced', 'fast'],
  },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', fastModel: '', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', fastModel: '', models: ['qwen-plus', 'qwen-turbo', 'qwen-max'] },
  { id: 'kimi', name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', fastModel: '', models: ['moonshot-v1-8k', 'moonshot-v1-32k'] },
  { id: 'glm', name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', fastModel: '', models: ['glm-4-flash', 'glm-4-plus'] },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', fastModel: '', models: ['gpt-4o-mini', 'gpt-4o'] },
  { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b', fastModel: '', models: ['qwen2.5:7b', 'llama3.1:8b'] },
  { id: 'custom', name: '自定义', baseUrl: '', model: '', fastModel: '', models: [] },
];

const CUSTOM_MODEL = '__custom__';
const labelForModel = (id) => MODEL_LABELS[id] ?? id;

function findProvider(baseUrl, model) {
  const cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (cleanBase === BUILTIN_AI_BASE) {
    return model === HUAWEI_GEMINI_MODEL
      ? PROVIDERS.find((p) => p.id === 'huawei-gemini')
      : PROVIDERS.find((p) => p.id === 'builtin-dual');
  }
  return PROVIDERS.find((p) => !p.builtin && p.baseUrl && p.baseUrl === cleanBase);
}

const REASONING_OPTIONS = [
  { value: '', label: '默认（跟随服务端）' },
  { value: 'off', label: '关闭（off，最快）' },
  { value: 'low', label: '轻度（low）' },
  { value: 'medium', label: '适中（medium）' },
  { value: 'high', label: '深度（high）' },
];

const options = PROVIDERS.map((p) => `<option value="${p.id}">${p.name}</option>`).join('');
const reasoningOptions = REASONING_OPTIONS.map((r) => `<option value="${r.value}">${r.label}</option>`).join('');

/** A rewrite the user keeps: a short name and the sentence sent to the model. */
const MAX_CUSTOM = 3;

export function openAiSettings() {
  document.querySelector('.overlay.ai-overlay')?.remove();
  const status = ai.status;
  const known = findProvider(status.baseUrl, status.model);

  const overlay = document.createElement('div');
  overlay.className = 'overlay ai-overlay';
  overlay.innerHTML = `
    <div class="ai-panel" role="dialog" aria-label="AI 写作助手">
      <h2>AI 写作助手</h2>
      <p class="ai-lead">默认已连接华为云双通道（免填 Key，含单设备每日免费限额），也可随时切换为你自己的 API Key。</p>

      <label class="ai-toggle">
        <input type="checkbox" class="ai-enabled">
        <span>启用 AI 写作助手 <em>关闭后隐藏所有 AI 入口</em></span>
      </label>

      <label class="ai-row"><span>服务商</span><select class="ai-provider">${options}</select></label>
      <label class="ai-row"><span>服务地址</span><input class="ai-base" spellcheck="false" placeholder="https://wsmknows.top/markcune-ai/v1"></label>
      <div class="ai-row ai-model-row">
        <span>主模型</span>
        <div class="ai-model-box">
          <div class="ai-model-bar">
            <select class="ai-model-select" aria-label="选择主模型"></select>
            <button class="ai-models-refresh" type="button" title="从服务端拉取最新可选模型列表">刷新</button>
          </div>
          <input class="ai-model" spellcheck="false" placeholder="balanced / gemini-3.8-flash-c-pg" hidden>
        </div>
      </div>
      <div class="ai-row ai-model-row">
        <span>轻量模型</span>
        <div class="ai-model-box">
          <select class="ai-fast-model-select" aria-label="选择轻量模型"></select>
          <input class="ai-fast-model" spellcheck="false" placeholder="留空沿用主模型，如 fast（续写与一键整理）" hidden>
        </div>
      </div>
      <label class="ai-row"><span>思考深度</span><select class="ai-reasoning">${reasoningOptions}</select></label>
      <label class="ai-row"><span>API Key</span><input class="ai-key" type="password" spellcheck="false" autocomplete="off"></label>
      <p class="ai-key-state"><span class="ai-key-note"></span><button class="ai-clear" type="button">清除</button></p>

      <label class="ai-toggle">
        <input type="checkbox" class="ai-completion">
        <span>停顿时给出续写建议 <em>Tab 接受 · Esc 忽略</em></span>
      </label>

      <div class="ai-custom">
        <div class="ai-custom-head">
          <span>自定义指令</span>
          <button class="ai-custom-add" type="button">添加一条</button>
        </div>
        <p class="ai-custom-lead">存几条你常用的改法，会出现在 AI 菜单和斜杠菜单里，最多 3 条。</p>
        <p class="ai-custom-eg">例：名字 <b>公文</b>，要求 <b>改成正式公文语气，去掉口语和感叹号，数字不动</b>。<br>要求要写「怎么改」，不要写「改成什么内容」。</p>
        <div class="ai-custom-rows"></div>
      </div>

      <p class="ai-privacy">开启后，仅你选中的文字、续写上下文或「一键整理」待排版的文本会发送到所选服务地址（内置免密通道仅做推理转发与每日限额计数，不存储文稿；填入自有服务地址则直接发往该服务）。自有 Key 只保存在这台电脑上。</p>

      <div class="ai-footer">
        <button class="ai-test" type="button">测试连接</button>
        <span class="ai-result"></span>
        <button class="ai-cancel" type="button">取消</button>
        <button class="ai-save" type="button">保存</button>
      </div>
    </div>`;

  const $ = (selector) => overlay.querySelector(selector);
  const enabledToggle = $('.ai-enabled');
  const provider = $('.ai-provider');
  const base = $('.ai-base');
  const modelSelect = $('.ai-model-select');
  const fastModelSelect = $('.ai-fast-model-select');
  const refreshModelsBtn = $('.ai-models-refresh');
  const model = $('.ai-model');
  const fastModel = $('.ai-fast-model');
  const reasoning = $('.ai-reasoning');
  const key = $('.ai-key');
  const completion = $('.ai-completion');
  const keyNote = $('.ai-key-note');
  const clearButton = $('.ai-clear');
  const result = $('.ai-result');
  const testButton = $('.ai-test');
  const saveButton = $('.ai-save');

  enabledToggle.checked = status.enabled !== false;
  provider.value = known?.id ?? 'custom';
  base.value = status.baseUrl ?? '';
  // Normalize legacy `smart` saved on built-in gateway to the real `balanced` model.
  const initialModel = status.model === 'smart' && (status.baseUrl ?? '').trim().replace(/\/+$/, '') === BUILTIN_AI_BASE
    ? 'balanced'
    : status.model ?? '';
  model.value = initialModel;
  fastModel.value = status.fastModel ?? '';
  reasoning.value = REASONING_OPTIONS.some((r) => r.value === status.reasoningEffort) ? status.reasoningEffort : '';
  completion.checked = !!status.completion;

  let fetchedModels = [];
  let modelFetchSeq = 0;

  function currentModelCandidates() {
    const chosen = PROVIDERS.find((p) => p.id === provider.value);
    const seed = fetchedModels.length ? fetchedModels : (chosen?.models ?? []);
    const merged = [];
    for (const id of [...seed, ...(chosen?.models ?? [])]) {
      if (id && !merged.includes(id)) merged.push(id);
    }
    return merged;
  }

  function renderModelSelects() {
    const candidates = currentModelCandidates();
    const fill = (selectEl, inputEl, { allowEmpty = false } = {}) => {
      const current = inputEl.value.trim();
      selectEl.replaceChildren();
      if (allowEmpty) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '沿用主模型';
        selectEl.appendChild(emptyOpt);
      }
      for (const id of candidates) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = labelForModel(id);
        selectEl.appendChild(opt);
      }
      const customOpt = document.createElement('option');
      customOpt.value = CUSTOM_MODEL;
      customOpt.textContent = '手动输入其他模型…';
      selectEl.appendChild(customOpt);

      if (!current && allowEmpty) {
        selectEl.value = '';
        inputEl.hidden = true;
      } else if (candidates.includes(current)) {
        selectEl.value = current;
        inputEl.hidden = true;
      } else {
        selectEl.value = CUSTOM_MODEL;
        inputEl.hidden = false;
      }
    };
    fill(modelSelect, model, { allowEmpty: false });
    fill(fastModelSelect, fastModel, { allowEmpty: true });
  }

  async function refreshModels({ quiet = true } = {}) {
    const baseUrl = base.value.trim();
    if (!baseUrl) {
      fetchedModels = [];
      renderModelSelects();
      return;
    }
    const seq = ++modelFetchSeq;
    refreshModelsBtn.disabled = true;
    refreshModelsBtn.textContent = '拉取中…';
    try {
      const list = await ai.models({
        baseUrl,
        ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
      });
      if (seq !== modelFetchSeq || !overlay.isConnected) return;
      if (Array.isArray(list) && list.length) {
        fetchedModels = list;
        renderModelSelects();
        if (!quiet) {
          result.textContent = `已拉取 ${list.length} 个可选模型`;
          result.dataset.state = 'ok';
        }
      } else if (!quiet) {
        result.textContent = '服务端未返回模型列表，可手动输入';
        result.dataset.state = '';
      }
    } catch (error) {
      if (seq !== modelFetchSeq || !overlay.isConnected) return;
      if (!quiet) {
        result.textContent = `拉取模型失败：${error}`;
        result.dataset.state = 'error';
      }
    } finally {
      if (seq === modelFetchSeq) {
        refreshModelsBtn.disabled = false;
        refreshModelsBtn.textContent = '刷新';
      }
    }
  }

  modelSelect.addEventListener('change', () => {
    if (modelSelect.value === CUSTOM_MODEL) {
      model.hidden = false;
      model.focus();
    } else {
      model.value = modelSelect.value;
      model.hidden = true;
    }
  });
  fastModelSelect.addEventListener('change', () => {
    if (fastModelSelect.value === CUSTOM_MODEL) {
      fastModel.hidden = false;
      fastModel.focus();
    } else {
      fastModel.value = fastModelSelect.value;
      fastModel.hidden = true;
    }
  });
  refreshModelsBtn.addEventListener('click', () => refreshModels({ quiet: false }));
  renderModelSelects();
  void refreshModels({ quiet: true });
  /**
   * Rows for the user's own rewrites. They are read back from the inputs on every change, so a row
   * that is added or removed never reformats the ones next to it.
   */
  const customRows = $('.ai-custom-rows');
  const customAdd = $('.ai-custom-add');
  const readCustom = () =>
    [...customRows.querySelectorAll('.ai-custom-row')].map((row) => ({
      label: row.querySelector('.ai-custom-label').value.trim(),
      instruction: row.querySelector('.ai-custom-rule').value.trim(),
    }));
  const renderCustom = (list) => {
    customRows.replaceChildren();
    for (const [index, item] of list.entries()) {
      const row = document.createElement('div');
      row.className = 'ai-custom-row';
      const label = document.createElement('input');
      label.className = 'ai-custom-label';
      label.maxLength = 12;
      label.value = item.label ?? '';
      label.placeholder = ['公文', '更直接', '术语统一'][index] ?? '名称';
      label.spellcheck = false;
      const rule = document.createElement('input');
      rule.className = 'ai-custom-rule';
      rule.maxLength = 200;
      rule.value = item.instruction ?? '';
      rule.placeholder = '怎么改，例如：改成正式公文语气，去掉口语，数字不动';
      rule.spellcheck = false;
      const drop = document.createElement('button');
      drop.type = 'button';
      drop.className = 'ai-custom-drop';
      drop.textContent = '删除';
      drop.addEventListener('click', () => renderCustom(readCustom().filter((_, at) => at !== index)));
      row.append(label, rule, drop);
      customRows.appendChild(row);
    }
    customAdd.hidden = customRows.children.length >= MAX_CUSTOM;
  };
  renderCustom(Array.isArray(status.custom) ? status.custom : []);
  customAdd.addEventListener('click', () => {
    if (customRows.children.length >= MAX_CUSTOM) return;
    renderCustom([...readCustom(), { label: '', instruction: '' }]);
    customRows.querySelector('.ai-custom-row:last-child .ai-custom-label')?.focus();
  });
  const isBuiltinSelected = () =>
    base.value.trim().replace(/\/+$/, '') === BUILTIN_AI_BASE;

  /** Reflects what is stored, so the field itself never has to hold the key. */
  const describe = (hasKey) => {
    if (hasKey) {
      keyNote.textContent = '已经保存了一个 Key。留空则沿用，输入新的会覆盖。';
    } else if (isBuiltinSelected()) {
      keyNote.textContent = '当前使用华为云内置免密通道（含单设备日限额），无需填 Key；也可填入自有 Key 覆盖。';
    } else {
      keyNote.textContent = '还没有设置 Key。';
    }
    clearButton.hidden = !hasKey;
  };
  describe(status.hasKey);
  if (status.hasKey) key.placeholder = '已保存，留空不修改';
  else if (isBuiltinSelected()) key.placeholder = '免填即用（可选填入自有 Key）';
  document.body.appendChild(overlay);
  requestAnimationFrame(() => (status.hasKey || isBuiltinSelected() ? base : key).focus());

  // A typed value replaces the key, an empty field keeps it — so removing it needs its own action.
  let clearing = false;
  const stopClearing = () => {
    clearing = false;
    keyNote.textContent = '已经保存了一个 Key。留空则沿用，输入新的会覆盖。';
    clearButton.hidden = false;
  };
  clearButton.addEventListener('click', () => {
    clearing = true;
    key.value = '';
    clearButton.hidden = true;
    keyNote.textContent = '保存后就不再使用 AI：Key 会被删掉，续写和改写入口随之消失。输入新的 Key 可撤销。';
    result.textContent = '';
    result.dataset.state = '';
  });
  key.addEventListener('input', () => {
    if (clearing) stopClearing();
  });

  provider.addEventListener('change', () => {
    const chosen = PROVIDERS.find((p) => p.id === provider.value);
    if (!chosen) return;
    fetchedModels = [];
    if (chosen.id === 'custom') {
      renderModelSelects();
      base.focus();
      return;
    }
    base.value = chosen.baseUrl;
    model.value = chosen.model;
    fastModel.value = chosen.fastModel ?? '';
    renderModelSelects();
    if (!status.hasKey && !clearing) {
      key.placeholder = chosen.builtin ? '免填即用（可选填入自有 Key）' : '';
      describe(false);
    }
    void refreshModels({ quiet: true });
  });

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });
  $('.ai-cancel').addEventListener('click', close);

  /** Saves what is in the form. Returns the new status. */
  async function store() {
    const entered = clearing ? '' : key.value.trim();
    const next = await ai.configure({
      enabled: enabledToggle.checked,
      baseUrl: base.value.trim(),
      model: model.value.trim(),
      fastModel: fastModel.value.trim(),
      reasoningEffort: reasoning.value,
      // An empty field means "keep the stored key": only a typed value replaces it, and only the
      // clear action sends the empty string that removes it.
      ...(clearing || entered ? { apiKey: entered } : {}),
      completion: completion.checked,
      // Always sent, so deleting a row is saved like editing one.
      custom: readCustom(),
    });
    clearing = false;
    key.value = '';
    key.placeholder = next.hasKey ? '已保存，留空不修改' : isBuiltinSelected() ? '免填即用（可选填入自有 Key）' : '';
    describe(next.hasKey);
    return next;
  }

  saveButton.addEventListener('click', async () => {
    saveButton.disabled = true;
    try {
      await store();
      result.textContent = '已保存';
      result.dataset.state = 'ok';
      setTimeout(close, 600);
    } catch (error) {
      result.textContent = String(error?.message ?? error);
      result.dataset.state = 'error';
    } finally {
      saveButton.disabled = false;
    }
  });

  testButton.addEventListener('click', async () => {
    testButton.disabled = true;
    result.textContent = '正在测试…';
    result.dataset.state = '';
    try {
      await store();
      const message = await ai.test();
      // Testing saves first, because the shell can only test what is stored.
      result.textContent = `已保存 · ${message}`;
      result.dataset.state = 'ok';
    } catch (error) {
      result.textContent = String(error?.message ?? error);
      result.dataset.state = 'error';
    } finally {
      testButton.disabled = false;
    }
  });
}
