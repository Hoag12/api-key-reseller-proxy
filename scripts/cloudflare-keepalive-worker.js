// Deploy as a Cloudflare Worker with a Cron Trigger: */10 * * * *
// Set Worker Environment Variable: TARGET_URL = https://your-service.onrender.com/health
export default {
  async scheduled(event, env, ctx) {
    if (!env.TARGET_URL) return;
    ctx.waitUntil(
      fetch(env.TARGET_URL, {
        headers: { 'user-agent': 'cf-keepalive-worker/1.0' },
      }).then((res) => console.log('Keepalive status:', res.status))
    );
  },
};
