import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { buildAdapters } from '../server/adapters/index.js';
import { Telegram } from '../server/telegram.js';
import { Monitor } from '../server/monitor.js';
import { Bus } from '../server/bus.js';
import { createApp } from '../server/app.js';

const quiet = { error() {}, warn() {}, info() {}, log() {} };
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// ---- local stand-ins for the external services (test-only; the product never ships these) ----
const flipkart = { price: 59999, inStock: true, status: 200, hits: 0, lastQuery: null };
const flipkartServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  flipkart.hits += 1;
  flipkart.lastQuery = u.searchParams.get('id');
  res.setHeader('content-type', 'application/json');
  if (req.headers['fk-affiliate-id'] !== 'aff-id' || req.headers['fk-affiliate-token'] !== 'aff-token') {
    res.statusCode = 401;
    return res.end('{}');
  }
  if (flipkart.status !== 200) {
    res.statusCode = flipkart.status;
    return res.end('{}');
  }
  res.end(JSON.stringify({
    productBaseInfoV1: {
      title: 'Test Phone 5G',
      flipkartSellingPrice: { amount: flipkart.price, currency: 'INR' },
      maximumRetailPrice: { amount: 64999, currency: 'INR' },
      inStock: flipkart.inStock,
      productUrl: 'https://dl.flipkart.com/dl/test-phone',
    },
  }));
});

const BOT = '123:TESTTOKEN';
const tg = { updates: [], sent: [], failNextSend: 0 };
const tgServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    const method = req.url.split('/').pop();
    if (!req.url.startsWith(`/bot${BOT}/`)) {
      res.statusCode = 401;
      return res.end(JSON.stringify({ ok: false, description: 'Unauthorized' }));
    }
    const data = body ? JSON.parse(body) : {};
    if (method === 'getUpdates') {
      const out = tg.updates.splice(0);
      return res.end(JSON.stringify({ ok: true, result: out }));
    }
    if (method === 'sendMessage') {
      if (tg.failNextSend > 0) {
        tg.failNextSend -= 1;
        res.statusCode = 500;
        return res.end(JSON.stringify({ ok: false, description: 'Internal Server Error' }));
      }
      tg.sent.push(data);
      return res.end(JSON.stringify({ ok: true, result: { message_id: tg.sent.length } }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});

let ctx;
const clock = { t: Date.now() };

function client(base) {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0] === 'sid=' ? '' : sc.split(';')[0];
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* empty */
    }
    return { status: res.status, json, headers: res.headers, cookie };
  };
}

before(async () => {
  const fkPort = await listen(flipkartServer);
  const tgPort = await listen(tgServer);
  const config = loadConfig({
    FLIPKART_AFFILIATE_ID: 'aff-id',
    FLIPKART_AFFILIATE_TOKEN: 'aff-token',
    FLIPKART_API_BASE: `http://127.0.0.1:${fkPort}/affiliate`,
    TELEGRAM_BOT_TOKEN: BOT,
    TELEGRAM_BOT_USERNAME: 'test_bot',
    TELEGRAM_API_BASE: `http://127.0.0.1:${tgPort}`,
  });
  const now = () => clock.t;
  const db = openDb(':memory:');
  const adapters = buildAdapters(config, fetch, quiet);
  const bus = new Bus();
  const telegram = new Telegram({ db, ...config.telegram, now, log: quiet });
  const monitor = new Monitor({ db, adapters, telegram, bus, now, rand: () => 0.5, log: quiet });
  const { server } = createApp({ db, config, adapters, monitor, telegram, bus, now });
  const port = await listen(server);
  ctx = { db, config, monitor, telegram, bus, server, base: `http://127.0.0.1:${port}` };
  ctx.cycle = async () => {
    monitor.tick();
    monitor.pump();
    await monitor.idle();
  };
});

after(async () => {
  ctx.bus.close();
  ctx.server.close();
  flipkartServer.close();
  tgServer.close();
  flipkartServer.closeAllConnections?.();
  tgServer.closeAllConnections?.();
  ctx.server.closeAllConnections?.();
});

