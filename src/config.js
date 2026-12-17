export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  upstreamBaseUrl: (process.env.UPSTREAM_BASE_URL || 'https://api.openai.com').replace(/\/+$/, ''),
  upstreamApiKey: process.env.UPSTREAM_API_KEY || '',
  adminSecret: process.env.ADMIN_SECRET || '',
  dbPath: process.env.DB_PATH || './data/proxy.db',
  defaultRpm: Number(process.env.DEFAULT_RPM || 60),
  injectStreamUsage: process.env.INJECT_STREAM_USAGE !== 'false',
};
