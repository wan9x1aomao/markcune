//! AI helpers, behind one small contract.
//!
//! Two ways to reach a model, tried in this order:
//! 1. `ai.apiKey` in settings -> the provider at `ai.baseUrl`, OpenAI-compatible, called directly.
//!    The key is written here and never read back: the page only learns whether one is set.
//! 2. `MDPAD_TIDY_URL`        -> the team gateway, which owns the model, the key and the prompts.
//!
//! No key and no prompt ever reaches the page. The page sends text and gets text or labels back;
//! the prompt skeletons live in this file, so they cannot be swapped out by the renderer.
//!
//! Tidy follows the same order (`ai_available` / `ai_label`): a key the user configured classifies
//! the lines directly, and the gateway is the team-wide alternative. Without either, tidy is rules only.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, WebviewWindow};

use crate::state::app_state;
use crate::store::Store;

const DEFAULT_BASE: &str = "https://wsmknows.top/markcune-ai/v1";
const DEFAULT_MODEL: &str = "balanced";
const DEFAULT_FAST_MODEL: &str = "fast";
const BUILTIN_GEMINI_MODEL: &str = "gemini-3.8-flash-c-pg";
const BUILTIN_PUBLIC_TOKEN: &str = "mc-public-v1";
const QUICKAPI_DIRECT_BASE: &str = "https://wsmknows.top/quickapi/v1";

/// Kept small on purpose: a completion that reads more than this is guessing.
const MAX_BEFORE: usize = 2_000;
const MAX_AFTER: usize = 600;
const MAX_REWRITE: usize = 8_000;
const MAX_COMPLETION_CHARS: usize = 200;
const MAX_INSTRUCTION: usize = 400;

const TIMEOUT_COMPLETE: u64 = 8;
const TIMEOUT_REWRITE: u64 = 45;

const KEY_ENABLED: &str = "ai.enabled";
const KEY_DEVICE_ID: &str = "ai.deviceId";
const KEY_BASE: &str = "ai.baseUrl";
const KEY_MODEL: &str = "ai.model";
const KEY_FAST_MODEL: &str = "ai.fastModel";
const KEY_REASONING_EFFORT: &str = "ai.reasoningEffort";
// 也在 `store::SECRET_SETTINGS` 里：window_init 回给页面之前会把它滤掉，别只改这一处。
const KEY_SECRET: &str = "ai.apiKey";
const KEY_COMPLETION: &str = "ai.completion";
const KEY_CUSTOM: &str = "ai.custom";

const VALID_REASONING_EFFORTS: [&str; 4] = ["off", "low", "medium", "high"];

/// The user's own rewrites. A handful is plenty: more of them turns a menu into a list.
const MAX_CUSTOM: usize = 3;
const MAX_CUSTOM_LABEL: usize = 12;
const MAX_CUSTOM_INSTRUCTION: usize = 200;

// ---------------------------------------------------------------- settings

fn setting(app: &AppHandle, key: &str) -> Option<String> {
    let state = app_state(app);
    let store = state.store.lock().unwrap();
    store
        .settings
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn put(store: &mut Store, key: &str, value: Option<String>) {
    let Some(value) = value else { return };
    let value = value.trim().to_string();
    if value.is_empty() {
        store.settings.remove(key);
    } else {
        store.settings.insert(key.to_string(), json!(value));
    }
}

/// One rewrite the user wrote themselves: a short name and the sentence sent to the model.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct CustomSkill {
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub instruction: String,
}

/// Keeps what is worth keeping: no empty instructions, at most `MAX_CUSTOM` of them, and lengths
/// that fit in the menu. A pasted paragraph is trimmed rather than rejected, so the user's typing
/// is never silently thrown away without a trace.
fn sanitize_custom(list: &[CustomSkill]) -> Vec<CustomSkill> {
    list.iter()
        .map(|skill| CustomSkill {
            label: clip(skill.label.trim(), MAX_CUSTOM_LABEL),
            instruction: clip(skill.instruction.trim(), MAX_CUSTOM_INSTRUCTION),
        })
        .filter(|skill| !skill.instruction.is_empty())
        .take(MAX_CUSTOM)
        .collect()
}

fn custom_skills(app: &AppHandle) -> Vec<CustomSkill> {
    let raw = {
        let state = app_state(app);
        let store = state.store.lock().unwrap();
        store.settings.get(KEY_CUSTOM).cloned().unwrap_or(Value::Null)
    };
    serde_json::from_value::<Vec<CustomSkill>>(raw).map(|list| sanitize_custom(&list)).unwrap_or_default()
}

fn sanitize_reasoning_effort(raw: &str) -> Option<String> {
    let clean = raw.trim().to_ascii_lowercase();
    VALID_REASONING_EFFORTS.contains(&clean.as_str()).then_some(clean)
}

/// A provider target: either user-configured BYOK or the built-in Huawei Cloud dual gateway.
#[derive(Clone)]
struct Target {
    base: String,
    model: String,
    fast_model: Option<String>,
    reasoning_effort: Option<String>,
    key: String,
    fallback: Option<Box<Target>>,
}

impl Target {
    /// Lightweight tasks (inline completion, tidy line classification, short summary/title) prefer `fast_model`.
    fn light_model(&self) -> &str {
        self.fast_model.as_deref().unwrap_or(&self.model)
    }

    /// Lightweight tasks never burn low/medium/high thinking budget; only explicit `"off"` is forwarded.
    fn light_reasoning_effort(&self) -> Option<&str> {
        match self.reasoning_effort.as_deref() {
            Some("off") => Some("off"),
            _ => None,
        }
    }
}

fn is_builtin_base(base: &str) -> bool {
    base.trim().trim_end_matches('/').eq_ignore_ascii_case(DEFAULT_BASE)
}

fn is_quickapi_direct_base(base: &str) -> bool {
    base.trim().trim_end_matches('/').eq_ignore_ascii_case(QUICKAPI_DIRECT_BASE)
}

fn ai_enabled(app: &AppHandle) -> bool {
    let state = app_state(app);
    let store = state.store.lock().unwrap();
    store.settings.get(KEY_ENABLED).and_then(Value::as_bool).unwrap_or(true)
}

/// Stable anonymous device identifier used only for built-in gateway daily quota accounting.
fn device_id(app: &AppHandle) -> String {
    if let Some(existing) = setting(app, KEY_DEVICE_ID) {
        return existing;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let generated = format!("mc-{:x}-{:x}", nanos, std::process::id());
    let state = app_state(app);
    let mut store = state.store.lock().unwrap();
    store.settings.insert(KEY_DEVICE_ID.to_string(), json!(generated));
    store.save();
    generated
}

fn builtin_gemini_fallback(app: &AppHandle) -> Target {
    Target {
        base: DEFAULT_BASE.into(),
        model: BUILTIN_GEMINI_MODEL.into(),
        fast_model: Some(BUILTIN_GEMINI_MODEL.into()),
        reasoning_effort: None,
        key: format!("{BUILTIN_PUBLIC_TOKEN}:{}", device_id(app)),
        fallback: None,
    }
}

/// https anywhere, or http only to localhost / a literal loopback or private IP.
/// Link-local (cloud metadata) and public http stay refused. Names other than localhost are not
/// resolved here: a renderer that can call `ai_configure` must not be able to aim the key at an
/// arbitrary host over cleartext, and a DNS name can change after we check it.
pub fn acceptable_endpoint(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw.trim()) else { return false };
    let Some(host) = url.host_str() else { return false };
    match url.scheme() {
        "https" => true,
        "http" => local_http_host(host),
        _ => false,
    }
}

