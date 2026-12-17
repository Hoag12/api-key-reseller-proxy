import { getSessionFromReq } from './auth.js';
import { getKeysForUser } from './db.js';
import { readJsonBody, sendJson } from './httpUtils.js';

function normalizeModel(m) {
  const { id, owned_by, created, supported_endpoint_types, tags, context_length, max_tokens, pricing, ...rest } = m;
  return {
    id,
    owned_by: owned_by || 'unknown',
    created: created || null,
    endpoints: supported_endpoint_types || ['openai'],
    tags: tags || '',
    context_length: context_length || m.context_window || null,
    max_tokens: max_tokens || m.max_completion_tokens || null,
    pricing: pricing || null,
    extra: Object.keys(rest).length > 0 ? rest : null,
  };
}

export function createModelsHandler({ db, config }) {
  return async function handleModels(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/models') {
      const session = getSessionFromReq(req, config);
      if (!session) return sendJson(res, 401, { error: 'Please log in to view models.' });
      if (!config.upstreamApiKey) return sendJson(res, 500, { error: 'UPSTREAM_API_KEY is not configured.' });

      try {
        const upstreamRes = await fetch(`${config.upstreamBaseUrl}/v1/models`, {
          headers: { authorization: `Bearer ${config.upstreamApiKey}` },
          signal: AbortSignal.timeout(12_000),
        });
        const data = await upstreamRes.json().catch(() => ({}));
        if (!upstreamRes.ok) {
          return sendJson(res, upstreamRes.status, { error: data.error?.message || 'Failed to fetch upstream models.' });
        }

        let allowedSet = null;
        if (session.role !== 'admin') {
          let keys = [];
          if (session.userId) keys = getKeysForUser(db, session.userId, config.adminSecret);
          else if (session.keyId) {
            const k = db.prepare('SELECT allowed_models FROM api_keys WHERE id = ?').get(session.keyId);
            if (k) keys = [k];
          }
          const restricted = keys.find((k) => k.allowed_models);
          if (restricted && restricted.allowed_models) {
            allowedSet = new Set(restricted.allowed_models.split(',').map((s) => s.trim()).filter(Boolean));
          }
        }

        const models = (Array.isArray(data.data) ? data.data : []).map((m) => {
          const norm = normalizeModel(m);
          return {
            ...norm,
            allowed: allowedSet ? allowedSet.has(norm.id) : true,
          };
        });

        return sendJson(res, 200, { models, total: models.length });
      } catch (err) {
        return sendJson(res, 502, { error: `Upstream models error: ${err.message}` });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/models/test') {
      const session = getSessionFromReq(req, config);
      if (!session) return sendJson(res, 401, { error: 'Please log in to test models.' });
      if (!config.upstreamApiKey) return sendJson(res, 500, { error: 'UPSTREAM_API_KEY is not configured.' });

      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const model = String(body.model || '').trim();
      if (!model) return sendJson(res, 400, { error: 'Field "model" is required.' });

      const started = Date.now();
      try {
        const upstreamRes = await fetch(`${config.upstreamBaseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.upstreamApiKey}`,
          },
          body: JSON.stringify({
            model,
            max_tokens: 16,
            messages: [{ role: 'user', content: 'Reply with OK' }],
          }),
          signal: AbortSignal.timeout(20_000),
        });
        const latencyMs = Date.now() - started;
        const data = await upstreamRes.json().catch(() => ({}));
        const reply = data.choices?.[0]?.message?.content || data.error?.message || '';
        return sendJson(res, 200, {
          ok: upstreamRes.ok,
          status: upstreamRes.status,
          model,
          latencyMs,
          reply: String(reply).slice(0, 200),
          usage: data.usage || null,
        });
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          status: 0,
          model,
          latencyMs: Date.now() - started,
          reply: err.message,
        });
      }
    }

    return null;
  };
}
