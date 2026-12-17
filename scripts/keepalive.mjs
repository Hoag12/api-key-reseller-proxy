const targetUrl = process.env.KEEPALIVE_URL || process.argv[2];
const intervalMs = Number(process.env.KEEPALIVE_INTERVAL_MS || 10 * 60 * 1000); // 10 minutes

if (!targetUrl) {
  console.error('Usage: KEEPALIVE_URL=https://your-service.onrender.com/health node scripts/keepalive.mjs');
  process.exit(1);
}

async function ping() {
  const started = Date.now();
  try {
    const res = await fetch(targetUrl, { signal: AbortSignal.timeout(15_000) });
    const ms = Date.now() - started;
    console.log(`[${new Date().toISOString()}] ${res.status} (${ms}ms) -> ${targetUrl}`);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Ping failed: ${err.message}`);
  }
}

await ping();
setInterval(ping, intervalMs);
