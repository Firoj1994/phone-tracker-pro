import { AdapterError, httpError, wrapNetwork, readJson, positiveNumber } from './errors.js';

// Croma and Reliance Digital do not publish a public price/stock API. Rather than scrape their
// sites (which their terms prohibit and which breaks constantly), this adapter talks to a data
// provider YOU license (a paid scraping/data service, a retailer partner feed, or your own proxy).
//
// Provider contract:  GET {PROVIDER_URL}?ref=<product url or id>
//                     Authorization: Bearer {PROVIDER_KEY}
//   200 -> { "price": number|null, "mrp": number|null, "inStock": boolean|null,
//            "title": string|null, "url": string|null }
// Anything else is treated as a failure and surfaced in the app. Nothing is guessed.
export function makeProvider({ id, label, domain, envPrefix, cfg }, f = fetch) {
  return {
    id,
    label,
    domain,
    requires: [`${envPrefix}_PROVIDER_URL`, `${envPrefix}_PROVIDER_KEY`],
    access: `No public API exists. Needs a licensed data provider that follows the contract in the README.`,
    minIntervalSec: cfg.minIntervalSec,
    rps: cfg.rps,
    concurrency: 1,
    isConfigured: () => Boolean(cfg.providerUrl && cfg.providerKey),

    parseRef(input) {
      const s = String(input || '').trim();
      if (!s || s.length > 300) return null;
      try {
        const u = new URL(s);
        if (!(u.hostname === domain || u.hostname.endsWith(`.${domain}`))) return null;
        u.hash = '';
        u.search = '';
        return u.toString();
      } catch {
        return /^[\w.:/-]{3,100}$/.test(s) ? s : null;
      }
    },

    async fetch(ref) {
      if (!this.isConfigured()) throw new AdapterError('NOT_CONFIGURED', `${label} data provider is not configured`);
      let res;
      try {
        const u = new URL(cfg.providerUrl);
        u.searchParams.set('ref', ref);
        res = await f(u, {
          headers: { authorization: `Bearer ${cfg.providerKey}`, accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        throw wrapNetwork(e, label);
      }
      if (!res.ok) throw httpError(res, label);
      const j = await readJson(res, label);
      if (typeof j !== 'object' || j === null) throw new AdapterError('PARSE', `${label}: unexpected response shape`);
      if (j.price != null && positiveNumber(j.price) === null) {
        throw new AdapterError('PARSE', `${label}: price was not a positive number`);
      }
      if (j.inStock != null && typeof j.inStock !== 'boolean') {
        throw new AdapterError('PARSE', `${label}: inStock was not a boolean`);
      }
      return {
        title: typeof j.title === 'string' ? j.title : null,
        price: positiveNumber(j.price),
        mrp: positiveNumber(j.mrp),
        inStock: typeof j.inStock === 'boolean' ? j.inStock : null,
        url: typeof j.url === 'string' ? j.url : null,
      };
    },
  };
}
