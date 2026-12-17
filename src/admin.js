import { getSessionFromReq, safeEqualStr, SESSION_COOKIE, signSession } from './auth.js';
import { addQuota, createKey, deleteKey, listKeys, listRecentLogs, updateKey } from './db.js';
import { readJsonBody, sendJson } from './httpUtils.js';

export function createAdminHandler({ db, config }) {
  return async function handleAdmin(req, res, url) {
    if (!config.adminSecret) {
      return sendJson(res, 500, { error: 'ADMIN_SECRET is not configured on the server.' });
    }

    // Legacy /admin/api/login & /admin/api/me compatibility
    if (req.method === 'POST' && url.pathname === '/admin/api/login') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const password = String(body.password || body.secret || '').trim();
      if (!password || !safeEqualStr(password, config.adminSecret)) {
        return sendJson(res, 401, { error: 'Invalid admin password.' });
      }
      const maxAgeSec = 7 * 24 * 60 * 60;
      const session = { role: 'admin', username: 'Admin', authMethod: 'password', exp: Date.now() + maxAgeSec * 1000 };
      const cookieVal = encodeURIComponent(signSession(session, config.adminSecret));
      return sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': `${SESSION_COOKIE}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` }
      );
    }

    if (req.method === 'GET' && url.pathname === '/admin/api/me') {
      const session = getSessionFromReq(req, config);
      return sendJson(res, 200, { authenticated: session?.role === 'admin' });
    }

    const session = getSessionFromReq(req, config);
    if (!session || session.role !== 'admin') {
      return sendJson(res, 401, { error: 'Unauthorized: admin access required.' });
    }

    if (req.method === 'GET' && url.pathname === '/admin/api/test-upstream') {
      if (!config.upstreamApiKey) {
        return sendJson(res, 400, { ok: false, error: 'UPSTREAM_API_KEY is not configured.' });
      }
      try {
        const upstreamRes = await fetch(`${config.upstreamBaseUrl}/v1/models`, {
          headers: { authorization: `Bearer ${config.upstreamApiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
        const text = await upstreamRes.text();
        return sendJson(res, 200, {
          ok: upstreamRes.ok,
          status: upstreamRes.status,
          upstreamBaseUrl: config.upstreamBaseUrl,
          preview: text.slice(0, 300),
        });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err.message, upstreamBaseUrl: config.upstreamBaseUrl });
      }
    }

    if (req.method === 'GET' && url.pathname === '/admin/api/keys') {
      return sendJson(res, 200, { keys: listKeys(db) });
    }

    if (req.method === 'POST' && url.pathname === '/admin/api/keys') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (!body.name || !String(body.name).trim()) {
        return sendJson(res, 400, { error: 'Field "name" is required.' });
      }
      const created = createKey(db, {
        name: String(body.name).trim(),
        maxTokens: body.maxTokens ?? null,
        rpmLimit: body.rpmLimit ?? config.defaultRpm,
        allowedModels: body.allowedModels ?? null,
        expiresAt: body.expiresAt ?? null,
        encryptionSecret: config.adminSecret,
      });
      return sendJson(res, 201, created);
    }

    const topupMatch = url.pathname.match(/^\/admin\/api\/keys\/([^/]+)\/topup$/);
    if (req.method === 'POST' && topupMatch) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const tokens = Number(body.addTokens);
      if (!Number.isFinite(tokens) || tokens <= 0) {
        return sendJson(res, 400, { error: 'Field "addTokens" must be a positive number.' });
      }
      const updated = addQuota(db, topupMatch[1], tokens);
      if (!updated) return sendJson(res, 404, { error: 'Key not found.' });
      return sendJson(res, 200, { key: updated });
    }

    const keyMatch = url.pathname.match(/^\/admin\/api\/keys\/([^/]+)$/);
    if (keyMatch && req.method === 'PATCH') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      const updated = updateKey(db, keyMatch[1], body);
      if (!updated) return sendJson(res, 404, { error: 'Key not found.' });
      return sendJson(res, 200, { key: updated });
    }

    if (keyMatch && req.method === 'DELETE') {
      const deleted = deleteKey(db, keyMatch[1]);
      if (!deleted) return sendJson(res, 404, { error: 'Key not found.' });
      return sendJson(res, 200, { deleted: true });
    }

    if (req.method === 'GET' && url.pathname === '/admin/api/logs') {
      const limit = Number(url.searchParams.get('limit') || 50);
      return sendJson(res, 200, { logs: listRecentLogs(db, Math.min(limit, 200)) });
    }

    return sendJson(res, 404, { error: 'Admin endpoint not found.' });
  };
}
