// Exponential backoff with jitter. failCount is the number of consecutive failures (>= 1).
export function backoffMs(failCount, { base = 15_000, max = 30 * 60_000 } = {}, rand = Math.random) {
  const n = Math.max(1, failCount);
  const exp = Math.min(max, base * 2 ** (n - 1));
  const jittered = exp * (0.75 + rand() * 0.5);
  return Math.min(max, Math.round(jittered));
}
