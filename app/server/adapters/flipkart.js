import { AdapterError, httpError, wrapNetwork, readJson, dig, positiveNumber } from './errors.js';

// Flipkart Affiliate API, "Search Query based on Product ID": GET /1.0/product.json?id=<productId>
// Headers: Fk-Affiliate-Id, Fk-Affiliate-Token. Requires a registered Flipkart affiliate account.
export function makeFlipkart(cfg, f = fetch) {
  return {
    id: 'flipkart',
    label: 'Flipkart',
    domain: 'flipkart.com',
    requires: ['FLIPKART_AFFILIATE_ID', 'FLIPKART_AFFILIATE_TOKEN'],
    access: 'Free Flipkart Affiliate account (affiliate.flipkart.com)',
    minIntervalSec: cfg.minIntervalSec,
    rps: cfg.rps,
    concurrency: 3,
    isConfigured: () => Boolean(cfg.affiliateId && cfg.token),

    parseRef(input) {
      const s = String(input || '').trim();
      if (/^[A-Z0-9]{16}$/i.test(s)) return s.toUpperCase();
      try {
        const u = new URL(s);
        if (!/(^|\.)flipkart\.com$/i.test(u.hostname)) return null;
        const pid = u.searchParams.get('pid');
        if (pid && /^[A-Z0-9]{16}$/i.test(pid)) return pid.toUpperCase();
      } catch {
        /* not a URL */
      }
      return null;
    },

    async fetch(ref) {
      if (!this.isConfigured()) throw new AdapterError('NOT_CONFIGURED', 'Flipkart credentials are not set');
      const what = 'Flipkart';
      let res;
      try {
        res = await f(`${cfg.apiBase}/1.0/product.json?id=${encodeURIComponent(ref)}`, {
          headers: { 'Fk-Affiliate-Id': cfg.affiliateId, 'Fk-Affiliate-Token': cfg.token, accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        throw wrapNetwork(e, what);
      }
      if (!res.ok) throw httpError(res, what);
      const j = await readJson(res, what);
      const base = dig(j, 'productBaseInfoV1');
      if (!base) throw new AdapterError('PARSE', `${what}: response had no productBaseInfoV1`);
      const price = positiveNumber(dig(base, 'flipkartSellingPrice', 'amount'));
      const stock = dig(base, 'inStock');
      return {
        title: dig(base, 'title') ?? null,
        price,
        mrp: positiveNumber(dig(base, 'maximumRetailPrice', 'amount')),
        inStock: typeof stock === 'boolean' ? stock : null, // null = Flipkart did not say
        url: dig(base, 'productUrl') ?? null,
      };
    },
  };
}