fn local_http_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let host = host.trim_matches(|c| c == '[' || c == ']');
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback(),
        Err(_) => false,
    }
}

fn direct(app: &AppHandle) -> Option<Target> {
    if !ai_enabled(app) {
        return None;
    }
    let base = setting(app, KEY_BASE).unwrap_or_else(|| DEFAULT_BASE.into());
    let model = setting(app, KEY_MODEL).unwrap_or_else(|| DEFAULT_MODEL.into());
    let reasoning_effort = setting(app, KEY_REASONING_EFFORT).and_then(|v| sanitize_reasoning_effort(&v));
    if let Some(key) = setting(app, KEY_SECRET) {
        let fast_model = setting(app, KEY_FAST_MODEL);
        // Temporary QuickAPI direct connections automatically fall back to Huawei Cloud Gemini 3.8 if QuickAPI goes down.
        let fallback = is_quickapi_direct_base(&base).then(|| Box::new(builtin_gemini_fallback(app)));
        return Some(Target {
            base,
            model,
            fast_model,
            reasoning_effort,
            key,
            fallback,
        });
    }
    if is_builtin_base(&base) {
        let default_fast = if model == BUILTIN_GEMINI_MODEL {
            BUILTIN_GEMINI_MODEL.to_string()
        } else {
            DEFAULT_FAST_MODEL.to_string()
        };
        let fast_model = Some(setting(app, KEY_FAST_MODEL).unwrap_or(default_fast));
        return Some(Target {
            base: DEFAULT_BASE.into(),
            model,
            fast_model,
            reasoning_effort,
            key: format!("{BUILTIN_PUBLIC_TOKEN}:{}", device_id(app)),
            fallback: None,
        });
    }
    None
}

fn gateway() -> Option<String> {
    let url = std::env::var("MDPAD_TIDY_URL").ok().or_else(|| option_env!("MDPAD_TIDY_URL").map(str::to_string))?;
    let url = url.trim().to_string();
    (url.starts_with("https://") || url.starts_with("http://localhost") || url.starts_with("http://127.0.0.1")).then_some(url)
}

/// What the page should show. Never contains the key itself.
#[tauri::command]
pub fn ai_status(app: AppHandle) -> Value {
    let enabled = ai_enabled(&app);
    let base = setting(&app, KEY_BASE).unwrap_or_else(|| DEFAULT_BASE.into());
    let model = setting(&app, KEY_MODEL).unwrap_or_else(|| DEFAULT_MODEL.into());
    let builtin = is_builtin_base(&base);
    let has_key = setting(&app, KEY_SECRET).is_some();
    let has_gateway = gateway().is_some();
    let completion = {
        let state = app_state(&app);
        let store = state.store.lock().unwrap();
        store.settings.get(KEY_COMPLETION).and_then(Value::as_bool).unwrap_or(false)
    };
    let default_fast = if builtin {
        if model == BUILTIN_GEMINI_MODEL { BUILTIN_GEMINI_MODEL } else { DEFAULT_FAST_MODEL }
    } else {
        ""
    };
    let mode = if !enabled {
        "none"
    } else if has_key {
        "direct"
    } else if builtin {
        "builtin"
    } else if has_gateway {
        "gateway"
    } else {
        "none"
    };
    json!({
        "mode": mode,
        "enabled": enabled,
        "builtin": builtin && !has_key,
        "direct": has_key,
        "gateway": has_gateway,
        "baseUrl": base,
        "model": model,
        "fastModel": setting(&app, KEY_FAST_MODEL).unwrap_or_else(|| default_fast.into()),
        "reasoningEffort": setting(&app, KEY_REASONING_EFFORT)
            .and_then(|v| sanitize_reasoning_effort(&v))
            .unwrap_or_default(),
        "hasKey": has_key,
        "completion": completion,
        // Custom rewrites are the user's own text, so the page may see them; the built-in prompts
        // and the key stay here.
        "custom": custom_skills(&app),
    })
}

/// Saves the configuration. `apiKey`: `None` leaves it alone, `Some("")` removes it.
#[tauri::command]
pub fn ai_configure(
    app: AppHandle,
    enabled: Option<bool>,
    base_url: Option<String>,
    model: Option<String>,
    fast_model: Option<String>,
    reasoning_effort: Option<String>,
    api_key: Option<String>,
    completion: Option<bool>,
    custom: Option<Vec<CustomSkill>>,
) -> Value {
    {
        let state = app_state(&app);
        let mut store = state.store.lock().unwrap();
        if let Some(enabled) = enabled {
            store.settings.insert(KEY_ENABLED.to_string(), json!(enabled));
        }
        if base_url.as_ref().is_none_or(|base| base.trim().is_empty() || acceptable_endpoint(base)) {
            put(&mut store, KEY_BASE, base_url);
        }
        put(&mut store, KEY_MODEL, model);
        put(&mut store, KEY_FAST_MODEL, fast_model);
        if let Some(effort) = reasoning_effort {
            if let Some(clean) = sanitize_reasoning_effort(&effort) {
                store.settings.insert(KEY_REASONING_EFFORT.to_string(), json!(clean));
            } else {
                store.settings.remove(KEY_REASONING_EFFORT);
            }
        }
        put(&mut store, KEY_SECRET, api_key);
        if let Some(completion) = completion {
            store.settings.insert(KEY_COMPLETION.to_string(), json!(completion));
        }
        if let Some(list) = custom {
            let list = sanitize_custom(&list);
            if list.is_empty() {
                store.settings.remove(KEY_CUSTOM);
            } else {
                store.settings.insert(KEY_CUSTOM.to_string(), json!(list));
            }
        }
        store.save();
    }
    ai_status(app)
}

// ---------------------------------------------------------------- model calls

/// Active streaming requests keyed by `request_id`, so the renderer can abort an in-flight SSE stream
/// and close the upstream HTTP connection immediately instead of burning remaining tokens.
fn active_streams() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static STREAMS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct StreamGuard {
    id: Option<String>,
    cancelled: Arc<AtomicBool>,
}

impl StreamGuard {
    fn register(request_id: Option<&str>) -> Self {
        let cancelled = Arc::new(AtomicBool::new(false));
        let id = request_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        if let Some(ref key) = id {
            if let Ok(mut map) = active_streams().lock() {
                map.insert(key.clone(), Arc::clone(&cancelled));
            }
        }
        Self { id, cancelled }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        if let Some(ref key) = self.id {
            if let Ok(mut map) = active_streams().lock() {
                map.remove(key);
            }
        }
    }
}

