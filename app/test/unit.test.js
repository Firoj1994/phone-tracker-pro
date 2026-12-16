import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs } from '../server/backoff.js';
import { TokenBucket, SlidingWindow } from '../server/limiter.js';
import { makeFlipkart } from '../server/adapters/flipkart.js';
import { makeAmazon } from '../server/adapters/amazon.js';
import { makeProvider } from '../server/adapters/provider.js';
import { hashPassword, verifyPassword } from '../server/auth.js';

const json = (body, status = 200, headers = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('backoff grows exponentially, is jittered within bounds and capped', () => {
  const mid = () => 0.5; // jitter factor 1.0
  assert.equal(backoffMs(1, {}, mid), 15_000);
  assert.equal(backoffMs(2, {}, mid), 30_000);
  assert.equal(backoffMs(3, {}, mid), 60_000);
  assert.equal(backoffMs(30, {}, mid), 30 * 60_000);
  for (let i = 0; i < 200; i++) {
    const v = backoffMs(4);
    assert.ok(v >= 90_000 && v <= 150_000, `out of range: ${v}`);
  }
});

test('token bucket enforces the request rate and refills over time', () => {
  let t = 0;
  const b = new TokenBucket(1, 1, () => t);
  assert.equal(b.tryTake(), true);
  assert.equal(b.tryTake(), false);
  t += 999;
  assert.equal(b.tryTake(), false);
  t += 2;
  assert.equal(b.tryTake(), true);
});

test('sliding window blocks after max hits and resets', () => {
  let t = 0;
  const w = new SlidingWindow(2, 1000, () => t);
  w.hit('k');
  w.hit('k');
  assert.equal(w.allowed('k'), false);
  t += 1001;
  assert.equal(w.allowed('k'), true);
  w.hit('k');
  w.hit('k');
  w.reset('k');
  assert.equal(w.allowed('k'), true);
});

test('passwords are hashed with scrypt and verified', async () => {
  const h = await hashPassword('a long password');
  assert.match(h, /^scrypt\$/);
  assert.ok(!h.includes('a long password'));
  assert.equal(await verifyPassword('a long password', h), true);
  assert.equal(await verifyPassword('wrong password', h), false);
});

// ---- Flipkart: fixtures follow the response structure in Flipkart's published API docs ----
const fkCfg = { affiliateId: 'aff', token: 'tok', apiBase: 'http://x/affiliate', rps: 5, minIntervalSec: 10 };
const fkBody = (over = {}) => ({
  productBaseInfoV1: {
    title: 'Test Phone',
    flipkartSellingPrice: { amount: 49999, currency: 'INR' },
    maximumRetailPrice: { amount: 59999, currency: 'INR' },
    inStock: true,
    productUrl: 'https://dl.flipkart.com/dl/test',
    ...over,
  },
});

test('flipkart: parses price, mrp, stock, url and sends credentials as headers', async () => {
  let seen;
  const a = makeFlipkart(fkCfg, async (url, init) => {
    seen = { url, headers: init.headers };
    return json(fkBody());
  });
  const r = await a.fetch('MOBGTAGPTB3VS24W');
  assert.deepEqual(r, { title: 'Test Phone', price: 49999, mrp: 59999, inStock: true, url: 'https://dl.flipkart.com/dl/test' });
  assert.equal(seen.url, 'http://x/affiliate/1.0/product.json?id=MOBGTAGPTB3VS24W');
  assert.equal(seen.headers['Fk-Affiliate-Id'], 'aff');
  assert.equal(seen.headers['Fk-Affiliate-Token'], 'tok');
});

test('flipkart: unknown stock stays null and missing price stays null (never invented)', async () => {
  const a = makeFlipkart(fkCfg, async () => json(fkBody({ inStock: null, flipkartSellingPrice: {} })));
  const r = await a.fetch('MOBGTAGPTB3VS24W');
  assert.equal(r.inStock, null);
  assert.equal(r.price, null);
});

test('flipkart: errors are classified', async () => {
  const mk = (res) => makeFlipkart(fkCfg, async () => res);
  await assert.rejects(mk(json({}, 401)).fetch('X'), { code: 'AUTH' });
  await assert.rejects(mk(json({}, 404)).fetch('X'), { code: 'NOT_FOUND' });
  await assert.rejects(mk(json({}, 429, { 'retry-after': '5' })).fetch('X'), { code: 'RATE_LIMITED', retryAfterMs: 5000 });
  await assert.rejects(mk(json({}, 503)).fetch('X'), { code: 'UPSTREAM' });
  await assert.rejects(mk(json({ nope: 1 })).fetch('X'), { code: 'PARSE' });
  await assert.rejects(mk(json('<html>', 200)).fetch('X'), { code: 'PARSE' });
  await assert.rejects(makeFlipkart(fkCfg, async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }).fetch('X'), { code: 'NETWORK' });
  await assert.rejects(makeFlipkart({ ...fkCfg, token: '' }).fetch('X'), { code: 'NOT_CONFIGURED' });
});

