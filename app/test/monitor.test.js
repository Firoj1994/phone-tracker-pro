import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { Monitor } from '../server/monitor.js';
import { AdapterError } from '../server/adapters/errors.js';

const quiet = { error() {}, warn() {}, info() {} };

function setup({ users = 1, interval = [300], minDrop = [1], adapterOver = {} } = {}) {
  const db = openDb(':memory:');
  const clock = { t: 1_700_000_000_000 };
  const adapter = {
    id: 'fake', label: 'FakeMart', requires: [], minIntervalSec: 10, rps: 1000, concurrency: 5,
    isConfigured: () => true, parseRef: (s) => s, calls: 0, next: null,
    async fetch() {
      adapter.calls += 1;
      if (adapter.next instanceof Error) throw adapter.next;
      return adapter.next;
    },
    ...adapterOver,
  };
  const monitor = new Monitor({ db, adapters: { fake: adapter }, now: () => clock.t, rand: () => 0.5, log: quiet });
  db.prepare(`INSERT INTO sources(retailer, ref) VALUES ('fake','sku1')`).run();
  const sourceId = db.prepare('SELECT id FROM sources').get().id;
  const ids = [];
  for (let i = 0; i < users; i++) {
    const u = Number(db.prepare('INSERT INTO users(email, pass_hash, created_at) VALUES (?,?,?)').run(`u${i}@x.com`, 'x', 0).lastInsertRowid);
    db.prepare('INSERT INTO settings(user_id, interval_sec, min_drop_pct) VALUES (?,?,?)').run(u, interval[i] ?? 300, minDrop[i] ?? 1);
    const p = Number(db.prepare('INSERT INTO phones(user_id, name, created_at) VALUES (?,?,0)').run(u, `Phone ${i}`).lastInsertRowid);
    const l = Number(db.prepare('INSERT INTO listings(phone_id, source_id, created_at) VALUES (?,?,0)').run(p, sourceId).lastInsertRowid);
    ids.push({ userId: u, phoneId: p, listingId: l });
  }
  const cycle = async () => {
    monitor.tick();
    monitor.pump();
    await monitor.idle();
  };
  const src = () => db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
  const alerts = (userId) => db.prepare('SELECT * FROM alerts WHERE user_id=? ORDER BY id').all(userId ?? ids[0].userId);
  return { db, clock, adapter, monitor, ids, cycle, src, alerts, sourceId };
}

test('one source shared by many users is fetched once per cycle (no duplicate requests)', async () => {
  const s = setup({ users: 3 });
  s.adapter.next = { price: 1000, inStock: true, title: 'T', mrp: 1200, url: null };
  await s.cycle();
  assert.equal(s.adapter.calls, 1);
  assert.equal(s.src().price, 1000);
  assert.equal(s.db.prepare('SELECT COUNT(*) c FROM price_history').get().c, 1);
});

test('a second tick while a job is queued or recently run does not create another request', async () => {
  const s = setup();
  s.adapter.next = { price: 1000, inStock: true };
  s.monitor.tick();
  s.monitor.tick();
  assert.equal(s.db.prepare('SELECT COUNT(*) c FROM jobs').get().c, 1);
  s.monitor.pump();
  await s.monitor.idle();
  s.clock.t += 5000;
  await s.cycle();
  assert.equal(s.adapter.calls, 1);
});

test('interval is respected and the fastest user setting wins, clamped to the retailer minimum', async () => {
  const s = setup({ users: 2, interval: [600, 10] });
  s.adapter.next = { price: 1000, inStock: true };
  await s.cycle();
  s.clock.t += 9_000;
  await s.cycle();
  assert.equal(s.adapter.calls, 1);
  s.clock.t += 1_100;
  await s.cycle();
  assert.equal(s.adapter.calls, 2);

  const slow = setup({ adapterOver: { minIntervalSec: 60 } });
  slow.db.prepare('UPDATE settings SET interval_sec=10').run();
  slow.adapter.next = { price: 1, inStock: true };
  await slow.cycle();
  slow.clock.t += 30_000;
  await slow.cycle();
  assert.equal(slow.adapter.calls, 1, '10s requested but retailer minimum is 60s');
  slow.clock.t += 31_000;
  await slow.cycle();
  assert.equal(slow.adapter.calls, 2);
});