/// Signals an active `ai_rewrite` stream to stop reading and drop its upstream connection.
#[tauri::command]
pub fn ai_cancel(request_id: String) {
    if let Ok(map) = active_streams().lock() {
        if let Some(flag) = map.get(request_id.trim()) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

/// Shared by the voice module: one connection pool for every outbound call.
pub(crate) fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn clip_tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    text.chars().skip(count - max).collect()
}

/// A readable reason for an HTTP status, so "nothing happened" never means "network error".
fn status_message(status: u16) -> String {
    match status {
        400 => "AI 服务不接受这个请求（HTTP 400），检查模型名是否正确".into(),
        401 | 403 => "Key 无效，或者没有调用这个模型的权限".into(),
        402 => "账户余额不足".into(),
        404 => "地址不对：服务端没有 /chat/completions（HTTP 404）".into(),
        413 => "发送的内容太长".into(),
        429 => "请求太频繁，稍后再试".into(),
        500..=599 => format!("AI 服务暂时不可用（HTTP {status}）"),
        _ => format!("AI 服务返回了 HTTP {status}"),
    }
}

fn transport_message(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "AI 服务没有在预期时间内返回".to_string()
    } else if error.is_connect() {
        "连不上 AI 服务，检查网络或地址".to_string()
    } else if error.is_decode() {
        "AI 服务返回的内容不是合法的 JSON".to_string()
    } else {
        format!("请求 AI 服务失败：{error}")
    }
}

/// Reads `choices[0].message.content` from an OpenAI-compatible answer.
fn read_content(body: &Value) -> Result<String, String> {
    let content = body
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .ok_or_else(|| "AI 服务的返回里没有内容".to_string())?;
    Ok(content.to_string())
}

/// Server-side reason, when the provider sends one. Falls back to the status text.
fn read_error(body: &Value, status: u16) -> String {
    let detail = body.pointer("/error/message").and_then(Value::as_str).filter(|s| !s.is_empty());
    match detail {
        Some(detail) if detail.chars().count() <= 160 => format!("{}：{detail}", status_message(status)),
        _ => status_message(status),
    }
}

fn build_chat_body(
    model: &str,
    system: &str,
    user: &str,
    max_tokens: u32,
    temperature: f32,
    stream: bool,
    reasoning_effort: Option<&str>,
    json_mode: bool,
) -> Value {
    let mut body = json!({
        "model": model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
        "max_tokens": max_tokens,
        "temperature": temperature,
        "stream": stream,
    });
    if let Some(effort) = reasoning_effort {
        body["reasoning_effort"] = json!(effort);
    }
    if json_mode {
        body["response_format"] = json!({ "type": "json_object" });
    }
    body
}

async fn chat(
    target: &Target,
    model: &str,
    system: &str,
    user: &str,
    max_tokens: u32,
    timeout: u64,
    reasoning_effort: Option<&str>,
) -> Result<String, String> {
    if !acceptable_endpoint(&target.base) {
        return Err("服务地址只支持 https，或本机/局域网 IP 的 http（例如 http://127.0.0.1:11434/v1）".into());
    }
    let url = format!("{}/chat/completions", target.base.trim_end_matches('/'));
    let mut effort = reasoning_effort;
    loop {
        let payload = build_chat_body(model, system, user, max_tokens, 0.4, false, effort, false);
        let response = client()
            .post(&url)
            .timeout(Duration::from_secs(timeout))
            .bearer_auth(&target.key)
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_message(&e))?;
        let status = response.status().as_u16();
        let text = response.text().await.map_err(|_| match status {
            200 => "AI 服务返回的内容无法读取".to_string(),
            _ => status_message(status),
        })?;
        if status == 400 && effort.is_some() && text.contains("reasoning_effort") {
            effort = None;
            continue;
        }
        let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(read_error(&body, status));
        }
        if body.is_null() {
            return Err("AI 服务返回的内容不是合法的 JSON".to_string());
        }
        return read_content(&body);
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SseEvent {
    Delta(String),
    Done,
    Error(String),
    Ignore,
}

/// Parses one line from an OpenAI-compatible Server-Sent Events stream.
fn parse_sse_line(line: &str) -> SseEvent {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return SseEvent::Ignore;
    }
    let Some(data) = trimmed.strip_prefix("data:") else {
        return SseEvent::Ignore;
    };
    let data = data.trim();
    if data.is_empty() {
        return SseEvent::Ignore;
    }
    if data == "[DONE]" {
        return SseEvent::Done;
    }
    let Ok(body) = serde_json::from_str::<Value>(data) else {
        return SseEvent::Ignore;
    };
    if body.get("error").is_some() {
        return SseEvent::Error(read_error(&body, 502));
    }
    let content = body
        .pointer("/choices/0/delta/content")
        .and_then(Value::as_str)
        .or_else(|| body.pointer("/choices/0/message/content").and_then(Value::as_str))
        .unwrap_or("");
    if content.is_empty() {
        SseEvent::Ignore
    } else {
        SseEvent::Delta(content.to_string())
    }
}

/// Extracts complete `\n`-terminated lines from a byte buffer without splitting multi-byte UTF-8
/// characters across network chunks (`\n` is 0x0A, never part of a multi-byte UTF-8 sequence).
fn consume_sse_lines(buf: &mut Vec<u8>, flush: bool) -> Vec<String> {
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, &byte) in buf.iter().enumerate() {
        if byte == b'\n' {
            let mut end = i;
            if end > start && buf[end - 1] == b'\r' {
                end -= 1;
            }
            lines.push(String::from_utf8_lossy(&buf[start..end]).into_owned());
            start = i + 1;
        }
    }
    if start > 0 {
        buf.drain(..start);
    }
    if flush && !buf.is_empty() {
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
        lines.push(String::from_utf8_lossy(buf).into_owned());
        buf.clear();
    }
    lines
}

