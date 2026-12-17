import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function hashKey(rawKey) {
  return createHash('sha256').update(rawKey).digest('hex');
}

export function generateCustomerKey() {
  return `sk-cust-${randomBytes(24).toString('base64url')}`;
}

function deriveEncKey(secret) {
  return createHash('sha256').update(String(secret || 'fallback-secret')).digest();
}

export function encryptKey(rawKey, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveEncKey(secret), iv);
  const enc = Buffer.concat([cipher.update(rawKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptKey(payload, secret) {
  if (!payload) return null;
  try {
    const [ivHex, tagHex, encHex] = payload.split(':');
    const decipher = createDecipheriv('aes-256-gcm', deriveEncKey(secret), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function initDb(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      discord_id TEXT UNIQUE NOT NULL,
      username TEXT NOT NULL,
      avatar TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      key_hash TEXT UNIQUE NOT NULL,
      key_prefix TEXT NOT NULL,
      encrypted_key TEXT,
      user_id TEXT,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      max_tokens INTEGER,
      used_tokens INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0,
      rpm_limit INTEGER NOT NULL DEFAULT 60,
      allowed_models TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS usage_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      model TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
    CREATE INDEX IF NOT EXISTS idx_usage_logs_key_id ON usage_logs(key_id);
  `);

  // Safe migration for existing DBs
  const cols = db.prepare('PRAGMA table_info(api_keys)').all().map((c) => c.name);
  if (!cols.includes('encrypted_key')) {
    db.exec('ALTER TABLE api_keys ADD COLUMN encrypted_key TEXT;');
  }
  if (!cols.includes('user_id')) {
    db.exec('ALTER TABLE api_keys ADD COLUMN user_id TEXT;');
  }

  return db;
}

export function upsertDiscordUser(db, { discordId, username, avatar }) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM users WHERE discord_id = ?').get(discordId);
  if (existing) {
    db.prepare('UPDATE users SET username = ?, avatar = ?, last_login_at = ? WHERE id = ?').run(
      username,
      avatar || null,
      now,
      existing.id
    );
    return { ...existing, username, avatar: avatar || null, last_login_at: now };
  }
  const id = randomUUID();
  db.prepare(`
    INSERT INTO users (id, discord_id, username, avatar, created_at, last_login_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, discordId, username, avatar || null, now, now);
  return { id, discord_id: discordId, username, avatar: avatar || null, created_at: now, last_login_at: now };
}

export function createKey(
  db,
  { name, maxTokens = null, rpmLimit = 60, allowedModels = null, expiresAt = null, userId = null, encryptionSecret = '' }
) {
  const id = randomUUID();
  const rawKey = generateCustomerKey();
  const keyHash = hashKey(rawKey);
  const keyPrefix = `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`;
  const encryptedKey = encryptionSecret ? encryptKey(rawKey, encryptionSecret) : null;
  const createdAt = new Date().toISOString();
  const normalizedModels = Array.isArray(allowedModels)
    ? allowedModels.map((m) => m.trim()).filter(Boolean).join(',') || null
    : (allowedModels ? String(allowedModels).trim() || null : null);

  db.prepare(`
    INSERT INTO api_keys (id, key_hash, key_prefix, encrypted_key, user_id, name, max_tokens, rpm_limit, allowed_models, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    keyHash,
    keyPrefix,
    encryptedKey,
    userId,
    name,
    maxTokens === null || maxTokens === '' ? null : Number(maxTokens),
    Number(rpmLimit || 60),
    normalizedModels,
    expiresAt || null,
    createdAt
  );

  return {
    id,
    apiKey: rawKey,
    keyPrefix,
    userId,
    name,
    isActive: true,
    maxTokens: maxTokens === null || maxTokens === '' ? null : Number(maxTokens),
    usedTokens: 0,
    rpmLimit: Number(rpmLimit || 60),
    allowedModels: normalizedModels,
    expiresAt: expiresAt || null,
    createdAt,
  };
}

export function findKeyByRaw(db, rawKey) {
  const keyHash = hashKey(rawKey);
  return db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(keyHash);
}

export function getKeysForUser(db, userId, encryptionSecret = '') {
  const rows = db.prepare(`
    SELECT id, key_prefix, encrypted_key, user_id, name, is_active, max_tokens, used_tokens, prompt_tokens,
           completion_tokens, request_count, rpm_limit, allowed_models, expires_at,
           created_at, last_used_at
    FROM api_keys
    WHERE user_id = ?
    ORDER BY created_at DESC
  `).all(userId);

  return rows.map(({ encrypted_key, ...rest }) => ({
    ...rest,
    api_key: decryptKey(encrypted_key, encryptionSecret),
  }));
}

export function listKeys(db) {
  return db.prepare(`
    SELECT k.id, k.key_prefix, k.user_id, u.username AS discord_username, u.discord_id,
           k.name, k.is_active, k.max_tokens, k.used_tokens, k.prompt_tokens,
           k.completion_tokens, k.request_count, k.rpm_limit, k.allowed_models, k.expires_at,
           k.created_at, k.last_used_at
    FROM api_keys k
    LEFT JOIN users u ON k.user_id = u.id
    ORDER BY k.created_at DESC
  `).all();
}

export function updateKey(db, id, patch) {
  const existing = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  if (!existing) return null;

  const isActive = patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.is_active;
  const maxTokens = patch.maxTokens !== undefined
    ? (patch.maxTokens === null || patch.maxTokens === '' ? null : Number(patch.maxTokens))
    : existing.max_tokens;
  const rpmLimit = patch.rpmLimit !== undefined ? Number(patch.rpmLimit) : existing.rpm_limit;
  const name = patch.name !== undefined ? String(patch.name) : existing.name;
  const expiresAt = patch.expiresAt !== undefined ? (patch.expiresAt || null) : existing.expires_at;
  const allowedModels = patch.allowedModels !== undefined
    ? (Array.isArray(patch.allowedModels)
      ? patch.allowedModels.map((m) => m.trim()).filter(Boolean).join(',') || null
      : (patch.allowedModels ? String(patch.allowedModels).trim() || null : null))
    : existing.allowed_models;

  db.prepare(`
    UPDATE api_keys
    SET name = ?, is_active = ?, max_tokens = ?, rpm_limit = ?, allowed_models = ?, expires_at = ?
    WHERE id = ?
  `).run(name, isActive, maxTokens, rpmLimit, allowedModels, expiresAt, id);

  return db.prepare(`
    SELECT id, key_prefix, user_id, name, is_active, max_tokens, used_tokens, prompt_tokens,
           completion_tokens, request_count, rpm_limit, allowed_models, expires_at,
           created_at, last_used_at
    FROM api_keys WHERE id = ?
  `).get(id);
}

export function addQuota(db, id, addTokens) {
  const existing = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  if (!existing) return null;
  const currentMax = existing.max_tokens ?? 0;
  const nextMax = currentMax + Number(addTokens);
  db.prepare('UPDATE api_keys SET max_tokens = ? WHERE id = ?').run(nextMax, id);
  return db.prepare(`
    SELECT id, key_prefix, user_id, name, is_active, max_tokens, used_tokens, prompt_tokens,
           completion_tokens, request_count, rpm_limit, allowed_models, expires_at,
           created_at, last_used_at
    FROM api_keys WHERE id = ?
  `).get(id);
}

export function deleteKey(db, id) {
  const res = db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
  return res.changes > 0;
}

export function recordUsage(db, { keyId, endpoint, model = null, promptTokens = 0, completionTokens = 0, totalTokens = 0, statusCode = 200 }) {
  const now = new Date().toISOString();
  const computedTotal = totalTokens || (promptTokens + completionTokens);

  db.prepare(`
    UPDATE api_keys
    SET used_tokens = used_tokens + ?,
        prompt_tokens = prompt_tokens + ?,
        completion_tokens = completion_tokens + ?,
        request_count = request_count + 1,
        last_used_at = ?
    WHERE id = ?
  `).run(computedTotal, promptTokens, completionTokens, now, keyId);

  db.prepare(`
    INSERT INTO usage_logs (key_id, endpoint, model, prompt_tokens, completion_tokens, total_tokens, status_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(keyId, endpoint, model, promptTokens, completionTokens, computedTotal, statusCode, now);
}

export function listRecentLogs(db, limit = 50) {
  return db.prepare(`
    SELECT l.*, k.name AS key_name, k.key_prefix
    FROM usage_logs l
    LEFT JOIN api_keys k ON l.key_id = k.id
    ORDER BY l.id DESC
    LIMIT ?
  `).all(Number(limit));
}

export function listLogsForUser(db, userId, limit = 30) {
  return db.prepare(`
    SELECT l.*, k.name AS key_name, k.key_prefix
    FROM usage_logs l
    INNER JOIN api_keys k ON l.key_id = k.id
    WHERE k.user_id = ?
    ORDER BY l.id DESC
    LIMIT ?
  `).all(userId, Number(limit));
}
