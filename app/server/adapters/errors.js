export class AdapterError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export function httpError(res, what) {
  const ra = Number(res.headers.get('retry-after'));
  const retryAfterMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : null;
  if (res.status === 401 || res.status === 403) {
    return new AdapterError('AUTH', `${what}: credentials rejected (HTTP ${res.status})`, { status: res.status });
  }
  if (res.status === 404) {
    return new AdapterError('NOT_FOUND', `${what}: product not found (HTTP 404)`, { status: 404 });
  }
  if (res.status === 429) {
    return new AdapterError('RATE_LIMITED', `${what}: rate limited (HTTP 429)`, { status: 429, retryAfterMs });
  }
  return new AdapterError('UPSTREAM', `${what}: HTTP ${res.status}`, { status: res.status, retryAfterMs });
}

export function wrapNetwork(e, what) {
  if (e instanceof AdapterError) return e;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new AdapterError('TIMEOUT', `${what}: request timed out`);
  }
  return new AdapterError('NETWORK', `${what}: ${e?.cause?.code || e?.message || 'network error'}`);
}

export async function readJson(res, what) {
  try {
    return await res.json();
  } catch {
    throw new AdapterError('PARSE', `${what}: response was not valid JSON`);
  }
}

// Case-insensitive nested lookup, tolerant of camelCase / PascalCase differences.
export function dig(obj, ...keys) {
  let cur = obj;
  for (const k of keys) {
    if (cur == null || typeof cur !== 'object') return undefined;
    const found = Object.keys(cur).find((x) => x.toLowerCase() === k.toLowerCase());
    cur = found === undefined ? undefined : cur[found];
  }
  return cur;
}

export const positiveNumber = (v) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
};