/// Streaming chat completion (`"stream": true`), invoking `on_delta(delta, accumulated)` as tokens arrive.
/// Falls back cleanly when an upstream replies with standard `application/json` or rejects `reasoning_effort`.
async fn chat_stream<F>(
    target: &Target,
    model: &str,
    system: &str,
    user: &str,
    max_tokens: u32,
    timeout: u64,
    reasoning_effort: Option<&str>,
    cancelled: Option<&AtomicBool>,
    mut on_delta: F,
) -> Result<String, String>
where
    F: FnMut(&str, &str),
{
    let is_cancelled = || cancelled.is_some_and(|flag| flag.load(Ordering::Relaxed));
    if !acceptable_endpoint(&target.base) {
        return Err("服务地址只支持 https，或本机/局域网 IP 的 http（例如 http://127.0.0.1:11434/v1）".into());
    }
    if is_cancelled() {
        return Err("已取消".into());
    }
    let url = format!("{}/chat/completions", target.base.trim_end_matches('/'));
    let mut effort = reasoning_effort;
    let mut response = loop {
        let payload = build_chat_body(model, system, user, max_tokens, 0.4, true, effort, false);
        let resp = client()
            .post(&url)
            .timeout(Duration::from_secs(timeout))
            .bearer_auth(&target.key)
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .json(&payload)
            .send()
            .await
            .map_err(|e| transport_message(&e))?;
        if is_cancelled() {
            return Err("已取消".into());
        }
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = resp.text().await.unwrap_or_default();
            if status == 400 && effort.is_some() && text.contains("reasoning_effort") {
                effort = None;
                continue;
            }
            let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            return Err(read_error(&body, status));
        }
        break resp;
    };

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("application/json") {
        let text = response.text().await.map_err(|_| "AI 服务返回的内容无法读取".to_string())?;
        if is_cancelled() {
            return Err("已取消".into());
        }
        let body: Value = serde_json::from_str(&text).map_err(|_| "AI 服务返回的内容不是合法的 JSON".to_string())?;
        let content = read_content(&body)?;
        if !content.is_empty() {
            on_delta(&content, &content);
        }
        return Ok(content);
    }

    let mut buf: Vec<u8> = Vec::new();
    let mut accumulated = String::new();
    let mut done = false;
    while let Some(chunk) = response.chunk().await.map_err(|e| transport_message(&e))? {
        if is_cancelled() {
            // Dropping `response` on return immediately closes the upstream HTTP stream.
            return Err("已取消".into());
        }
        buf.extend_from_slice(&chunk);
        for line in consume_sse_lines(&mut buf, false) {
            match parse_sse_line(&line) {
                SseEvent::Delta(delta) => {
                    accumulated.push_str(&delta);
                    on_delta(&delta, &accumulated);
                    if is_cancelled() {
                        return Err("已取消".into());
                    }
                }
                SseEvent::Done => {
                    done = true;
                    break;
                }
                SseEvent::Error(message) => return Err(message),
                SseEvent::Ignore => {}
            }
        }
        if done {
            break;
        }
    }
    if !done {
        for line in consume_sse_lines(&mut buf, true) {
            match parse_sse_line(&line) {
                SseEvent::Delta(delta) => {
                    accumulated.push_str(&delta);
                    on_delta(&delta, &accumulated);
                }
                SseEvent::Done => break,
                SseEvent::Error(message) => return Err(message),
                SseEvent::Ignore => {}
            }
        }
    }
    Ok(accumulated)
}

/// The gateway answers on its own endpoints; it owns the prompt, so only the payload is sent.
async fn gate(endpoint: &str, payload: Value, timeout: u64) -> Result<String, String> {
    let base = gateway().ok_or("还没有配置 AI 服务")?;
    let url = format!("{}/{endpoint}", base.trim_end_matches('/'));
    let response = client()
        .post(&url)
        .timeout(Duration::from_secs(timeout))
        .json(&payload)
        .send()
        .await
        .map_err(|e| transport_message(&e))?;
    let status = response.status().as_u16();
    let body: Value = response.json().await.map_err(|_| match status {
        200 => "服务返回的内容无法识别".to_string(),
        _ => status_message(status),
    })?;
    if !(200..300).contains(&status) {
        return Err(read_error(&body, status));
    }
    body.get("text").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "服务没有返回 text".to_string())
}

// ---------------------------------------------------------------- output clean-up

/// Removes a wrapper the model put around the whole answer: a code fence or one pair of quotes.
fn unwrap_outer(text: &str) -> String {
    let mut s = text.trim();
    if let Some(rest) = s.strip_prefix("```") {
        let inner = match rest.find('\n') {
            // The first line is a language label when it is short and has no space.
            Some(at) if rest[..at].trim().len() <= 16 && !rest[..at].contains(' ') => &rest[at + 1..],
            _ => rest,
        };
        s = inner.trim_end();
        if let Some(at) = s.rfind("```") {
            s = &s[..at];
        }
        s = s.trim();
    }
    for (open, close) in [('"', '"'), ('“', '”'), ('「', '」'), ('『', '』')] {
        if s.starts_with(open) && s.ends_with(close) && s.chars().count() > 2 {
            let inner: String = s.chars().skip(1).collect();
            let count = inner.chars().count();
            return inner.chars().take(count - 1).collect::<String>().trim().to_string();
        }
    }
    s.trim().to_string()
}

/// A completion must be one line: anything after the first line is the model explaining itself.
fn first_line(text: &str) -> String {
    unwrap_outer(text).lines().next().unwrap_or("").trim().to_string()
}

/// Drops a tail the model copied from the text after the cursor.
fn strip_echo(text: &str, after: &str) -> String {
    let body: Vec<char> = text.chars().collect();
    let next: Vec<char> = after.trim_start().chars().collect();
    let max = body.len().min(next.len());
    for size in (6..=max).rev() {
        if body[body.len() - size..] == next[..size] {
            return body[..body.len() - size].iter().collect::<String>().trim_end().to_string();
        }
    }
    text.to_string()
}

// ---------------------------------------------------------------- commands

const COMPLETE_PROMPT: &str = "你在一个 Markdown 编辑器里帮用户续写正文。<before> 是光标前的文字，<after> 是光标后的文字。\n\
只输出紧接着光标应该出现的文字：不解释、不加引号、不重复 <before> 里已有的内容、不写 Markdown 语法标记。\n\
中文之间不加空格，英文单词之间保留一个空格。最多一句话。\n\
如果句子已经完整、或者你没有把握，就输出空字符串。";

const REWRITE_PROMPT: &str = "你在一个 Markdown 编辑器里改写一段正文。只输出改写后的正文：不要解释、不要开场白、不要包进代码块或引号。\n\
保留原有的 Markdown 标记（标题、列表、粗体、链接、行内代码、公式）。\n\
不要新增原文没有的事实、数字、人名或链接。除非要求翻译，否则保持原文的语言。";

/// Continues the text at the cursor. An empty string means "nothing worth suggesting".
#[tauri::command]
pub async fn ai_complete(app: AppHandle, before: String, after: String) -> Result<String, String> {
    if before.trim().is_empty() {
        return Ok(String::new());
    }
    let before = clip(&before, MAX_BEFORE);
    let after = clip_tail(&after, MAX_AFTER);
    let user = format!("<before>{before}</before>\n<cursor/>\n<after>{after}</after>");

    let raw = if let Some(target) = direct(&app) {
        match chat(
            &target,
            target.light_model(),
            COMPLETE_PROMPT,
            &user,
            120,
            TIMEOUT_COMPLETE,
            target.light_reasoning_effort(),
        )
        .await
        {
            Ok(ans) => ans,
            Err(_) if target.fallback.is_some() => {
                let fb = target.fallback.as_deref().unwrap();
                chat(fb, fb.light_model(), COMPLETE_PROMPT, &user, 120, TIMEOUT_COMPLETE, None).await?
            }
            Err(err) => return Err(err),
        }
    } else if gateway().is_some() {
        gate("complete", json!({ "before": before, "after": after }), TIMEOUT_COMPLETE).await?
    } else {
        return Err("还没有配置 AI 服务".into());
    };

    let text = first_line(&raw);
    let text = strip_echo(&text, &after);
    Ok(clip(&text, MAX_COMPLETION_CHARS))
}

