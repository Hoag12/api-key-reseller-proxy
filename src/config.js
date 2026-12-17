const rawBaseUrl = (process.env.UPSTREAM_BASE_URL || 'https://api.openai.com').replace(/\/+$/, '');

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  // Strip trailing /v1 so both https://api.example.com and https://api.example.com/v1 work
  upstreamBaseUrl: rawBaseUrl.replace(/\/v1$/i, ''),
  upstreamApiKey: process.env.UPSTREAM_API_KEY || '',
  adminSecret: process.env.ADMIN_SECRET || '',
  dbPath: process.env.DB_PATH || './data/proxy.db',
  defaultRpm: Number(process.env.DEFAULT_RPM || 60),
  injectStreamUsage: process.env.INJECT_STREAM_USAGE !== 'false',
};
