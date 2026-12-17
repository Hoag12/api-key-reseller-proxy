// Cloudflare Worker with Cron Trigger: */10 * * * *
// Environment Variable: TARGET_URL = https://api-key-reseller-proxy-cvag.onrender.com/health
export default {
  async scheduled(event, env, ctx) {
    if (!env.TARGET_URL) return;
    ctx.waitUntil(
      fetch(env.TARGET_URL, {
        headers: { 'user-agent': 'cf-keepalive-worker/1.0' },
      }).then((res) => console.log('Keepalive status:', res.status))
    );
  },
  async fetch(request, env) {
    if (!env.TARGET_URL) {
      return new Response('TARGET_URL is not configured', { status: 500 });
    }
    const res = await fetch(env.TARGET_URL, {
      headers: { 'user-agent': 'cf-keepalive-worker/1.0' },
    });
    const body = await res.text();
    return new Response(
      JSON.stringify({ ok: res.ok, status: res.status, target: env.TARGET_URL, body }),
      { headers: { 'content-type': 'application/json' } }
    );
  },
};