/// Rewrites or generates one block. `light = Some(true)` routes short generation (summary / title)
/// through `light_model()` (`fast` / `gemini-3.8-flash-c-pg`).
#[tauri::command]
pub async fn ai_rewrite(
    app: AppHandle,
    window: WebviewWindow,
    text: String,
    instruction: String,
    request_id: Option<String>,
    light: Option<bool>,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("先选中要改的文字".into());
    }
    if text.chars().count() > MAX_REWRITE {
        return Err(format!("这一段太长了，先分成 {MAX_REWRITE} 字以内的段落"));
    }
    let instruction = clip(instruction.trim(), MAX_INSTRUCTION);
    if instruction.is_empty() {
        return Err("没有说明要怎么改".into());
    }

    let use_light = light.unwrap_or(false);
    let guard = StreamGuard::register(request_id.as_deref());
    let raw = if let Some(target) = direct(&app) {
        let user = format!("<要求>{instruction}</要求>\n<正文>\n{text}\n</正文>");
        let chosen_model = if use_light { target.light_model() } else { &target.model };
        let chosen_effort = if use_light {
            target.light_reasoning_effort()
        } else {
            target.reasoning_effort.as_deref()
        };
        let mut emitted_any = false;
        let primary = chat_stream(
            &target,
            chosen_model,
            REWRITE_PROMPT,
            &user,
            4_000,
            TIMEOUT_REWRITE,
            chosen_effort,
            Some(&guard.cancelled),
            |delta, full| {
                if guard.is_cancelled() {
                    return;
                }
                emitted_any = true;
                if let Some(id) = request_id.as_deref() {
                    let _ = window.emit(
                        "ai-rewrite-chunk",
                        json!({ "id": id, "delta": delta, "text": full }),
                    );
                }
            },
        )
        .await;
        match primary {
            Ok(ans) => ans,
            Err(_err) if !guard.is_cancelled() && !emitted_any && target.fallback.is_some() => {
                let fb = target.fallback.as_deref().unwrap();
                chat_stream(
                    fb,
                    &fb.model,
                    REWRITE_PROMPT,
                    &user,
                    4_000,
                    TIMEOUT_REWRITE,
                    None,
                    Some(&guard.cancelled),
                    |delta, full| {
                        if guard.is_cancelled() {
                            return;
                        }
                        if let Some(id) = request_id.as_deref() {
                            let _ = window.emit(
                                "ai-rewrite-chunk",
                                json!({ "id": id, "delta": delta, "text": full }),
                            );
                        }
                    },
                )
                .await?
            }
            Err(err) => return Err(err),
        }
    } else if gateway().is_some() {
        gate("rewrite", json!({ "text": text, "instruction": instruction }), TIMEOUT_REWRITE).await?
    } else {
        return Err("还没有配置 AI 服务".into());
    };

    let cleaned = unwrap_outer(&raw);
    if cleaned.is_empty() {
        return Err("AI 没有给出改写结果".into());
    }
    Ok(cleaned)
}

/// A cheap round trip, used by the settings panel to prove the configuration works.
#[tauri::command]
pub async fn ai_test(app: AppHandle) -> Result<String, String> {
    if let Some(target) = direct(&app) {
        let answer = chat(
            &target,
            &target.model,
            "只回复一个词：ok",
            "现在测试连接",
            8,
            TIMEOUT_COMPLETE,
            target.light_reasoning_effort(),
        )
        .await?;
        if let Some(fast) = target.fast_model.as_deref().filter(|f| *f != target.model) {
            chat(
                &target,
                fast,
                "只回复一个词：ok",
                "现在测试连接",
                8,
                TIMEOUT_COMPLETE,
                target.light_reasoning_effort(),
            )
            .await
            .map_err(|err| format!("主模型 {} 可用，但轻量模型 {fast} 不可用：{err}", target.model))?;
            return Ok(format!("{} · 轻量 {fast} 均可用（回复：{}）", target.model, first_line(&answer)));
        }
        return Ok(format!("{} 可用（回复：{}）", target.model, first_line(&answer)));
    }
    if gateway().is_some() {
        gate("complete", json!({ "before": "测试", "after": "" }), TIMEOUT_COMPLETE).await?;
        return Ok("网关可用".into());
    }
    Err("还没有配置 AI 服务".into())
}

/// Fetches selectable model IDs from the provider's OpenAI-compatible `GET /models` endpoint.
#[tauri::command]
pub async fn ai_models(
    app: AppHandle,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    let base = base_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| setting(&app, KEY_BASE))
        .unwrap_or_else(|| DEFAULT_BASE.into());
    if !acceptable_endpoint(&base) {
        return Err("服务地址只支持 https，或本机/局域网 IP 的 http".into());
    }
    let key = api_key
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| setting(&app, KEY_SECRET))
        .or_else(|| is_builtin_base(&base).then(|| format!("{BUILTIN_PUBLIC_TOKEN}:{}", device_id(&app))));
    let url = format!("{}/models", base.trim_end_matches('/'));
    let mut req = client().get(&url).timeout(Duration::from_secs(8));
    if let Some(ref k) = key {
        req = req.bearer_auth(k);
    }
    let response = req.send().await.map_err(|e| transport_message(&e))?;
    let status = response.status().as_u16();
    let text = response.text().await.map_err(|_| "无法读取模型列表".to_string())?;
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        return Err(read_error(&body, status));
    }
    let items = body
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| body.as_array())
        .ok_or_else(|| "服务端未返回标准模型列表".to_string())?;
    let mut models = Vec::new();
    for item in items {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| item.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(id) = id {
            if !models.iter().any(|existing| existing == id) {
                models.push(id.to_string());
            }
        }
    }
    Ok(models)
}

// ---------------------------------------------------------------- tidy (direct or gateway)

const ALLOWED: [&str; 10] = ["h1", "h2", "h3", "ul", "ol", "quote", "p", "cont", "blank", "keep"];
const MAX_LINES: usize = 400;
const MAX_CHARS: usize = 30_000;
/// Thinking models spend completion tokens before emitting JSON; 4096 matches gateway maxTokensCap.
const MAX_LABEL_TOKENS: u32 = 4_096;
const TIMEOUT_LABEL: u64 = 60;

/// The line classifier, worded the same way as the gateway's, so both paths ask a model for the same
/// thing. The model answers with labels only: the Markdown is rebuilt from the original lines, so it
/// cannot change, drop or invent a word.
const LABEL_PROMPT: &str = "你是文档排版助手。下面是一段没有排版的纯文本，每行前面是行号和制表符。\n\
请给每一行打一个标签，只输出 JSON，形如 {\"labels\":[\"h1\",\"p\"]}，数组长度必须等于行数。\n\
标签只能是：h1、h2、h3、ul、ol、quote、p、cont、blank、keep。\n\
空行必须标 blank，非空行不能标 blank。\n\
h1 是文档标题（全文只有一个），h2 是章节标题，h3 是小节标题，ul / ol 是列表项，quote 是引用，\
p 是正文段落，cont 是上一行被换行打断的后半句，keep 是本来就是 Markdown 的行。\n\
不要修改、翻译、总结文字，你只打标签。";

    #[tauri::command]
    pub fn ai_available(app: AppHandle) -> bool {
        direct(&app).is_some() || (ai_enabled(&app) && gateway().is_some())
    }

