import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createKey,
  findKeyByRaw,
  getKeysForUser,
  listLogsForUser,
  upsertDiscordUser,
} from './db.js';
import { readJsonBody, sendJson } from './httpUtils.js';

export const SESSION_COOKIE = 'reseller_session';
const OAUTH_STATE_COOKIE = 'discord_oauth_state';

export function safeEqualStr(aStr, bStr) {
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function getCookie(cookieHeader, name) {
  if (!cookieHeader) return '';
  const match = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

export function signSession(payloadObj, secret) {
  const data = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySession(token, secret) {
  if (!token || !secret) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = createHmac('sha256', secret).update(data).digest('base64url');
  if (!safeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getSessionFromReq(req, config) {
  const auth = req.headers['authorization'];
  const headerSecret = typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')
    ? auth.slice(7).trim()
    : String(req.headers['x-admin-secret'] || '').trim();

  if (headerSecret && config.adminSecret && safeEqualStr(headerSecret, config.adminSecret)) {
    return { role: 'admin', username: 'Admin', authMethod: 'secret' };
  }

  const token = getCookie(req.headers['cookie'], SESSION_COOKIE);
  const session = verifySession(token, config.adminSecret);
  if (session) return session;

  // Backwards-compatible legacy admin cookie check
  const legacyToken = getCookie(req.headers['cookie'], 'reseller_admin_session');
  if (legacyToken && config.adminSecret) {
    const [payload, sig] = legacyToken.split('.');
    if (payload && sig && Number(payload) > Date.now()) {
      const expectedSig = createHmac('sha256', config.adminSecret).update(payload).digest('hex');
      if (safeEqualStr(sig, expectedSig)) {
        return { role: 'admin', username: 'Admin', authMethod: 'cookie' };
      }
    }
  }

  return null;
}

function getRedirectUri(req, config) {
  if (config.discordRedirectUri) return config.discordRedirectUri;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['host'] || 'localhost:3000';
  return `${proto}://${host}/auth/discord/callback`;
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(302, { location, ...extraHeaders });
  res.end();
}

export function createAuthHandler({ db, config }) {
  return async function handleAuth(req, res, url) {
    const discordEnabled = Boolean(config.discordClientId && config.discordClientSecret);

    if (req.method === 'GET' && url.pathname === '/api/me') {
      const session = getSessionFromReq(req, config);
      return sendJson(res, 200, {
        authenticated: Boolean(session),
        user: session,
        discordEnabled,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (!config.adminSecret) {
        return sendJson(res, 500, { error: 'ADMIN_SECRET is not configured on the server.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }

      const type = body.type || (body.apiKey ? 'key' : 'admin');
      const maxAgeSec = 7 * 24 * 60 * 60;
      const exp = Date.now() + maxAgeSec * 1000;

      if (type === 'key') {
        const rawKey = String(body.apiKey || '').trim();
        const keyRecord = rawKey ? findKeyByRaw(db, rawKey) : null;
        if (!keyRecord) {
          return sendJson(res, 401, { error: 'Invalid customer API key.' });
        }
        const session = {
          role: 'user',
          keyId: keyRecord.id,
          username: keyRecord.name,
          authMethod: 'api_key',
          exp,
        };
        const cookieVal = encodeURIComponent(signSession(session, config.adminSecret));
        return sendJson(
          res,
          200,
          { ok: true, user: session },
          { 'set-cookie': `${SESSION_COOKIE}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` }
        );
      }

      const password = String(body.password || body.secret || '').trim();
      if (!password || !safeEqualStr(password, config.adminSecret)) {
        return sendJson(res, 401, { error: 'Invalid admin password.' });
      }
      const session = { role: 'admin', username: 'Admin', authMethod: 'password', exp };
      const cookieVal = encodeURIComponent(signSession(session, config.adminSecret));
      return sendJson(
        res,
        200,
        { ok: true, user: session },
        { 'set-cookie': `${SESSION_COOKIE}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` }
      );
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      return sendJson(
        res,
        200,
        { ok: true },
        {
          'set-cookie': [
            `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
            `reseller_admin_session=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0`,
          ],
        }
      );
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord') {
      if (!discordEnabled) {
        return redirect(res, '/?error=discord_not_configured');
      }
      const state = randomBytes(16).toString('hex');
      const redirectUri = getRedirectUri(req, config);
      const authUrl = new URL('https://discord.com/oauth2/authorize');
      authUrl.searchParams.set('client_id', config.discordClientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'identify');
      authUrl.searchParams.set('state', state);

      return redirect(res, authUrl.toString(), {
        'set-cookie': `${OAUTH_STATE_COOKIE}=${state}; Path=/auth/discord; HttpOnly; SameSite=Lax; Max-Age=300`,
      });
    }

    if (req.method === 'GET' && url.pathname === '/auth/discord/callback') {
      if (!discordEnabled) {
        return redirect(res, '/?error=discord_not_configured');
      }
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const savedState = getCookie(req.headers['cookie'], OAUTH_STATE_COOKIE);
      if (!code || !state || !savedState || !safeEqualStr(state, savedState)) {
        return redirect(res, '/?error=discord_state_mismatch');
      }

      const redirectUri = getRedirectUri(req, config);
      const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.discordClientId,
          client_secret: config.discordClientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }),
      });
      if (!tokenRes.ok) {
        return redirect(res, '/?error=discord_token_failed');
      }
      const tokenData = await tokenRes.json();

      const userRes = await fetch('https://discord.com/api/users/@me', {
        headers: { authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userRes.ok) {
        return redirect(res, '/?error=discord_user_failed');
      }
      const dUser = await userRes.json();
      const avatarUrl = dUser.avatar
        ? `https://cdn.discordapp.com/avatars/${dUser.id}/${dUser.avatar}.png`
        : null;
      const displayName = dUser.global_name || dUser.username;

      const user = upsertDiscordUser(db, {
        discordId: dUser.id,
        username: displayName,
        avatar: avatarUrl,
      });

      const isAdmin = config.adminDiscordIds.includes(dUser.id);
      const role = isAdmin ? 'admin' : 'user';

      if (role === 'user') {
        const existingKeys = getKeysForUser(db, user.id, config.adminSecret);
        if (existingKeys.length === 0) {
          createKey(db, {
            name: `${displayName} (Discord)`,
            maxTokens: config.defaultUserQuota,
            rpmLimit: config.defaultRpm,
            userId: user.id,
            encryptionSecret: config.adminSecret,
          });
        }
      }

      const maxAgeSec = 7 * 24 * 60 * 60;
      const session = {
        role,
        userId: user.id,
        discordId: dUser.id,
        username: displayName,
        avatar: avatarUrl,
        authMethod: 'discord',
        exp: Date.now() + maxAgeSec * 1000,
      };
      const cookieVal = encodeURIComponent(signSession(session, config.adminSecret));
      return redirect(res, '/', {
        'set-cookie': [
          `${SESSION_COOKIE}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`,
          `${OAUTH_STATE_COOKIE}=; Path=/auth/discord; HttpOnly; SameSite=Lax; Max-Age=0`,
        ],
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/client/dashboard') {
      const session = getSessionFromReq(req, config);
      if (!session) return sendJson(res, 401, { error: 'Unauthorized' });

      if (session.userId) {
        const keys = getKeysForUser(db, session.userId, config.adminSecret);
        const logs = listLogsForUser(db, session.userId, 30);
        return sendJson(res, 200, { keys, logs });
      }

      if (session.keyId) {
        const row = db.prepare(`
          SELECT id, key_prefix, user_id, name, is_active, max_tokens, used_tokens, prompt_tokens,
                 completion_tokens, request_count, rpm_limit, allowed_models, expires_at,
                 created_at, last_used_at
          FROM api_keys WHERE id = ?
        `).get(session.keyId);
        const logs = db.prepare('SELECT * FROM usage_logs WHERE key_id = ? ORDER BY id DESC LIMIT 30').all(session.keyId);
        return sendJson(res, 200, { keys: row ? [row] : [], logs });
      }

      return sendJson(res, 200, { keys: [], logs: [] });
    }

    return null;
  };
}