test('paused monitoring, unselected phones and unconfigured retailers are never fetched', async () => {
  const s = setup();
  s.adapter.next = { price: 1, inStock: true };
  s.db.prepare('UPDATE settings SET monitoring_enabled=0').run();
  await s.cycle();
  s.db.prepare('UPDATE settings SET monitoring_enabled=1').run();
  s.db.prepare('UPDATE phones SET selected=0').run();
  await s.cycle();
  s.db.prepare('UPDATE phones SET selected=1').run();
  s.adapter.isConfigured = () => false;
  await s.cycle();
  assert.equal(s.adapter.calls, 0);
  assert.equal(s.src().price, null, 'no price is invented');
  s.adapter.isConfigured = () => true;
  await s.cycle();
  assert.equal(s.adapter.calls, 1);
});

test('history stores only verified changes; alerts fire for drops and restocks respecting thresholds', async () => {
  const s = setup({ users: 2, minDrop: [1, 50] });
  s.adapter.next = { price: 1000, inStock: false, title: 'T' };
  await s.cycle();
  assert.equal(s.alerts(s.ids[0].userId).length, 0, 'first observation is a baseline, not an alert');

  s.clock.t += 301_000;
  s.adapter.next = { price: 1000, inStock: false };
  await s.cycle();
  assert.equal(s.db.prepare('SELECT COUNT(*) c FROM price_history').get().c, 1, 'unchanged data is not recorded');

  s.clock.t += 301_000;
  s.adapter.next = { price: 900, inStock: true };
  await s.cycle();
  assert.equal(s.db.prepare('SELECT COUNT(*) c FROM price_history').get().c, 2);
  const a0 = s.alerts(s.ids[0].userId).map((a) => a.type).sort();
  assert.deepEqual(a0, ['price_drop', 'restock']);
  const a1 = s.alerts(s.ids[1].userId).map((a) => a.type);
  assert.deepEqual(a1, ['restock'], 'a 10% drop is below this user\'s 50% threshold');
  const drop = s.alerts(s.ids[0].userId).find((a) => a.type === 'price_drop');
  assert.match(drop.body, /₹1,000 → ₹900/);
  assert.match(drop.body, /10\.0%/);
  assert.equal(s.src().prev_price, 1000);

  s.clock.t += 301_000;
  s.adapter.next = { price: 950, inStock: true };
  await s.cycle();
  assert.equal(s.alerts(s.ids[0].userId).length, 2, 'a price rise does not alert');
});

test('target price alerts fire once when crossed, including on the first observation', async () => {
  const s = setup();
  s.db.prepare('UPDATE listings SET target_price=1000').run();
  s.adapter.next = { price: 950, inStock: true };
  await s.cycle();
  assert.equal(s.alerts().length, 1);
  assert.match(s.alerts()[0].body, /target of ₹1,000/);
  s.clock.t += 301_000;
  s.adapter.next = { price: 940, inStock: true };
  await s.cycle();
  assert.equal(s.alerts().filter((a) => a.body.includes('target')).length, 1, 'already below target: no repeat');
});

test('unknown data is not treated as a change: null price / null stock keep the last verified values', async () => {
  const s = setup();
  s.adapter.next = { price: 1000, inStock: true };
  await s.cycle();
  s.clock.t += 301_000;
  s.adapter.next = { price: null, inStock: null };
  await s.cycle();
  assert.equal(s.src().price, 1000);
  assert.equal(s.src().in_stock, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) c FROM price_history').get().c, 1);
});