test('product references are parsed from links and ids', () => {
  const fk = makeFlipkart(fkCfg);
  assert.equal(fk.parseRef('https://www.flipkart.com/some-phone/p/itm123?pid=mobgtagptb3vs24w&lid=x'), 'MOBGTAGPTB3VS24W');
  assert.equal(fk.parseRef('MOBGTAGPTB3VS24W'), 'MOBGTAGPTB3VS24W');
  assert.equal(fk.parseRef('https://evil.example/p?pid=MOBGTAGPTB3VS24W'), null);
  assert.equal(fk.parseRef('hello'), null);
  const am = makeAmazon({}, fetch);
  assert.equal(am.parseRef('https://www.amazon.in/Some-Phone/dp/b0abc12345/ref=sr_1_1?x=1'), 'B0ABC12345');
  assert.equal(am.parseRef('https://www.amazon.in/gp/product/B0ABC12345'), 'B0ABC12345');
  assert.equal(am.parseRef('https://www.amazon.com/dp/B0ABC12345'), null);
  const cr = makeProvider({ id: 'croma', label: 'Croma', domain: 'croma.com', envPrefix: 'CROMA', cfg: {} });
  assert.equal(cr.parseRef('https://www.croma.com/phone/p/123?utm=1#x'), 'https://www.croma.com/phone/p/123');
  assert.equal(cr.parseRef('https://example.com/p/123'), null);
});

// ---- Amazon ----
const amCfg = {
  clientId: 'id', clientSecret: 'secret', tokenUrl: 'http://auth/token', partnerTag: 'tag-21',
  marketplace: 'www.amazon.in', apiBase: 'http://api/catalog/v1', rps: 1, minIntervalSec: 10,
};

test('amazon: fetches an OAuth token once, reuses it, and parses OffersV2 listings', async () => {
  const calls = [];
  const a = makeAmazon(amCfg, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url) === 'http://auth/token') return json({ access_token: 'T', expires_in: 3600 });
    return json({
      itemsResult: { items: [{
        itemInfo: { title: { displayValue: 'Amazon Phone' } },
        offersV2: { listings: [{ price: { money: { amount: 41999 }, savingBasis: { money: { amount: 49999 } } }, availability: { type: 'IN_STOCK' } }] },
      }] },
    });
  });
  const r1 = await a.fetch('B0ABC12345');
  await a.fetch('B0ABC12345');
  assert.equal(r1.price, 41999);
  assert.equal(r1.mrp, 49999);
  assert.equal(r1.inStock, true);
  assert.equal(r1.title, 'Amazon Phone');
  assert.equal(calls.filter((c) => c.url.endsWith('/token')).length, 1);
  const api = calls.find((c) => c.url.endsWith('/getItems'));
  assert.equal(api.init.headers.authorization, 'Bearer T');
  assert.equal(api.init.headers['x-marketplace'], 'www.amazon.in');
  assert.deepEqual(JSON.parse(api.init.body).itemIds, ['B0ABC12345']);
});

test('amazon: no buyable listing means out of stock with no price; bad credentials are AUTH', async () => {
  const a = makeAmazon(amCfg, async (url) =>
    String(url).endsWith('/token') ? json({ access_token: 'T' }) : json({ itemsResult: { items: [{ itemInfo: { title: { displayValue: 'P' } } }] } }));
  const r = await a.fetch('B0ABC12345');
  assert.equal(r.price, null);
  assert.equal(r.inStock, false);
  const bad = makeAmazon(amCfg, async () => json({ error: 'invalid_client' }, 401));
  await assert.rejects(bad.fetch('B0ABC12345'), { code: 'AUTH' });
  await assert.rejects(makeAmazon({ ...amCfg, tokenUrl: '' }, fetch).fetch('B0ABC12345'), { code: 'NOT_CONFIGURED' });
});

// ---- Generic provider (Croma / Reliance Digital) ----
test('provider: enforces the documented contract and rejects malformed data', async () => {
  const cfg = { providerUrl: 'http://p/lookup', providerKey: 'k', rps: 1, minIntervalSec: 60 };
  const mk = (res) => makeProvider({ id: 'croma', label: 'Croma', domain: 'croma.com', envPrefix: 'CROMA', cfg }, async () => res);
  const ok = await mk(json({ price: 30000, mrp: 35000, inStock: false, title: 'T', url: 'https://www.croma.com/x' })).fetch('ref');
  assert.deepEqual(ok, { title: 'T', price: 30000, mrp: 35000, inStock: false, url: 'https://www.croma.com/x' });
  await assert.rejects(mk(json({ price: 'cheap' })).fetch('ref'), { code: 'PARSE' });
  await assert.rejects(mk(json({ price: 100, inStock: 'yes' })).fetch('ref'), { code: 'PARSE' });
  await assert.rejects(mk(json({}, 500)).fetch('ref'), { code: 'UPSTREAM' });
  const unconfigured = makeProvider({ id: 'croma', label: 'Croma', domain: 'croma.com', envPrefix: 'CROMA', cfg: {} });
  assert.equal(unconfigured.isConfigured(), false);
  await assert.rejects(unconfigured.fetch('ref'), { code: 'NOT_CONFIGURED' });
});