const state = {};

test('health is public; everything else needs a session', async () => {
  const api = client(ctx.base);
  const h = await api('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  assert.equal((await api('GET', '/api/dashboard')).status, 401);
  assert.equal((await api('GET', '/api/events')).status, 401);
  assert.match(h.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
});

test('registration: first user allowed, then closed; login is checked and throttled', async () => {
  const api = (state.api = client(ctx.base));
  assert.equal((await api('POST', '/api/auth/register', { email: 'bad', password: 'long enough password' })).status, 400);
  assert.equal((await api('POST', '/api/auth/register', { email: 'a@example.com', password: 'short' })).status, 400);
  const r = await api('POST', '/api/auth/register', { email: 'a@example.com', password: 'correct horse battery' });
  assert.equal(r.status, 201);
  assert.ok(r.cookie.startsWith('sid='));
  assert.equal(await ctx.db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1);
  // The raw session token is never stored.
  assert.ok(!ctx.db.prepare('SELECT token_hash FROM sessions').get().token_hash.includes(r.cookie.slice(4)));
  // Password is never stored in the clear.
  assert.match(ctx.db.prepare('SELECT pass_hash FROM users').get().pass_hash, /^scrypt\$/);

  const other = client(ctx.base);
  assert.equal((await other('POST', '/api/auth/register', { email: 'b@example.com', password: 'another long password' })).status, 403);

  const fresh = client(ctx.base);
  for (let i = 0; i < 10; i++) {
    assert.equal((await fresh('POST', '/api/auth/login', { email: 'a@example.com', password: 'wrong password!!' })).status, 401);
  }
  assert.equal((await fresh('POST', '/api/auth/login', { email: 'a@example.com', password: 'correct horse battery' })).status, 429);
});

test('cross-origin writes are rejected', async () => {
  const res = await fetch(ctx.base + '/api/phones', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: state.api ? '' : '' },
    body: JSON.stringify({ name: 'x' }),
  });
  assert.equal(res.status, 403);
});

test('add a phone and listings; unconfigured retailers are shown honestly with no data', async () => {
  const api = state.api;
  assert.equal((await api('POST', '/api/phones', { name: 'x' })).status, 400);
  const p = await api('POST', '/api/phones', { name: 'Test Phone 5G' });
  assert.equal(p.status, 201);
  state.phoneId = p.json.id;
  assert.equal((await api('POST', '/api/phones', { name: 'test phone 5g' })).status, 409);

  const bad = await api('POST', `/api/phones/${state.phoneId}/listings`, { retailer: 'flipkart', input: 'not a link' });
  assert.equal(bad.status, 400);

  const fk = await api('POST', `/api/phones/${state.phoneId}/listings`, {
    retailer: 'flipkart',
    input: 'https://www.flipkart.com/test-phone/p/itm0123?pid=MOBGTAGPTB3VS24W',
    targetPrice: 55000,
  });
  assert.equal(fk.status, 201);
  state.fkListing = fk.json.listingId;
  state.fkSource = fk.json.sourceId;
  assert.equal(fk.json.check.reason, 'queued');
  assert.equal((await api('POST', `/api/phones/${state.phoneId}/listings`, { retailer: 'flipkart', input: 'MOBGTAGPTB3VS24W' })).status, 409);

  const am = await api('POST', `/api/phones/${state.phoneId}/listings`, { retailer: 'amazon_in', input: 'https://www.amazon.in/dp/B0TESTASIN' });
  assert.equal(am.status, 201);
  assert.equal(am.json.check.reason, 'not_configured');
  const cr = await api('POST', `/api/phones/${state.phoneId}/listings`, { retailer: 'croma', input: 'https://www.croma.com/test/p/999' });
  assert.equal(cr.status, 201);
});

