import { createServer } from 'node:http';
import { config } from './config.js';
import { initDb } from './db.js';
import { RateLimiter } from './rateLimiter.js';
import { createProxyHandler } from './proxy.js';
import { createAdminHandler } from './admin.js';
import { sendJson } from './httpUtils.js';

export function createApp(customConfig = config) {
  const db = initDb(customConfig.dbPath);
  const rateLimiter = new RateLimiter();
  const handleProxy = createProxyHandler({ db, rateLimiter, config: customConfig });
  const handleAdmin = createAdminHandler({ db, config: customConfig });

  const server = createServer(async (req, res) => {
    // Allow CORS for browser-based OpenAI clients / admin UI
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
      if (url.pathname === '/health' || url.pathname === '/') {
        return sendJson(res, 200, { ok: true, service: 'api-key-reseller-proxy' });
      }

      if (url.pathname.startsWith('/admin')) {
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
    console.log(`Admin dashboard: http://localhost:${config.port}/admin`);
    const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
    if (proxyUrl) {
      const masked = proxyUrl.replace(/\/\/([^:@]+):([^@]+)@/, '//$1:***@');
      console.log(`Outbound proxy enabled: ${masked}`);
    }
  });
}
