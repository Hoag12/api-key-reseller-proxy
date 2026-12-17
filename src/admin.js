import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { addQuota, createKey, deleteKey, listKeys, listRecentLogs, updateKey } from './db.js';
import { readJsonBody, sendJson } from './httpUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ADMIN_HTML = readFileSync(join(__dirname, 'admin.html'), 'utf8');
const SESSION_COOKIE = 'reseller_admin_session';

function safeEqualStr(aStr, bStr) {
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function signSession(adminSecret, expiresAtMs) {
  const payload = String(expiresAtMs);
  const sig = createHmac('sha256', adminSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionCookie(cookieHeader, adminSecret) {
  if (!cookieHeader || !adminSecret) return false;
  const match = cookieHeader.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!match) return false;
  const token = decodeURIComponent(match.slice(SESSION_COOKIE.length + 1));
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const expectedSig = createHmac('sha256', adminSecret).update(payload).digest('hex');
  return safeEqualStr(sig, expectedSig);
}

function isAdminAuthorized(req, adminSecret) {
  if (!adminSecret) return false;
  const auth = req.headers['authorization'];
  const headerSecret = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : String(req.headers['x-admin-secret'] || '').trim();

  if (headerSecret && safeEqualStr(headerSecret, adminSecret)) {
    return true;
  }
  return verifySessionCookie(req.headers['cookie'], adminSecret);
}

export function createAdminHandler({ db, config }) {
  return async function handleAdmin(req, res, url) {
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(ADMIN_HTML),
      });
      res.end(ADMIN_HTML);
      return;
    }

    if (!config.adminSecret) {
      return sendJson(res, 500, { error: 'ADMIN_SECRET is not configured on the server.' });
    }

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
      const cookieVal = encodeURIComponent(signSession(config.adminSecret, Date.now() + maxAgeSec * 1000));
      return sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': `${SESSION_COOKIE}=${cookieVal}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` }
      );
    }

    if (req.method === 'POST' && url.pathname === '/admin/api/logout') {
      return sendJson(
        res,
        200,
        { ok: true },
        { 'set-cookie': `${SESSION_COOKIE}=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0` }
      );
    }

    if (req.method === 'GET' && url.pathname === '/admin/api/me') {
      return sendJson(res, 200, { authenticated: isAdminAuthorized(req, config.adminSecret) });
    }

    if (!isAdminAuthorized(req, config.adminSecret)) {
      return sendJson(res, 401, { error: 'Unauthorized: please log in.' });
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