test('background check updates the dashboard with real source data; unavailable sources stay empty', async () => {
  await ctx.cycle();
  const d = (await state.api('GET', '/api/dashboard')).json;
  assert.equal(flipkart.lastQuery, 'MOBGTAGPTB3VS24W');
  const phone = d.phones[0];
  const fk = phone.listings.find((l) => l.retailer === 'flipkart');
  assert.equal(fk.price, 59999);
  assert.equal(fk.mrp, 64999);
  assert.equal(fk.inStock, true);
  assert.equal(fk.status, 'ok');
  assert.ok(fk.lastOkAt > 0);
  assert.equal(phone.bestListingId, fk.listingId);

  for (const retailer of ['amazon_in', 'croma']) {
    const l = phone.listings.find((x) => x.retailer === retailer);
    assert.equal(l.price, null);
    assert.equal(l.inStock, null);
    assert.equal(l.lastOkAt, null);
    assert.equal(l.status, 'not_configured');
  }
  const rs = Object.fromEntries(d.retailers.map((r) => [r.id, r]));
  assert.equal(rs.flipkart.status, 'ok');
  assert.equal(rs.amazon_in.status, 'not_configured');
  assert.equal(rs.croma.status, 'not_configured');
  assert.equal(rs.reliance_digital.configured, false);
  assert.deepEqual(rs.amazon_in.requires.includes('AMAZON_CREATORS_CLIENT_ID'), true);
  assert.equal(d.monitoring.schedulerAlive, true);
  // The dashboard never exposes secrets.
  assert.ok(!JSON.stringify(d).includes('aff-token'));
});

test('Telegram linking via /start code, then delivery of a price-drop alert', async () => {
  const api = state.api;
  const link = await api('POST', '/api/telegram/link-code');
  assert.equal(link.status, 200);
  assert.match(link.json.code, /^[0-9A-F]{8}$/);
  assert.equal(link.json.deepLink, `https://t.me/test_bot?start=${link.json.code}`);

  tg.updates.push({ update_id: 1, message: { chat: { id: 777, type: 'private' }, from: { username: 'tester' }, text: '/start WRONGCODE' } });
  await ctx.telegram.pollOnce(0);
  assert.equal((await api('GET', '/api/me')).json.telegram.linked, false);
  assert.match(tg.sent.at(-1).text, /invalid or expired/);

  tg.updates.push({ update_id: 2, message: { chat: { id: 777, type: 'private' }, from: { username: 'tester' }, text: `/start ${link.json.code}` } });
  await ctx.telegram.pollOnce(0);
  const me = (await api('GET', '/api/me')).json;
  assert.equal(me.telegram.linked, true);
  assert.equal(me.telegram.username, 'tester');
  assert.match(tg.sent.at(-1).text, /Linked/);

  // Price drops 59,999 -> 52,999 (11.7%) and crosses the ₹55,000 target.
  flipkart.price = 52999;
  clock.t += 301_000;
  await ctx.cycle();
  const alerts = (await api('GET', '/api/alerts')).json;
  const drop = alerts.find((a) => a.type === 'price_drop');
  assert.ok(drop);
  assert.match(drop.body, /₹59,999 → ₹52,999/);
  assert.match(drop.body, /target of ₹55,000/);
  assert.equal(drop.tg_status, 'pending');

  // First delivery attempt fails (Telegram 500) and is retried with backoff.
  tg.failNextSend = 1;
  const sentBefore = tg.sent.length;
  await ctx.telegram.pumpOutbox();
  let row = ctx.db.prepare('SELECT * FROM alerts WHERE id=?').get(drop.id);
  assert.equal(row.tg_status, 'pending');
  assert.equal(row.tg_attempts, 1);
  assert.ok(row.tg_next_try > clock.t);
  assert.equal(tg.sent.length, sentBefore);

  await ctx.telegram.pumpOutbox(); // not due yet
  assert.equal(tg.sent.length, sentBefore);
  clock.t += 60_000;
  await ctx.telegram.pumpOutbox();
  row = ctx.db.prepare('SELECT * FROM alerts WHERE id=?').get(drop.id);
  assert.equal(row.tg_status, 'sent');
  const msg = tg.sent.at(-1);
  assert.equal(msg.chat_id, '777');
  assert.match(msg.text, /Price drop: Test Phone 5G/);
  assert.match(msg.text, /₹52,999/);
  assert.equal(msg.parse_mode, 'HTML');
});

