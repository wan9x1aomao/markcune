#!/usr/bin/env node
/**
 * MarkCune 云端双通道转发网关（零外部依赖，部署于华为云 127.0.0.1:3497，Nginx 挂载 /markcune-ai/）：
 * - 真上游 API Key 仅保存在服务端环境变量（/etc/markcune-ai-gateway/gateway.env），绝不进入客户端或开源仓库；
 * - 双通道主备自动路由：
 *   1. 长期稳定底座：华为云配置的 `gemini-3.8-flash-c-pg`；
 *   2. 临时加速通道：本机 `quickapi`（http://127.0.0.1:3496/v1，支持 smart / balanced / fast）；
 *   3. 请求 `auto` / `smart` / `balanced` / `fast` 时，若开启了临时 QuickAPI 且健康则优先走 QuickAPI，
 *      一旦 QuickAPI 报错、超时或下线（或设 QUICKAPI_ENABLED=0），同一次请求自动无感切回 `gemini-3.8-flash-c-pg`；
 *      连续失败达到阈值自动熔断冷却 60 秒，避免每次请求白等超时。
 * - 内置 4 道防刷护栏：客户端公开令牌校验、模型白名单、单设备+IP 日限额、全站日总限额熔断、客户端断连即刻中止上游流。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PUBLIC_MODELS = ['auto', 'balanced', 'fast', 'gemini-3.8-flash-c-pg'];
// Keep `smart` in ALLOWED_MODELS as a backwards-compatible alias for `balanced` (v4.1.6/v4.1.7 clients).
export const ALLOWED_MODELS = ['auto', 'balanced', 'fast', 'gemini-3.8-flash-c-pg', 'smart'];
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash-c-pg';

function utcDayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readRawBody(req, limitBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limitBytes) {
        reject(Object.assign(new Error('请求内容过大，请分段后再试'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

function sendOpenAiError(res, status, message, type = 'invalid_request_error', code = null) {
  return sendJson(res, status, {
    error: {
      message,
      type,
      ...(code ? { code } : {}),
    },
  });
}

function clientIpFromReq(req) {
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  if (realIp) return realIp;
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (xff) return xff.split(',')[0].trim();
  return String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function bearerTokenFromReq(req) {
  const auth = String(req.headers.authorization || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : '';
}

export function extractClientIdentity(req, publicToken = 'mc-public-v1') {
  const ip = clientIpFromReq(req);
  const bearer = bearerTokenFromReq(req);
  const prefix = `${publicToken}:`;
  const devFromBearer = bearer.startsWith(prefix)
    ? bearer.slice(prefix.length).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64)
    : '';
  const devHeader = String(req.headers['x-markcune-device'] || '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  const deviceId = devHeader || devFromBearer || '';
  return { ip, deviceId, key: deviceId ? `dev:${deviceId}|ip:${ip}` : `ip:${ip}` };
}

export class QuotaTracker {
  constructor({ filePath = '', deviceDailyLimit = 120, globalDailyLimit = 3000, nowFn = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.deviceDailyLimit = deviceDailyLimit;
    this.globalDailyLimit = globalDailyLimit;
    this.nowFn = nowFn;
    this.state = { day: utcDayKey(this.nowFn()), globalCount: 0, byClient: {} };
    this._saveTimer = null;
    this._load();
  }

  _load() {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed.day === 'string' && parsed.day === utcDayKey(this.nowFn())) {
        this.state = {
          day: parsed.day,
          globalCount: Number(parsed.globalCount) || 0,
          byClient: parsed.byClient && typeof parsed.byClient === 'object' ? parsed.byClient : {},
        };
      }
    } catch {
      // ignore missing/corrupt quota file
    }
  }

  _rollDayIfNeeded() {
    const today = utcDayKey(this.nowFn());
    if (this.state.day !== today) {
      this.state = { day: today, globalCount: 0, byClient: {} };
    }
  }

  _scheduleSave() {
    if (!this.filePath || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.state));
        fs.renameSync(tmp, this.filePath);
      } catch {
        // ignore persistence errors
      }
    }, 500);
    this._saveTimer.unref?.();
  }

  peek(clientKey) {
    this._rollDayIfNeeded();
    const used = Number(this.state.byClient[clientKey] || 0);
    return {
      day: this.state.day,
      used,
      limit: this.deviceDailyLimit,
      remaining: Math.max(0, this.deviceDailyLimit - used),
      globalUsed: this.state.globalCount,
      globalLimit: this.globalDailyLimit,
      globalRemaining: Math.max(0, this.globalDailyLimit - this.state.globalCount),
    };
  }

  consume(clientKey) {
    this._rollDayIfNeeded();
    if (this.state.globalCount >= this.globalDailyLimit) {
      return { ok: false, reason: 'global_limit', status: this.peek(clientKey) };
    }
    const used = Number(this.state.byClient[clientKey] || 0);
    if (used >= this.deviceDailyLimit) {
      return { ok: false, reason: 'device_limit', status: this.peek(clientKey) };
    }
    this.state.globalCount += 1;
    this.state.byClient[clientKey] = used + 1;
    this._scheduleSave();
    return { ok: true, status: this.peek(clientKey) };
  }

  refund(clientKey) {
    this._rollDayIfNeeded();
    const used = Number(this.state.byClient[clientKey] || 0);
    if (used > 0) {
      this.state.byClient[clientKey] = used - 1;
      this.state.globalCount = Math.max(0, this.state.globalCount - 1);
      this._scheduleSave();
    }
  }
}

export function createMarkcuneAiGateway({
  geminiBaseUrl = process.env.GEMINI_BASE_URL || 'https://api.centos.hk/v1',
  geminiApiKey = process.env.GEMINI_API_KEY || '',
  geminiModel = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  quickapiEnabled = process.env.QUICKAPI_ENABLED !== '0',
  quickapiBaseUrl = process.env.QUICKAPI_BASE_URL || 'http://127.0.0.1:3496/v1',
  quickapiApiKey = process.env.QUICKAPI_API_KEY || '',
  quickapiCooldownMs = parsePositiveInt(process.env.QUICKAPI_COOLDOWN_MS, 60_000),
  quickapiFailThreshold = parsePositiveInt(process.env.QUICKAPI_FAIL_THRESHOLD, 2),
  publicToken = (process.env.MC_PUBLIC_TOKEN || 'mc-public-v1').trim(),
  deviceDailyLimit = parsePositiveInt(process.env.MC_DEVICE_DAILY_LIMIT, 120),
  globalDailyLimit = parsePositiveInt(process.env.MC_GLOBAL_DAILY_LIMIT, 3000),
  maxTokensCap = parsePositiveInt(process.env.MC_MAX_TOKENS_CAP, 4096),
  upstreamTimeoutMs = parsePositiveInt(process.env.MC_UPSTREAM_TIMEOUT_MS, 60_000),
  quotaFilePath = (process.env.MC_DATA_FILE || '').trim(),
  fetchImpl = fetch,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  const cleanGeminiBase = String(geminiBaseUrl || '').trim().replace(/\/+$/, '');
  const cleanQuickBase = String(quickapiBaseUrl || '').trim().replace(/\/+$/, '');
  const allowedSet = new Set(ALLOWED_MODELS);
  const tracker = new QuotaTracker({ filePath: quotaFilePath, deviceDailyLimit, globalDailyLimit, nowFn });

  let quickFailures = 0;
  let quickCooldownUntil = 0;

  const isQuickReady = () =>
    Boolean(quickapiEnabled && cleanQuickBase && quickapiApiKey && nowFn() >= quickCooldownUntil);
  const isGeminiReady = () => Boolean(cleanGeminiBase && geminiApiKey);

  const checkAuth = (req) => {
    if (!publicToken) return true;
    const tok = bearerTokenFromReq(req);
    return tok === publicToken || tok.startsWith(`${publicToken}:`);
  };

  function resolveQuickModel(requested, maxTokens) {
    if (requested === 'fast' || requested === 'balanced') return requested;
    if (requested === 'smart') return 'balanced';
    return maxTokens <= 200 ? 'fast' : 'balanced';
  }

  async function callUpstream({ baseUrl, apiKey, payload, signal, stripReasoningOnRetry = true }) {
    const post = async (bodyObj) => {
      const timeoutSignal = AbortSignal.timeout(upstreamTimeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      return fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          ...(bodyObj.stream ? { accept: 'text/event-stream' } : {}),
        },
        body: JSON.stringify(bodyObj),
        signal: combined,
      });
    };

    let current = { ...payload };
    for (let attempt = 0; attempt < 3; attempt++) {
      const resp = await post(current);
      if (resp.ok) return { ok: true, response: resp };
      const errText = await resp.text().catch(() => '');
      if (resp.status === 400 && stripReasoningOnRetry) {
        if ('reasoning_effort' in current && /reasoning_effort/i.test(errText)) {
          delete current.reasoning_effort;
          continue;
        }
        if ('response_format' in current && /response_format/i.test(errText)) {
          delete current.response_format;
          continue;
        }
      }
      return { ok: false, status: resp.status, errText };
    }
    return { ok: false, status: 400, errText: 'bad request' };
  }

  async function pipeUpstreamResponse(res, upstreamResp, extraHeaders) {
    const contentType = String(upstreamResp.headers.get('content-type') || 'application/json; charset=utf-8');
    const isStream = contentType.toLowerCase().includes('text/event-stream');
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-store',
      ...(isStream ? { 'x-accel-buffering': 'no', connection: 'keep-alive' } : {}),
      ...extraHeaders,
    });
    if (!upstreamResp.body) {
      const text = await upstreamResp.text();
      res.end(text);
      return;
    }
    const reader = upstreamResp.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.writableEnded || res.destroyed) {
          await reader.cancel().catch(() => {});
          break;
        }
        res.write(Buffer.from(value));
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      await reader.cancel().catch(() => {});
      if (!res.headersSent) throw err;
      if (!res.writableEnded) res.end();
    }
  }

  return {
    tracker,
    async handler(req, res) {
      const started = nowFn();
      const method = String(req.method || 'GET').toUpperCase();
      const urlObj = new URL(String(req.url || '/'), 'http://127.0.0.1');
      const pathname = urlObj.pathname.replace(/^\/markcune-ai(?=\/|$)/, '') || '/';

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, x-markcune-device',
        });
        return res.end();
      }

      if (method === 'GET' && (pathname === '/healthz' || pathname === '/')) {
        const snap = tracker.peek('health');
        return sendJson(res, 200, {
          ok: true,
          service: 'markcune-ai-gateway',
          configured: isGeminiReady() || isQuickReady(),
          geminiReady: isGeminiReady(),
          quickapiReady: isQuickReady(),
          quickapiCoolingDown: nowFn() < quickCooldownUntil,
          defaultModel: 'auto',
          fallbackModel: geminiModel,
          models: PUBLIC_MODELS,
          day: snap.day,
          globalUsed: snap.globalUsed,
          globalLimit: snap.globalLimit,
          deviceDailyLimit,
        });
      }

      if (!checkAuth(req)) {
        return sendOpenAiError(res, 401, '无效的客户端访问凭证，请升级最新版 MarkCune 或填入你自己的 API Key', 'authentication_error', 'invalid_client_token');
      }

      if (method === 'GET' && pathname === '/v1/quota') {
        const ident = extractClientIdentity(req, publicToken);
        return sendJson(res, 200, { ok: true, ...tracker.peek(ident.key) });
      }

      if (method === 'GET' && pathname === '/v1/models') {
        const created = Math.floor(nowFn() / 1000);
        return sendJson(res, 200, {
          object: 'list',
          data: PUBLIC_MODELS.map((id) => ({
            id,
            object: 'model',
            created,
            owned_by: 'markcune-ai',
            max_tokens: maxTokensCap,
          })),
        });
      }

      if (method === 'POST' && pathname === '/v1/chat/completions') {
        if (!isGeminiReady() && !isQuickReady()) {
          return sendOpenAiError(res, 503, '云端 AI 通道维护中，你也可以在设置中填入自己的 API Key', 'server_error', 'upstream_unconfigured');
        }

        let body;
        try {
          const raw = await readRawBody(req);
          body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        } catch (err) {
          return sendOpenAiError(res, err?.statusCode || 400, err?.message || '请求体不是有效的 JSON');
        }

        const requestedModel = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : 'auto';
        if (!allowedSet.has(requestedModel)) {
          return sendOpenAiError(
            res,
            403,
            `内置通道仅支持模型：${ALLOWED_MODELS.join('、')}。如需使用其他模型，请在设置中填入你自己的服务地址与 API Key。`,
            'permission_error',
            'model_not_allowed',
          );
        }
        if (!Array.isArray(body?.messages) || body.messages.length === 0) {
          return sendOpenAiError(res, 400, '请求缺少 messages 数组');
        }

        const ident = extractClientIdentity(req, publicToken);
        const quota = tracker.consume(ident.key);
        if (!quota.ok) {
          const msg =
            quota.reason === 'global_limit'
              ? '今日云端公共免费额度已用完，请在「AI 写作助手」设置中填入你自己的 API Key 继续使用'
              : `今日免费额度（${deviceDailyLimit} 次/天）已用完，明天自动恢复，也可在设置中填入你自己的 API Key`;
          return sendOpenAiError(res, 429, msg, 'rate_limit_error', quota.reason);
        }

        const clampedTokens = Math.min(parsePositiveInt(body.max_tokens, 2048), maxTokensCap);
        const basePayload = {
          messages: body.messages,
          max_tokens: clampedTokens,
          temperature: typeof body.temperature === 'number' ? Math.max(0, Math.min(2, body.temperature)) : 0.4,
          stream: Boolean(body.stream),
          ...(typeof body.reasoning_effort === 'string' ? { reasoning_effort: body.reasoning_effort } : {}),
          ...(body.response_format && typeof body.response_format === 'object' ? { response_format: body.response_format } : {}),
        };

        const clientAbort = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) clientAbort.abort();
        });

        const preferGeminiOnly = requestedModel === DEFAULT_GEMINI_MODEL;
        let lastStatus = 502;
        let lastErr = '上游服务暂时不可用';

        // 1) Try temporary QuickAPI first when requested != gemini-3.8-flash-c-pg and QuickAPI is ready
        if (!preferGeminiOnly && isQuickReady()) {
          const quickModel = resolveQuickModel(requestedModel, clampedTokens);
          try {
            const quickRes = await callUpstream({
              baseUrl: cleanQuickBase,
              apiKey: quickapiApiKey,
              payload: { ...basePayload, model: quickModel },
              signal: clientAbort.signal,
            });
            if (quickRes.ok) {
              quickFailures = 0;
              await pipeUpstreamResponse(res, quickRes.response, {
                'x-markcune-upstream': `quickapi:${quickModel}`,
                'x-markcune-quota-remaining': String(quota.status.remaining),
              });
              log(`POST /v1/chat/completions model=${requestedModel}->quickapi:${quickModel} ${nowFn() - started}ms 200`);
              return;
            }
            lastStatus = quickRes.status;
            lastErr = quickRes.errText || `QuickAPI HTTP ${quickRes.status}`;
            quickFailures += 1;
            if (quickFailures >= quickapiFailThreshold) {
              quickCooldownUntil = nowFn() + quickapiCooldownMs;
            }
            log(`WARN quickapi failed (${quickRes.status}), falling back to ${geminiModel}`);
          } catch (err) {
            if (clientAbort.signal.aborted) return;
            lastErr = String(err?.message || err);
            quickFailures += 1;
            if (quickFailures >= quickapiFailThreshold) {
              quickCooldownUntil = nowFn() + quickapiCooldownMs;
            }
            log(`WARN quickapi error (${lastErr}), falling back to ${geminiModel}`);
          }
        }

        // 2) Long-term stable base / automatic fallback: Huawei Cloud Gemini 3.8
        if (isGeminiReady()) {
          const geminiPayload = { ...basePayload, model: geminiModel };
          // Gemini 3.8 Flash endpoint may not use OpenAI reasoning_effort; callUpstream retries on 400 too.
          try {
            const gemRes = await callUpstream({
              baseUrl: cleanGeminiBase,
              apiKey: geminiApiKey,
              payload: geminiPayload,
              signal: clientAbort.signal,
            });
            if (gemRes.ok) {
              const routeTag = preferGeminiOnly ? `gemini:${geminiModel}` : `gemini-fallback:${geminiModel}`;
              await pipeUpstreamResponse(res, gemRes.response, {
                'x-markcune-upstream': routeTag,
                'x-markcune-quota-remaining': String(quota.status.remaining),
              });
              log(`POST /v1/chat/completions model=${requestedModel}->${routeTag} ${nowFn() - started}ms 200`);
              return;
            }
            lastStatus = gemRes.status;
            lastErr = gemRes.errText || `Gemini HTTP ${gemRes.status}`;
          } catch (err) {
            if (clientAbort.signal.aborted) return;
            lastErr = String(err?.message || err);
          }
        }

        // Refund quota when all upstreams failed
        tracker.refund(ident.key);
        log(`FAIL /v1/chat/completions model=${requestedModel} ${nowFn() - started}ms ${lastStatus}`);
        let upstreamMsg = '云端 AI 服务暂时繁忙，请稍后再试';
        try {
          const parsed = JSON.parse(lastErr);
          if (parsed?.error?.message) upstreamMsg = `云端服务返回：${String(parsed.error.message).slice(0, 140)}`;
        } catch {
          // keep generic message
        }
        return sendOpenAiError(res, lastStatus >= 400 && lastStatus < 600 ? lastStatus : 502, upstreamMsg, 'upstream_error');
      }

      return sendOpenAiError(res, 404, `未找到接口：${method} ${pathname}`, 'not_found_error');
    },
  };
}

async function main() {
  const host = process.env.MC_HOST || '127.0.0.1';
  const port = parsePositiveInt(process.env.MC_PORT, 3497);
  const gw = createMarkcuneAiGateway({ log: (line) => console.error(line) });
  const server = http.createServer((req, res) => {
    gw.handler(req, res).catch((err) => {
      console.error('Unhandled gateway error:', err);
      if (!res.headersSent) sendOpenAiError(res, 500, '网关内部错误', 'server_error');
    });
  });
  server.listen(port, host, () => {
    console.error(`markcune-ai-gateway listening on http://${host}:${port}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
