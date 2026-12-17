import { findKeyByRaw, recordUsage } from './db.js';
import { readRawBody, sendOpenAIError } from './httpUtils.js';

function extractCustomerKey(req) {
  const auth = req.headers['authorization'];
  if (auth && typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const xApiKey = req.headers['x-api-key'];
  if (xApiKey && typeof xApiKey === 'string') {
    return xApiKey.trim();
  }
  return '';
}

function validateCustomerKey(db, rateLimiter, rawKey, requestedModel) {
  if (!rawKey) {
    return { ok: false, status: 401, message: 'Missing API key in Authorization header.', type: 'authentication_error', code: 'missing_api_key' };
  }

  const keyRecord = findKeyByRaw(db, rawKey);
  if (!keyRecord) {
    return { ok: false, status: 401, message: 'Invalid API key provided.', type: 'authentication_error', code: 'invalid_api_key' };
  }

  if (!keyRecord.is_active) {
    return { ok: false, status: 403, message: 'This API key has been disabled.', type: 'permission_error', code: 'key_disabled' };
  }

  if (keyRecord.expires_at && new Date(keyRecord.expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 403, message: 'This API key has expired.', type: 'permission_error', code: 'key_expired' };
  }

  if (keyRecord.max_tokens !== null && keyRecord.used_tokens >= keyRecord.max_tokens) {
    return { ok: false, status: 429, message: 'Token quota exceeded for this API key.', type: 'insufficient_quota', code: 'insufficient_quota' };
  }

  if (requestedModel && keyRecord.allowed_models) {
    const allowed = keyRecord.allowed_models.split(',').map((m) => m.trim()).filter(Boolean);
    if (allowed.length > 0 && !allowed.includes(requestedModel)) {
      return {
        ok: false,
        status: 403,
        message: `Model '${requestedModel}' is not allowed for this API key.`,
        type: 'permission_error',
        code: 'model_not_allowed',
      };
    }
  }

  const rate = rateLimiter.check(keyRecord.id, keyRecord.rpm_limit);
  if (!rate.allowed) {
    return {
      ok: false,
      status: 429,
      message: `Rate limit exceeded (${keyRecord.rpm_limit} requests/min). Retry after ${rate.retryAfterSec}s.`,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      headers: { 'retry-after': String(rate.retryAfterSec) },
    };
  }

  return { ok: true, keyRecord };
}

function buildUpstreamHeaders(reqHeaders, upstreamApiKey) {
  const headers = {};
  const skip = new Set(['host', 'connection', 'content-length', 'authorization', 'x-api-key', 'transfer-encoding']);
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (!skip.has(k.toLowerCase()) && v !== undefined) {
      headers[k] = v;
    }
  }
  headers['authorization'] = `Bearer ${upstreamApiKey}`;
  return headers;
}

export function createProxyHandler({ db, rateLimiter, config }) {
  return async function handleProxy(req, res, url) {
    if (!config.upstreamApiKey) {
      return sendOpenAIError(res, 500, 'Server misconfiguration: UPSTREAM_API_KEY is not set.', 'server_error', 'missing_upstream_key');
    }

    const rawBody = await readRawBody(req);
    let parsedJson = null;
    const contentType = String(req.headers['content-type'] || '');
    if (rawBody.length > 0 && contentType.includes('application/json')) {
      try {
        parsedJson = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return sendOpenAIError(res, 400, 'Invalid JSON in request body.', 'invalid_request_error', 'invalid_json');
      }
    }

    const requestedModel = parsedJson?.model || null;
    const rawKey = extractCustomerKey(req);
    const validation = validateCustomerKey(db, rateLimiter, rawKey, requestedModel);
    if (!validation.ok) {
      return sendOpenAIError(res, validation.status, validation.message, validation.type, validation.code, validation.headers || {});
    }

    let forwardBody = rawBody;
    const isChatCompletions = url.pathname === '/v1/chat/completions';
    if (
      parsedJson &&
      parsedJson.stream === true &&
      isChatCompletions &&
      config.injectStreamUsage &&
      !parsedJson.stream_options
    ) {
      parsedJson.stream_options = { include_usage: true };
      forwardBody = Buffer.from(JSON.stringify(parsedJson), 'utf8');
    }

    const targetUrl = `${config.upstreamBaseUrl}${url.pathname}${url.search}`;
    const upstreamHeaders = buildUpstreamHeaders(req.headers, config.upstreamApiKey);

    let upstreamRes;
    try {
      upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: upstreamHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : forwardBody,
      });
    } catch (err) {
      return sendOpenAIError(res, 502, `Upstream request failed: ${err.message}`, 'upstream_error', 'bad_gateway');
    }

    const resHeaders = {};
    for (const [k, v] of upstreamRes.headers.entries()) {
      const lower = k.toLowerCase();
      if (lower !== 'content-length' && lower !== 'transfer-encoding' && lower !== 'connection' && lower !== 'content-encoding') {
        resHeaders[k] = v;
      }
    }

    const upstreamContentType = upstreamRes.headers.get('content-type') || '';
    const isSse = upstreamContentType.includes('text/event-stream');

    if (isSse && upstreamRes.body) {
      res.writeHead(upstreamRes.status, resHeaders);
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let responseModel = requestedModel;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const event = JSON.parse(dataStr);
              if (event.model) responseModel = event.model;
              if (event.usage) {
                usage = {
                  prompt_tokens: event.usage.prompt_tokens || 0,
                  completion_tokens: event.usage.completion_tokens || 0,
                  total_tokens: event.usage.total_tokens || 0,
                };
              }
            } catch {
              // Ignore partial or non-JSON SSE lines
            }
          }
        }
      } finally {
        res.end();
        recordUsage(db, {
          keyId: validation.keyRecord.id,
          endpoint: url.pathname,
          model: responseModel,
          promptTokens: usage.prompt_tokens,
          completionTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens,
          statusCode: upstreamRes.status,
        });
      }
      return;
    }

    const resBuffer = Buffer.from(await upstreamRes.arrayBuffer());
    let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let responseModel = requestedModel;

    if (upstreamContentType.includes('application/json')) {
      try {
        const parsedRes = JSON.parse(resBuffer.toString('utf8'));
        if (parsedRes.model) responseModel = parsedRes.model;
        if (parsedRes.usage) {
          usage = {
            prompt_tokens: parsedRes.usage.prompt_tokens || 0,
            completion_tokens: parsedRes.usage.completion_tokens || 0,
            total_tokens: parsedRes.usage.total_tokens || 0,
          };
        }
      } catch {
        // Ignore non-JSON body
      }
    }

    recordUsage(db, {
      keyId: validation.keyRecord.id,
      endpoint: url.pathname,
      model: responseModel,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
      statusCode: upstreamRes.status,
    });

    resHeaders['content-length'] = String(resBuffer.length);
    res.writeHead(upstreamRes.status, resHeaders);
    res.end(resBuffer);
  };
}