test('price history is recorded only for verified changes and is served per source', async () => {
  const h = await state.api('GET', `/api/sources/${state.fkSource}/history?range=30d`);
  assert.equal(h.status, 200);
  assert.deepEqual(h.json.points.map((p) => p.price), [59999, 52999]);
  const d = (await state.api('GET', '/api/dashboard')).json;
  const fk = d.phones[0].listings.find((l) => l.retailer === 'flipkart');
  assert.equal(fk.prevPrice, 59999);
  assert.equal(fk.dropPct, 11.7);
  assert.equal(fk.lowest, 52999);
});

test('restock alert when an out-of-stock phone returns', async () => {
  flipkart.inStock = false;
  clock.t += 301_000;
  await ctx.cycle();
  flipkart.inStock = true;
  clock.t += 301_000;
  await ctx.cycle();
  const alerts = (await state.api('GET', '/api/alerts')).json;
  assert.ok(alerts.some((a) => a.type === 'restock' && /Back in stock/.test(a.title)));
  await ctx.telegram.pumpOutbox();
  assert.match(tg.sent.at(-1).text, /Back in stock/);
});

test('source outage: status turns to error, one alert, automatic retry with backoff, then recovery', async () => {
  flipkart.status = 503;
  const hits0 = flipkart.hits;
  for (let i = 0; i < 3; i++) {
    clock.t += 3 * 60 * 60_000;
    await ctx.cycle();
  }
  assert.equal(flipkart.hits - hits0, 3);
  let d = (await state.api('GET', '/api/dashboard')).json;
  let fk = d.phones[0].listings.find((l) => l.retailer === 'flipkart');
  assert.equal(fk.status, 'error');
  assert.match(fk.error, /HTTP 503/);
  assert.ok(fk.lastOkAt > 0, 'last successful update is still shown');
  assert.equal(d.retailers.find((r) => r.id === 'flipkart').status, 'unavailable');
  assert.equal((await state.api('GET', '/api/alerts')).json.filter((a) => a.type === 'source_failure').length, 1);

  // While backing off, no extra requests are made.
  const hits1 = flipkart.hits;
  clock.t += 5000;
  await ctx.cycle();
  assert.equal(flipkart.hits, hits1);

  flipkart.status = 200;
  clock.t += 3 * 60 * 60_000;
  await ctx.cycle();
  d = (await state.api('GET', '/api/dashboard')).json;
  fk = d.phones[0].listings.find((l) => l.retailer === 'flipkart');
  assert.equal(fk.status, 'ok');
  assert.equal(d.retailers.find((r) => r.id === 'flipkart').status, 'ok');
  assert.equal((await state.api('GET', '/api/alerts')).json.filter((a) => a.type === 'source_recovered').length, 1);
});

test('bad credentials are surfaced as an auth error and the retailer pauses itself', async () => {
  const saved = ctx.config.retailers.flipkart.token;
  ctx.config.retailers.flipkart.token = 'wrong';
  clock.t += 3 * 60 * 60_000;
  await ctx.cycle();
  const d = (await state.api('GET', '/api/dashboard')).json;
  assert.equal(d.retailers.find((r) => r.id === 'flipkart').status, 'auth_error');
  const hits = flipkart.hits;
  clock.t += 30_000;
  await ctx.cycle();
  assert.equal(flipkart.hits, hits, 'no hammering while credentials are rejected');
  ctx.config.retailers.flipkart.token = saved;
  clock.t += 20 * 60_000;
  await ctx.cycle();
  assert.equal((await state.api('GET', '/api/dashboard')).json.retailers.find((r) => r.id === 'flipkart').status, 'ok');
});