/// Accepts `{"labels": [...]}` or a bare array, with labels in any case.
fn parse_labels(body: &Value) -> Result<Vec<String>, String> {
    let list = body.get("labels").unwrap_or(body).as_array().ok_or("网关返回的内容里没有 labels")?;
    list.iter().map(|v| v.as_str().map(|s| s.trim().to_lowercase()).ok_or_else(|| "labels 里有不是文字的项".to_string())).collect()
}

/// Pulls a label array out of whatever a model wrote: a JSON object, a bare array, or either one
/// wrapped in prose or a code fence.
fn parse_labels_text(text: &str) -> Option<Vec<String>> {
    let raw = unwrap_outer(text);
    let mut attempts = vec![raw.clone()];
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(from), Some(to)) = (raw.find(open), raw.rfind(close)) {
            if to > from {
                attempts.push(raw[from..=to].to_string());
            }
        }
    }
    for attempt in attempts {
        let Ok(value) = serde_json::from_str::<Value>(&attempt) else { continue };
        let Some(items) = value.get("labels").unwrap_or(&value).as_array() else { continue };
        let labels: Vec<String> = items.iter().map(|v| v.as_str().unwrap_or("").trim().to_lowercase()).collect();
        if !labels.is_empty() && labels.iter().all(|label| !label.is_empty()) {
            return Some(labels);
        }
    }
    None
}

/// Makes a model's labels usable, or gives up. A blank line becomes `blank` whatever was said, and a
/// `blank` on a line that has text becomes `p`: both are facts about the line, so fixing them cannot
/// change a word. Anything else (wrong length, unknown label) is refused and the chunk keeps rules.
fn fit_labels(labels: Vec<String>, lines: &[String]) -> Option<Vec<String>> {
    if labels.len() != lines.len() {
        return None;
    }
    let mut out = Vec::with_capacity(labels.len());
    for (label, line) in labels.into_iter().zip(lines) {
        let empty = line.trim().is_empty();
        let label = match (empty, label.as_str()) {
            (true, _) => "blank".to_string(),
            (false, "blank") => "p".to_string(),
            _ => label,
        };
        if !ALLOWED.contains(&label.as_str()) {
            return None;
        }
        out.push(label);
    }
    Some(out)
}

async fn await_cancellable<T, F>(guard: &StreamGuard, fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    if guard.is_cancelled() {
        return Err("已取消".into());
    }
    let result = fut.await;
    if guard.is_cancelled() {
        return Err("已取消".into());
    }
    result
}

/// A JSON-mode answer. Some OpenAI-compatible providers reject `response_format` or `reasoning_effort`,
/// so the plain shape is tried again instead of losing the whole chunk to it.
async fn chat_json(
    target: &Target,
    system: &str,
    user: &str,
    max_tokens: u32,
    timeout: u64,
    guard: &StreamGuard,
) -> Result<String, String> {
    if !acceptable_endpoint(&target.base) {
        return Err("服务地址只支持 https，或本机/局域网 IP 的 http（例如 http://127.0.0.1:11434/v1）".into());
    }
    let url = format!("{}/chat/completions", target.base.trim_end_matches('/'));
    let model = target.light_model();
    let mut json_mode = true;
    let mut effort = target.light_reasoning_effort();
    loop {
        if guard.is_cancelled() {
            return Err("已取消".into());
        }
        let body = build_chat_body(model, system, user, max_tokens, 0.0, false, effort, json_mode);
        let response = await_cancellable(guard, async {
            client()
                .post(&url)
                .timeout(Duration::from_secs(timeout))
                .bearer_auth(&target.key)
                .json(&body)
                .send()
                .await
                .map_err(|e| transport_message(&e))
        })
        .await?;
        let status = response.status().as_u16();
        let text = await_cancellable(guard, async {
            response.text().await.map_err(|_| "AI 服务返回的内容无法读取".to_string())
        })
        .await?;
        let lower = text.to_ascii_lowercase();
        if status == 400 && json_mode && lower.contains("response_format") {
            json_mode = false;
            continue;
        }
        if status == 400 && effort.is_some() && lower.contains("reasoning_effort") {
            effort = None;
            continue;
        }
        if !(200..300).contains(&status) {
            let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            return Err(read_error(&body, status));
        }
        let body: Value = serde_json::from_str(&text).map_err(|_| "AI 服务返回的内容不是合法的 JSON".to_string())?;
        return read_content(&body);
    }
}

/// How small a piece may get before a bad answer is treated as the whole chunk's failure.
const MIN_SPLIT_LINES: usize = 24;

/// Why a piece could not be labelled. The difference matters: a bad answer may do better on a
/// smaller piece, while a network or quota error will not.
enum LabelFail {
    Content(String),
    Fatal(String),
}

/// Labels one piece: two asks, the second saying exactly how many items are needed.
async fn label_piece(target: &Target, lines: &[String], guard: &StreamGuard) -> Result<Vec<String>, LabelFail> {
    let numbered: Vec<String> = lines.iter().enumerate().map(|(i, line)| format!("{}\t{line}", i + 1)).collect();
    let numbered = numbered.join("\n");
    let mut last = "模型给的不是标签数组".to_string();
    for strict in [false, true] {
        if guard.is_cancelled() {
            return Err(LabelFail::Fatal("已取消".into()));
        }
        let lead = if strict {
            format!(
                "上一次的输出不能用。数组必须正好 {} 项，第 i 项对应第 i 行；不许合并、省略或补行。共 {} 行：",
                lines.len(),
                lines.len()
            )
        } else {
            format!("共 {} 行：", lines.len())
        };
        let asked = chat_json(target, LABEL_PROMPT, &format!("{lead}\n\n{numbered}"), MAX_LABEL_TOKENS, TIMEOUT_LABEL, guard).await;
        let content = match asked {
            Ok(content) => content,
            Err(message) => return Err(LabelFail::Fatal(message)),
        };
        match parse_labels_text(&content) {
            Some(labels) => match fit_labels(labels, lines) {
                Some(fitted) => return Ok(fitted),
                None => last = format!("标签对不上原文（需要 {} 个）", lines.len()),
            },
            None => last = "模型给的不是标签数组".to_string(),
        }
    }
    Err(LabelFail::Content(last))
}

/// Labels one chunk with the user's own model. A piece that comes back unusable is split and asked
/// again, so one stubborn paragraph cannot send a whole long document back to the rules.
async fn label_direct(target: &Target, lines: &[String], guard: &StreamGuard) -> Result<Vec<String>, String> {
    let mut labels = vec![String::new(); lines.len()];
    let mut pending = vec![(0usize, lines.len())];
    while let Some((from, to)) = pending.pop() {
        if guard.is_cancelled() {
            return Err("已取消".into());
        }
        match label_piece(target, &lines[from..to], guard).await {
            Ok(piece) => labels[from..to].clone_from_slice(&piece),
            Err(LabelFail::Fatal(message)) => return Err(message),
            Err(LabelFail::Content(message)) => {
                if to - from <= MIN_SPLIT_LINES {
                    return Err(message);
                }
                let middle = from + (to - from) / 2;
                // The second half goes on the stack first, so pieces are asked for in reading order.
                pending.push((middle, to));
                pending.push((from, middle));
            }
        }
    }
    Ok(labels)
}

