export class RateLimiter {
  constructor() {
    this.windows = new Map();
  }

  check(keyId, rpmLimit) {
    if (!rpmLimit || rpmLimit <= 0) return { allowed: true, remaining: Infinity };
    const now = Date.now();
    const windowStart = now - 60_000;
    const timestamps = (this.windows.get(keyId) || []).filter((ts) => ts > windowStart);

    if (timestamps.length >= rpmLimit) {
      const retryAfterSec = Math.ceil((timestamps[0] + 60_000 - now) / 1000);
      this.windows.set(keyId, timestamps);
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    timestamps.push(now);
    this.windows.set(keyId, timestamps);
    return { allowed: true, remaining: rpmLimit - timestamps.length };
  }
}
