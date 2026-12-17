import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { addQuota, createKey, deleteKey, listKeys, listRecentLogs, updateKey } from './db.js';
import { readJsonBody, sendJson } from './httpUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ADMIN_HTML = readFileSync(join(__dirname, 'admin.html'), 'utf8');

function isAdminAuthorized(req, adminSecret) {
  if (!adminSecret) return false;
  const auth = req.headers['authorization'];
  const headerSecret = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : String(req.headers['x-admin-secret'] || '').trim();

  if (!headerSecret) return false;
  const a = Buffer.from(headerSecret, 'utf8');
  const b = Buffer.from(adminSecret, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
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

    if (!isAdminAuthorized(req, config.adminSecret)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid or missing admin secret.' });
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