/// Compacts an ultra-long line to head + tail before sending to the classifier model so a single
/// huge paragraph can never blow up context or hit MAX_CHARS.
fn clip_label_line(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= 202 {
        return line.to_string();
    }
    let head: String = chars[..160].iter().collect();
    let tail: String = chars[chars.len() - 40..].iter().collect();
    format!("{head}…{tail}")
}

/// Labels the lines of one chunk. The page validates the result again before using it.
#[tauri::command]
pub async fn ai_label(app: AppHandle, lines: Vec<String>, request_id: Option<String>) -> Result<Vec<String>, String> {
    if lines.is_empty() || lines.len() > MAX_LINES {
        return Err("这一段太长，无法交给整理服务".into());
    }
    let lines: Vec<String> = lines.iter().map(|l| clip_label_line(l)).collect();
    if lines.iter().map(|l| l.chars().count()).sum::<usize>() > MAX_CHARS {
        return Err("这一段太长，无法交给整理服务".into());
    }
    let guard = StreamGuard::register(request_id.as_deref());
    if let Some(target) = direct(&app) {
        return match label_direct(&target, &lines, &guard).await {
            Ok(labels) => Ok(labels),
            Err(_) if !guard.is_cancelled() && target.fallback.is_some() => {
                label_direct(target.fallback.as_deref().unwrap(), &lines, &guard).await
            }
            Err(err) => Err(err),
        };
    }
    let url = gateway().ok_or("还没有配置 AI 服务")?;
    let response = await_cancellable(&guard, async {
        client()
            .post(&url)
            .timeout(Duration::from_secs(60))
            .json(&json!({ "lines": lines }))
            .send()
            .await
            .map_err(|e| transport_message(&e))
    })
    .await?;
    let status = response.status().as_u16();
    let body: Value = await_cancellable(&guard, async {
        response.json().await.map_err(|_| status_message(status))
    })
    .await?;
    if !(200..300).contains(&status) {
        return Err(read_error(&body, status));
    }
    let labels = parse_labels(&body)?;
    if labels.len() != lines.len() || labels.iter().any(|l| !ALLOWED.contains(&l.as_str())) {
        return Err("整理服务给的标签数量或种类不对".into());
    }
    Ok(labels)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page must never learn the key; `window_init` filters settings through that list.
    /// If this fails, the key is on its way back to the renderer.
    #[test]
    fn the_key_is_on_the_never_sent_list() {
        assert!(crate::store::SECRET_SETTINGS.contains(&KEY_SECRET));
    }

    #[test]
    fn endpoints_are_https_or_a_literal_local_http_address() {
        assert!(acceptable_endpoint("https://api.deepseek.com/v1"));
        assert!(acceptable_endpoint("http://127.0.0.1:11434/v1"));
        assert!(acceptable_endpoint("http://localhost:11434/v1"));
        assert!(acceptable_endpoint("http://192.168.1.8:11434/v1"));
        assert!(!acceptable_endpoint("http://169.254.169.254/"));
        assert!(!acceptable_endpoint("http://example.com/v1"));
        assert!(!acceptable_endpoint("file:///etc/passwd"));
        assert!(!acceptable_endpoint("http://nas.local/v1"));
    }

    #[test]
    fn labels_come_from_an_object_or_a_bare_array() {
        assert_eq!(parse_labels(&json!({ "labels": ["H1", " p "] })).unwrap(), vec!["h1", "p"]);
        assert_eq!(parse_labels(&json!(["blank"])).unwrap(), vec!["blank"]);
        assert!(parse_labels(&json!({ "labels": "x" })).is_err());
        assert!(parse_labels(&json!({ "labels": [1] })).is_err());
    }

    #[test]
    fn labels_are_found_in_an_object_an_array_or_prose() {
        assert_eq!(parse_labels_text("{\"labels\":[\"H1\",\" p \"]}").unwrap(), vec!["h1", "p"]);
        assert_eq!(parse_labels_text("```json\n[\"blank\"]\n```").unwrap(), vec!["blank"]);
        assert_eq!(parse_labels_text("好的，结果如下：{\"labels\":[\"h2\"]}").unwrap(), vec!["h2"]);
        assert!(parse_labels_text("没有 JSON").is_none());
        assert!(parse_labels_text("{\"labels\":[]}").is_none(), "an empty list is not an answer");
    }

    #[test]
    fn a_blank_label_follows_the_line_it_describes() {
        let lines = vec!["标题".to_string(), String::new(), "正文".to_string()];
        // `p` on a blank line and `blank` on text are both corrected: neither can change a word.
        assert_eq!(fit_labels(vec!["h1".into(), "p".into(), "blank".into()], &lines).unwrap(), vec!["h1", "blank", "p"]);
        assert!(fit_labels(vec!["h1".into(), "blank".into()], &lines).is_none(), "too few labels");
        assert!(fit_labels(vec!["h1".into(), "blank".into(), "bullet".into()], &lines).is_none(), "unknown label");
    }

    #[test]
    fn long_lines_are_clipped_to_head_and_tail_for_labelling() {
        let short = "短标题";
        assert_eq!(clip_label_line(short), short);
        let huge = format!("开头标记{}", "中".repeat(5000)) + "结尾句号。";
        let clipped = clip_label_line(&huge);
        assert!(clipped.starts_with("开头标记"));
        assert!(clipped.ends_with("结尾句号。"));
        assert_eq!(clipped.chars().count(), 201);
    }

    /// 真去问一次模型，验证直连这条路（JSON 模式、标签解析、长度对齐）。默认不跑，手动：
    /// `MDPAD_AI_KEY=sk-… cargo test a_real_model_labels -- --ignored --nocapture`
    #[test]
    #[ignore = "需要真实的 AI Key 和外网，只在手工验证时跑"]
    fn a_real_model_labels_every_line() {
        let Ok(key) = std::env::var("MDPAD_AI_KEY") else { return };
        let target = Target {
            base: std::env::var("MDPAD_AI_BASE").unwrap_or_else(|_| DEFAULT_BASE.into()),
            model: std::env::var("MDPAD_AI_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.into()),
            fast_model: None,
            reasoning_effort: None,
            key,
            fallback: None,
        };
        let lines: Vec<String> = [
            "关于开展安全自查的通知",
            "",
            "一、自查范围",
            "本次自查覆盖全部对外服务的系统。",
            "1、账号与权限",
            "核查是否存在共用账号。",
        ]
        .iter()
        .map(|line| line.to_string())
        .collect();
        let labels = tauri::async_runtime::block_on(label_direct(&target, &lines, &StreamGuard::register(None))).unwrap();
        println!("{labels:?}");
        assert_eq!(labels.len(), lines.len());
        assert_eq!(labels[1], "blank", "an empty line is always blank");
        assert!(labels.iter().any(|label| label == "h1" || label == "h2"), "the title is a heading: {labels:?}");
    }

    #[test]
    fn status_messages_name_the_real_cause() {
        assert!(status_message(401).contains("Key"));
        assert!(status_message(429).contains("频繁"));
        assert!(status_message(404).contains("地址"));
        assert!(status_message(503).contains("503"));
    }

    #[test]
    fn clippers_count_characters_not_bytes() {
        assert_eq!(clip("中文三个字", 2), "中文");
        assert_eq!(clip_tail("中文三个字", 2), "个字");
        assert_eq!(clip("abc", 9), "abc");
    }

    #[test]
    fn a_fence_or_a_quote_around_the_whole_answer_is_removed() {
        assert_eq!(unwrap_outer("```markdown\n# 标题\n```"), "# 标题");
        assert_eq!(unwrap_outer("```\n一行\n```"), "一行");
        assert_eq!(unwrap_outer("“一段话”"), "一段话");
        assert_eq!(unwrap_outer("原样保留"), "原样保留");
    }

    #[test]
    fn a_completion_keeps_only_its_first_line() {
        assert_eq!(first_line("第一句\n\n以上是我续写的"), "第一句");
        assert_eq!(first_line("  "), "");
    }

    #[test]
    fn a_tail_copied_from_the_next_text_is_dropped() {
        assert_eq!(strip_echo("这段说明接下来会详细讨论配置项", "会详细讨论配置项的细节"), "这段说明接下来");
        assert_eq!(strip_echo("短尾好", "好，继续"), "短尾好");
        assert_eq!(strip_echo("无关内容", "完全不同的后文"), "无关内容");
    }

    #[test]
    fn custom_skills_are_trimmed_capped_and_dropped_when_empty() {
        let list = vec![
            CustomSkill { label: "  公文  ".into(), instruction: "  按公文格式改写  ".into() },
            CustomSkill { label: "空的".into(), instruction: "   ".into() },
            CustomSkill { label: "二".into(), instruction: "第二条".into() },
            CustomSkill { label: "三".into(), instruction: "第三条".into() },
            CustomSkill { label: "四".into(), instruction: "第四条".into() },
        ];
        let clean = sanitize_custom(&list);
        assert_eq!(clean.len(), MAX_CUSTOM);
        assert_eq!(clean[0].label, "公文");
        assert_eq!(clean[0].instruction, "按公文格式改写");
        assert_eq!(clean[1].label, "二");
    }

    #[test]
    fn custom_skill_text_is_clipped_by_characters() {
        let long = "改".repeat(300);
        let clean = sanitize_custom(&[CustomSkill { label: "长".repeat(20), instruction: long }]);
        assert_eq!(clean[0].instruction.chars().count(), MAX_CUSTOM_INSTRUCTION);
        assert_eq!(clean[0].label.chars().count(), MAX_CUSTOM_LABEL);
    }

    #[test]
    fn reasoning_effort_only_accepts_known_levels() {
        assert_eq!(sanitize_reasoning_effort("off").as_deref(), Some("off"));
        assert_eq!(sanitize_reasoning_effort(" LOW ").as_deref(), Some("low"));
        assert_eq!(sanitize_reasoning_effort("medium").as_deref(), Some("medium"));
        assert_eq!(sanitize_reasoning_effort("high").as_deref(), Some("high"));
        assert_eq!(sanitize_reasoning_effort(""), None);
        assert_eq!(sanitize_reasoning_effort("default"), None);
        assert_eq!(sanitize_reasoning_effort("max"), None);
    }

    #[test]
    fn light_tasks_use_fast_model_and_never_enable_high_reasoning() {
        let target = Target {
            base: "https://wsmknows.top/quickapi/v1".into(),
            model: "smart".into(),
            fast_model: Some("fast".into()),
            reasoning_effort: Some("high".into()),
            key: "k".into(),
            fallback: None,
        };
        assert_eq!(target.light_model(), "fast");
        assert_eq!(target.light_reasoning_effort(), None);

        let fallback = Target {
            base: "https://wsmknows.top/markcune-ai/v1".into(),
            model: "gemini-3.8-flash-c-pg".into(),
            fast_model: None,
            reasoning_effort: Some("off".into()),
            key: "k".into(),
            fallback: None,
        };
        assert_eq!(fallback.light_model(), "gemini-3.8-flash-c-pg");
        assert_eq!(fallback.light_reasoning_effort(), Some("off"));
        assert!(is_builtin_base("https://wsmknows.top/markcune-ai/v1/"));
        assert!(is_quickapi_direct_base("https://wsmknows.top/quickapi/v1"));
    }

    #[test]
    fn sse_lines_parse_deltas_done_and_errors() {
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"content":"你好"}}]}"#),
            SseEvent::Delta("你好".into())
        );
        assert_eq!(parse_sse_line("data: [DONE]"), SseEvent::Done);
        assert_eq!(parse_sse_line(": keep-alive"), SseEvent::Ignore);
        assert_eq!(parse_sse_line("event: message"), SseEvent::Ignore);
        assert_eq!(parse_sse_line(r#"data: {"choices":[{"delta":{}}]}"#), SseEvent::Ignore);
        match parse_sse_line(r#"data: {"error":{"message":"rate limit"}}"#) {
            SseEvent::Error(msg) => assert!(msg.contains("rate limit")),
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[test]
    fn sse_line_buffer_handles_split_utf8_chunks() {
        let full = "data: {\"choices\":[{\"delta\":{\"content\":\"中文测试\"}}]}\r\ndata: [DONE]\n";
        let bytes = full.as_bytes();
        // Split right inside a 3-byte Chinese UTF-8 character.
        let cut = full.find("文").unwrap() + 1;
        let mut buf = Vec::new();
        buf.extend_from_slice(&bytes[..cut]);
        assert!(consume_sse_lines(&mut buf, false).is_empty());
        buf.extend_from_slice(&bytes[cut..]);
        let lines = consume_sse_lines(&mut buf, false);
        assert_eq!(lines.len(), 2);
        assert_eq!(parse_sse_line(&lines[0]), SseEvent::Delta("中文测试".into()));
        assert_eq!(parse_sse_line(&lines[1]), SseEvent::Done);
    }

    #[test]
    fn chat_body_includes_stream_and_reasoning_effort_only_when_set() {
        let with_effort = build_chat_body("smart", "sys", "usr", 100, 0.4, true, Some("low"), false);
        assert_eq!(with_effort["model"], "smart");
        assert_eq!(with_effort["stream"], true);
        assert_eq!(with_effort["reasoning_effort"], "low");
        assert!(with_effort.get("response_format").is_none());

        let without_effort = build_chat_body("fast", "sys", "usr", 100, 0.0, false, None, true);
        assert_eq!(without_effort["model"], "fast");
        assert_eq!(without_effort["stream"], false);
        assert!(without_effort.get("reasoning_effort").is_none());
        assert_eq!(without_effort["response_format"]["type"], "json_object");
    }

    #[test]
    fn stream_guard_flips_on_cancel_and_cleans_up_on_drop() {
        {
            let guard = StreamGuard::register(Some("req-42"));
            assert!(!guard.is_cancelled());
            ai_cancel("req-42".into());
            assert!(guard.is_cancelled());
        }
        assert!(!active_streams().lock().unwrap().contains_key("req-42"));
    }
}
