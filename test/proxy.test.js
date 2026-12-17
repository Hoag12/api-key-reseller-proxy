import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/server.js';

describe('API Key Reseller Proxy', () => {
  let upstreamServer;
  let proxyServer;
  let proxyDb;
  let proxyUrl;
  let lastUpstreamAuth = '';

  const ADMIN_SECRET = 'test-admin-secret';
  const BULK_KEY = 'sk-upstream-bulk-secret-999';

  before(async () => {
    upstreamServer = createServer(async (req, res) => {
      lastUpstreamAuth = req.headers['authorization'] || '';
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};

      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'gpt-4o-mini', owned_by: 'openai', supported_endpoint_types: ['openai'], tags: 'Text' },
            { id: 'gpt-4o', owned_by: 'openai', supported_endpoint_types: ['openai'], tags: 'Vision' },
          ],
        }));
        return;
      }

      if (req.url === '/v1/chat/completions' && body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"id":"1","model":"gpt-4o-mini","choices":[{"delta":{"content":"Hello"}}]}\n\n');
        res.write('data: {"id":"1","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1',
          model: body.model || 'gpt-4o-mini',
          choices: [{ message: { role: 'assistant', content: 'Hi!' } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
    });

    await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstreamServer.address().port;

    const app = createApp({
      port: 0,
      host: '127.0.0.1',
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      upstreamApiKey: BULK_KEY,
      adminSecret: ADMIN_SECRET,
      dbPath: ':memory:',
      defaultRpm: 60,
      injectStreamUsage: true,
    });
    proxyServer = app.server;
    proxyDb = app.db;

    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxyServer.address().port;
    proxyUrl = `http://127.0.0.1:${proxyPort}`;
  });

  after(async () => {
    proxyDb.close();
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
  });

  it('rejects missing or invalid customer keys', async () => {
    const res1 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
    });
    assert.equal(res1.status, 401);

    const res2 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-fake-key' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
    });
    assert.equal(res2.status, 401);
  });

  it('creates key, forwards with bulk key, tracks non-streaming & streaming usage, and enforces quota', async () => {
    // 1. Create customer key with maxTokens=30, allowedModels='gpt-4o-mini', rpmLimit=5
    const createRes = await fetch(`${proxyUrl}/admin/api/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ADMIN_SECRET}`,
      },
      body: JSON.stringify({
        name: 'Alice',
        maxTokens: 30,
        rpmLimit: 5,
        allowedModels: 'gpt-4o-mini',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.apiKey.startsWith('sk-cust-'));

    // 2. Rejects disallowed model
    const badModelRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(badModelRes.status, 403);

    // 3. Non-streaming request (20 tokens)
    const chatRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(lastUpstreamAuth, `Bearer ${BULK_KEY}`);

    // 4. Streaming SSE request (15 tokens -> total 35 >= 30 quota)
    const streamRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(streamRes.status, 200);
    const streamText = await streamRes.text();
    assert.ok(streamText.includes('Hello'));

    // 5. Next request should fail with 429 quota exceeded
    const overQuotaRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(overQuotaRes.status, 429);

    // 6. Top up quota and verify it works again
    const topupRes = await fetch(`${proxyUrl}/admin/api/keys/${created.id}/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_SECRET}` },
      body: JSON.stringify({ addTokens: 100 }),
    });
    assert.equal(topupRes.status, 200);
    const topupData = await topupRes.json();
    assert.equal(topupData.key.max_tokens, 130);
    assert.equal(topupData.key.used_tokens, 35);

    const afterTopupRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${created.apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(afterTopupRes.status, 200);
  });

  it('enforces per-key RPM rate limits', async () => {
    const createRes = await fetch(`${proxyUrl}/admin/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_SECRET}` },
      body: JSON.stringify({ name: 'RateLimited', rpmLimit: 2 }),
    });
    const { apiKey } = await createRes.json();

    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
      });
      assert.equal(r.status, 200);
    }

    const r3 = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),
    });
    assert.equal(r3.status, 429);
  });

  it('supports admin login session cookie and logout', async () => {
    const badLogin = await fetch(`${proxyUrl}/admin/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${proxyUrl}/admin/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_SECRET }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0];
    assert.ok(cookiePair.startsWith('reseller_session='));

    const meRes = await fetch(`${proxyUrl}/admin/api/me`, {
      headers: { cookie: cookiePair },
    });
    assert.equal((await meRes.json()).authenticated, true);

    const keysRes = await fetch(`${proxyUrl}/admin/api/keys`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(keysRes.status, 200);
  });

  it('supports client key login and model checker with specs & live test', async () => {
    const createRes = await fetch(`${proxyUrl}/admin/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_SECRET}` },
      body: JSON.stringify({ name: 'PortalClient', allowedModels: 'gpt-4o-mini' }),
    });
    const { apiKey } = await createRes.json();

    const loginRes = await fetch(`${proxyUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'key', apiKey }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const modelsRes = await fetch(`${proxyUrl}/api/models`, { headers: { cookie: cookiePair } });
    assert.equal(modelsRes.status, 200);
    const modelsData = await modelsRes.json();
    assert.equal(modelsData.total, 2);
    const mini = modelsData.models.find((m) => m.id === 'gpt-4o-mini');
    const full = modelsData.models.find((m) => m.id === 'gpt-4o');
    assert.equal(mini.allowed, true);
    assert.equal(full.allowed, false);

    const testRes = await fetch(`${proxyUrl}/api/models/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ model: 'gpt-4o-mini' }),
    });
    assert.equal(testRes.status, 200);
    const testData = await testRes.json();
    assert.equal(testData.ok, true);
    assert.equal(testData.reply, 'Hi!');
  });
});
