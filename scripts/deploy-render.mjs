const RENDER_API_KEY = process.env.RENDER_API_KEY;
const OWNER_ID = process.env.RENDER_OWNER_ID || 'tea-d9sjvrtbedkc73dmtfcg';
const REPO_URL = process.env.GITHUB_REPO_URL;
const SERVICE_NAME = process.env.RENDER_SERVICE_NAME || 'api-key-reseller-proxy';
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || '';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

if (!RENDER_API_KEY) {
  console.error('Missing RENDER_API_KEY env var.');
  process.exit(1);
}
if (!REPO_URL) {
  console.error('Missing GITHUB_REPO_URL env var (e.g. https://github.com/Hoag12/api-key-reseller-proxy).');
  process.exit(1);
}

const payload = {
  type: 'web_service',
  name: SERVICE_NAME,
  ownerId: OWNER_ID,
  repo: REPO_URL,
  branch: 'main',
  autoDeploy: 'yes',
  serviceDetails: {
    runtime: 'docker',
    plan: 'free',
    region: 'singapore',
    healthCheckPath: '/health',
    envSpecificDetails: {
      dockerfilePath: 'Dockerfile',
      dockerContext: '.',
    },
  },
  envVars: [
    { key: 'PORT', value: '3000' },
    { key: 'UPSTREAM_BASE_URL', value: process.env.UPSTREAM_BASE_URL || 'https://api.openai.com' },
    { key: 'UPSTREAM_API_KEY', value: UPSTREAM_API_KEY },
    { key: 'ADMIN_SECRET', value: ADMIN_SECRET },
    { key: 'DB_PATH', value: '/tmp/proxy.db' },
    { key: 'DEFAULT_RPM', value: '60' },
    { key: 'INJECT_STREAM_USAGE', value: 'true' },
  ].filter((v) => v.value !== ''),
};

const res = await fetch('https://api.render.com/v1/services', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${RENDER_API_KEY}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  },
  body: JSON.stringify(payload),
});

const data = await res.json();
if (!res.ok) {
  console.error('Render API error:', res.status, JSON.stringify(data, null, 2));
  process.exit(1);
}

console.log('Service created on Render!');
console.log('Service ID:', data.service?.id);
console.log('Dashboard:', data.service?.dashboardUrl);
console.log('URL:', data.service?.serviceDetails?.url);
