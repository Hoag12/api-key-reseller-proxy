import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { initDb } from './db.js';
import { RateLimiter } from './rateLimiter.js';
import { createProxyHandler } from './proxy.js';
import { createAdminHandler } from './admin.js';
import { createAuthHandler } from './auth.js';
import { createModelsHandler } from './models.js';
import { sendJson } from './httpUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORTAL_HTML = readFileSync(join(__dirname, 'portal.html'), 'utf8');

export function createApp(customConfig = config) {
  const db = initDb(customConfig.dbPath);
  const rateLimiter = new RateLimiter();
  const handleProxy = createProxyHandler({ db, rateLimiter, config: customConfig });
  const handleAdmin = createAdminHandler({ db, config: customConfig });
  const handleAuth = createAuthHandler({ db, config: customConfig });
  const handleModels = createModelsHandler({ db, config: customConfig });

  const server = createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, x-admin-secret');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    try {
      if (url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'api-key-reseller-proxy' });
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/admin' || url.pathname === '/admin/')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(PORTAL_HTML),
        });
        res.end(PORTAL_HTML);
        return;
      }

      if (
        url.pathname.startsWith('/auth/') ||
        url.pathname.startsWith('/api/auth/') ||
        url.pathname === '/api/me' ||
        url.pathname === '/api/client/dashboard'
      ) {
        const handled = await handleAuth(req, res, url);
        if (handled !== null) return;
      }

      if (url.pathname === '/api/models' || url.pathname === '/api/models/test') {
        const handled = await handleModels(req, res, url);
        if (handled !== null) return;
      }

      if (url.pathname.startsWith('/admin/api/')) {
        return await handleAdmin(req, res, url);
      }

      if (url.pathname.startsWith('/v1/')) {
        return await handleProxy(req, res, url);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        return sendJson(res, 500, { error: err.message || 'Internal server error' });
      }
      res.end();
    }
  });

  return { server, db };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server } = createApp(config);
  server.listen(config.port, config.host, () => {
    console.log(`API Key Reseller Proxy listening on http://${config.host}:${config.port}`);
    console.log(`Unified Portal: http://localhost:${config.port}/`);
    const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
    if (proxyUrl) {
      const masked = proxyUrl.replace(/\/\/([^:@]+):([^@]+)@/, '//$1:***@');
      console.log(`Outbound proxy enabled: ${masked}`);
    }
  });
}
