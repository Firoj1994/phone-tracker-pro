// Token bucket: used to respect each retailer's request-rate limit.
export class TokenBucket {
  constructor(ratePerSec, burst = Math.max(1, Math.ceil(ratePerSec)), now = Date.now) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.now = now;
    this.last = now();
  }
  tryTake() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

// Sliding window counter: used to throttle login/registration attempts.
export class SlidingWindow {
  constructor(max, windowMs, now = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
    this.hits = new Map();
  }
  _prune(key) {
    const cutoff = this.now() - this.windowMs;
    const arr = (this.hits.get(key) || []).filter((t) => t > cutoff);
    if (arr.length) this.hits.set(key, arr);
    else this.hits.delete(key);
    return arr;
  }
  allowed(key) {
    return this._prune(key).length < this.max;
  }
  hit(key) {
    const arr = this._prune(key);
    arr.push(this.now());
    this.hits.set(key, arr);
  }
  reset(key) {
    this.hits.delete(key);
  }
}
