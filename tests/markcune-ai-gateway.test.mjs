import assert from 'node:assert/strict';
import http from 'node:http';
import { createMarkcuneAiGateway } from '../gateway/markcune-ai-gateway.mjs';

function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

// 1. Primary QuickAPI succeeds -> routes smart/fast to QuickAPI; explicit gemini-3.8-flash-c-pg goes to Gemini
{
  const calls = [];
  const gw = createMarkcuneAiGateway({
    geminiBaseUrl: 'https://gemini.example/v1',
    geminiApiKey: 'gem-key',
    quickapiBaseUrl: 'http://127.0.0.1:3496/v1',
    quickapiApiKey: 'quick-key',
    publicToken: 'mc-public-v1',
    deviceDailyLimit: 3,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, model: body.model, stream: body.stream });
      if (body.stream) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `ok:${body.model}` } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const srv = await startTestServer((req, res) => gw.handler(req, res));
  try {
    // Unauthorized without client token
    const unauth = await fetch(`${srv.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // Legacy `smart` alias maps cleanly to `balanced` on QuickAPI
    const r1 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'smart', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-markcune-upstream'), 'quickapi:balanced');
    assert.ok((await r1.text()).includes('你好'));

    // Explicit `gemini-3.8-flash-c-pg` -> Gemini directly
    const r2 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.8-flash-c-pg', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-markcune-upstream'), 'gemini:gemini-3.8-flash-c-pg');
    const j2 = await r2.json();
    assert.equal(j2.choices[0].message.content, 'ok:gemini-3.8-flash-c-pg');

    // 3rd request allowed, 4th exceeds deviceDailyLimit=3
    const r3 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-markcune-upstream'), 'quickapi:fast');

    const r4 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r4.status, 429);
  } finally {
    await srv.close();
  }
}

// 2. QuickAPI fails / goes offline -> seamlessly falls back to Gemini 3.8 on the same request + trips cooldown
{
  let quickAttempts = 0;
  const gw = createMarkcuneAiGateway({
    geminiBaseUrl: 'https://gemini.example/v1',
    geminiApiKey: 'gem-key',
    quickapiBaseUrl: 'http://127.0.0.1:3496/v1',
    quickapiApiKey: 'quick-key',
    quickapiFailThreshold: 1,
    publicToken: 'mc-public-v1',
    fetchImpl: async (url, init) => {
      if (url.startsWith('http://127.0.0.1:3496')) {
        quickAttempts += 1;
        return new Response(JSON.stringify({ error: { message: 'quickapi offline' } }), { status: 503 });
      }
      const body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `fallback:${body.model}` } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const srv = await startTestServer((req, res) => gw.handler(req, res));
  try {
    const r1 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev2', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-markcune-upstream'), 'gemini-fallback:gemini-3.8-flash-c-pg');
    assert.equal((await r1.json()).choices[0].message.content, 'fallback:gemini-3.8-flash-c-pg');
    assert.equal(quickAttempts, 1);

    // Next request skips QuickAPI immediately during cooldown!
    const r2 = await fetch(`${srv.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer mc-public-v1:dev2', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(quickAttempts, 1, 'QuickAPI skipped while in cooldown');
  } finally {
    await srv.close();
  }
}

console.log('markcune-ai-gateway: all assertions passed');
