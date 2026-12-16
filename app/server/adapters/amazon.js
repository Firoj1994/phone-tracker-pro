import { AdapterError, httpError, wrapNetwork, readJson, dig, positiveNumber } from './errors.js';

// Amazon Creators API (successor to PA-API 5, which Amazon is retiring).
//
// STATUS: written from Amazon's public migration guide. The guide does not publish the OAuth token
// URL or the full response schema, so the token URL must be supplied via AMAZON_CREATORS_TOKEN_URL
// and the response parser follows the documented OffersV2 shape. It has NOT been verified against
// live credentials. Set AMAZON_DEBUG_RAW=1 to log the first raw response when you first connect.
//
// Requirements (Amazon's rules): an approved Amazon Associates account for amazon.in, Creators API
// credentials, and enough qualifying sales to keep API access.
export function makeAmazon(cfg, f = fetch, log = console) {
  let token = null;
  let tokenExp = 0;
  let loggedRaw = false;

  async function getToken() {
    if (token && Date.now() < tokenExp - 60_000) return token;
    let res;
    try {
      res = await f(cfg.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          scope: 'creatorsapi::default',
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw wrapNetwork(e, 'Amazon token');
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new AdapterError('AUTH', `Amazon token: credentials rejected (HTTP ${res.status})`, { status: res.status });
    }
    if (!res.ok) throw httpError(res, 'Amazon token');
    const j = await readJson(res, 'Amazon token');
    if (!j.access_token) throw new AdapterError('PARSE', 'Amazon token: no access_token in response');
    token = j.access_token;
    tokenExp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
    return token;
  }

  return {
    id: 'amazon_in',
    label: 'Amazon India',
    domain: 'amazon.in',
    requires: [
      'AMAZON_CREATORS_CLIENT_ID',
      'AMAZON_CREATORS_CLIENT_SECRET',
      'AMAZON_CREATORS_TOKEN_URL',
      'AMAZON_PARTNER_TAG',
    ],
    access: 'Amazon Associates (India) account with Creators API access. Unverified against live credentials.',
    minIntervalSec: cfg.minIntervalSec,
    rps: cfg.rps,
    concurrency: 1,
    isConfigured: () => Boolean(cfg.clientId && cfg.clientSecret && cfg.tokenUrl && cfg.partnerTag),

    parseRef(input) {
      const s = String(input || '').trim();
      if (/^[A-Z0-9]{10}$/i.test(s)) return s.toUpperCase();
      try {
        const u = new URL(s);
        if (!/(^|\.)amazon\.in$/i.test(u.hostname)) return null;
        const m = u.pathname.match(/\/(?:dp|gp\/product|product)\/([A-Z0-9]{10})(?:[/?]|$)/i);
        if (m) return m[1].toUpperCase();
      } catch {
        /* not a URL */
      }
      return null;
    },

    async fetch(ref) {
      if (!this.isConfigured()) throw new AdapterError('NOT_CONFIGURED', 'Amazon Creators API credentials are not set');
      const what = 'Amazon';
      const bearer = await getToken();
      let res;
      try {
        res = await f(`${cfg.apiBase}/getItems`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            'x-marketplace': cfg.marketplace,
          },
          body: JSON.stringify({
            itemIds: [ref],
            partnerTag: cfg.partnerTag,
            marketplace: cfg.marketplace,
            resources: [
              'itemInfo.title',
              'offersV2.listings.price',
              'offersV2.listings.availability',
            ],
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        throw wrapNetwork(e, what);
      }
      if (res.status === 401) token = null; // force a fresh token on the retry
      if (!res.ok) throw httpError(res, what);
      const j = await readJson(res, what);
      if (cfg.debugRaw && !loggedRaw) {
        loggedRaw = true;
        log.info?.('[amazon] first raw response:', JSON.stringify(j).slice(0, 2000));
      }
      const items = dig(j, 'itemsResult', 'items');
      const item = Array.isArray(items) ? items[0] : undefined;
      if (!item) throw new AdapterError('NOT_FOUND', `${what}: ASIN ${ref} not returned by the API`);
      const listings = dig(item, 'offersV2', 'listings');
      const L = Array.isArray(listings) ? listings[0] : undefined;
      const availability = String(dig(L, 'availability', 'type') ?? '').toUpperCase();
      return {
        title: dig(item, 'itemInfo', 'title', 'displayValue') ?? null,
        price: positiveNumber(dig(L, 'price', 'money', 'amount')),
        mrp: positiveNumber(dig(L, 'price', 'savingBasis', 'money', 'amount')),
        // No buyable listing at all is reported as out of stock; an unrecognised status stays unknown.
        inStock: !L ? false : availability === 'IN_STOCK' ? true : availability ? false : null,
        url: `https://www.amazon.in/dp/${ref}`,
      };
    },
  };
}