test('settings: intervals are validated, saved and drive the scheduler; monitoring can be disabled', async () => {
  const api = state.api;
  assert.equal((await api('PUT', '/api/settings', { intervalSec: 7 })).status, 400);
  for (const s of [10, 60, 300, 600, 1800]) {
    const r = await api('PUT', '/api/settings', { intervalSec: s });
    assert.equal(r.status, 200);
    assert.equal(r.json.settings.intervalSec, s);
  }
  await api('PUT', '/api/settings', { intervalSec: 10 });
  const hits = flipkart.hits;
  clock.t += 11_000;
  await ctx.cycle();
  assert.equal(flipkart.hits, hits + 1, '10 s interval is honoured for a source that allows it');
  const dash = (await api('GET', '/api/dashboard')).json;
  assert.equal(dash.phones[0].listings.find((l) => l.retailer === 'flipkart').effectiveIntervalSec, 10);

  await api('PUT', '/api/settings', { monitoringEnabled: false });
  clock.t += 60_000;
  await ctx.cycle();
  assert.equal(flipkart.hits, hits + 1);
  assert.equal((await api('GET', '/api/dashboard')).json.phones[0].listings[0].status, 'paused');
  await api('PUT', '/api/settings', { monitoringEnabled: true, intervalSec: 300 });
});

test('"check now" respects the retailer minimum interval', async () => {
  clock.t += 301_000;
  await ctx.cycle(); // a scheduled check has just run
  const first = await state.api('POST', `/api/listings/${state.fkListing}/check`);
  assert.equal(first.json.queued, false);
  assert.equal(first.json.reason, 'cached');
  clock.t += 10_001;
  const later = await state.api('POST', `/api/listings/${state.fkListing}/check`);
  assert.equal(later.json.queued, true);
  await ctx.cycle();
});

test("users cannot see or modify each other's data", async () => {
  ctx.config.allowRegistration = true;
  const b = client(ctx.base);
  assert.equal((await b('POST', '/api/auth/register', { email: 'b@example.com', password: 'another long password' })).status, 201);
  ctx.config.allowRegistration = false;
  assert.deepEqual((await b('GET', '/api/phones')).json, []);
  assert.equal((await b('GET', `/api/sources/${state.fkSource}/history`)).status, 404);
  assert.equal((await b('PATCH', `/api/phones/${state.phoneId}`, { selected: false })).status, 404);
  assert.equal((await b('DELETE', `/api/listings/${state.fkListing}`)).status, 404);
  assert.equal((await b('POST', `/api/listings/${state.fkListing}/check`)).status, 404);
});

test('server-sent events push an update as soon as new data is verified', async () => {
  const ac = new AbortController();
  const res = await fetch(ctx.base + '/api/events', { headers: { cookie: (await state.api('GET', '/api/me')).cookie }, signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const read = async (needle) => {
    const deadline = Date.now() + 5000;
    while (!buf.includes(needle) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    return buf.includes(needle);
  };
  assert.ok(await read('event: hello'));
  flipkart.price = 51999;
  clock.t += 301_000;
  await ctx.cycle();
  assert.ok(await read('event: update'));
  ac.abort();
});

test('removing a listing and a phone cleans up; orphaned sources are swept', async () => {
  const api = state.api;
  assert.equal((await api('DELETE', `/api/listings/${state.fkListing}`)).status, 200);
  assert.equal((await api('PATCH', `/api/phones/${state.phoneId}`, { selected: false })).status, 200);
  assert.equal((await api('GET', '/api/phones')).json[0].selected, false);
  assert.equal((await api('DELETE', `/api/phones/${state.phoneId}`)).status, 200);
  assert.deepEqual((await api('GET', '/api/phones')).json, []);
  ctx.monitor.lastSweepAt = 0;
  clock.t += 11 * 60_000;
  ctx.monitor.tick();
  assert.equal(ctx.db.prepare('SELECT COUNT(*) c FROM sources').get().c, 0);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) c FROM price_history').get().c, 0);
});

test('logout invalidates the session', async () => {
  const api = state.api;
  assert.equal((await api('POST', '/api/auth/logout')).status, 200);
  assert.equal((await api('GET', '/api/me')).status, 401);
});