test('failures back off exponentially, raise one alert, mark the retailer, and recovery is announced', async () => {
  const s = setup();
  s.adapter.next = { price: 1000, inStock: true };
  await s.cycle();

  s.adapter.next = new AdapterError('UPSTREAM', 'FakeMart: HTTP 503');
  const gaps = [];
  for (let i = 0; i < 3; i++) {
    s.clock.t += 301_000 + 60 * 60_000; // always past any backoff
    await s.cycle();
    gaps.push(s.src().next_attempt_at - s.clock.t);
  }
  assert.equal(s.src().fail_count, 3);
  assert.ok(gaps[0] < gaps[1] && gaps[1] < gaps[2], `backoff should grow: ${gaps}`);
  assert.equal(s.db.prepare('SELECT status FROM retailers WHERE id=?').get('fake').status, 'unavailable');
  assert.equal(s.alerts().filter((a) => a.type === 'source_failure').length, 1);

  // While backing off nothing is requested.
  const before = s.adapter.calls;
  s.clock.t += 1000;
  await s.cycle();
  assert.equal(s.adapter.calls, before);

  s.clock.t += 2 * 60 * 60_000;
  s.adapter.next = { price: 1000, inStock: true };
  await s.cycle();
  assert.equal(s.src().fail_count, 0);
  assert.equal(s.db.prepare('SELECT status FROM retailers WHERE id=?').get('fake').status, 'ok');
  assert.equal(s.alerts().filter((a) => a.type === 'source_recovered').length, 1);
});

test('auth failures pause the whole retailer; rate limits honour Retry-After; bad product ids do not blame the retailer', async () => {
  const s = setup();
  s.adapter.next = new AdapterError('AUTH', 'credentials rejected');
  await s.cycle();
  let r = s.db.prepare('SELECT * FROM retailers WHERE id=?').get('fake');
  assert.equal(r.status, 'auth_error');
  assert.ok(r.backoff_until >= s.clock.t + 9 * 60_000);

  const s2 = setup();
  s2.adapter.next = new AdapterError('RATE_LIMITED', 'slow down', { retryAfterMs: 90_000 });
  await s2.cycle();
  assert.equal(s2.src().next_attempt_at, s2.clock.t + 90_000);
  assert.equal(s2.db.prepare('SELECT status FROM retailers WHERE id=?').get('fake').status, 'rate_limited');

  const s3 = setup();
  s3.adapter.next = new AdapterError('NOT_FOUND', 'gone');
  await s3.cycle();
  assert.equal(s3.db.prepare('SELECT status FROM retailers WHERE id=?').get('fake').status, 'unknown');
  assert.equal(s3.src().last_error_code, 'NOT_FOUND');
});

test('rate limiter spaces out requests across many sources for one retailer', async () => {
  const s = setup({ adapterOver: { rps: 1, concurrency: 10 } });
  for (let i = 2; i <= 4; i++) {
    s.db.prepare(`INSERT INTO sources(retailer, ref) VALUES ('fake', ?)`).run(`sku${i}`);
    const id = s.db.prepare('SELECT id FROM sources WHERE ref=?').get(`sku${i}`).id;
    s.db.prepare('INSERT INTO listings(phone_id, source_id, created_at) VALUES (?,?,0)').run(s.ids[0].phoneId, id);
  }
  s.adapter.next = { price: 10, inStock: true };
  await s.cycle();
  assert.equal(s.adapter.calls, 1, 'burst of 1 request');
  s.clock.t += 1000;
  s.monitor.pump();
  await s.monitor.idle();
  assert.equal(s.adapter.calls, 2);
});

test('jobs left "running" by a crashed process are recovered', async () => {
  const s = setup();
  s.db.prepare(`INSERT INTO jobs(source_id, run_at, status, locked_until, enqueued_at) VALUES (?,?,?,?,?)`).run(s.sourceId, s.clock.t, 'running', s.clock.t - 1, s.clock.t);
  s.adapter.next = { price: 5, inStock: true };
  s.monitor.pump();
  await s.monitor.idle();
  assert.equal(s.adapter.calls, 1);
});

test('"check now" never bypasses the cache window', async () => {
  const s = setup();
  s.adapter.next = { price: 5, inStock: true };
  assert.equal(s.monitor.requestCheck(s.sourceId).reason, 'queued');
  assert.equal(s.monitor.requestCheck(s.sourceId).reason, 'already_queued');
  s.monitor.pump();
  await s.monitor.idle();
  const r = s.monitor.requestCheck(s.sourceId);
  assert.equal(r.queued, false);
  assert.equal(r.reason, 'cached');
  s.clock.t += 10_001;
  assert.equal(s.monitor.requestCheck(s.sourceId).reason, 'queued');
});
