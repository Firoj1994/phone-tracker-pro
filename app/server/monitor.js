import { backoffMs } from './backoff.js';
import { TokenBucket } from './limiter.js';
import { createAlert } from './alerts.js';
import { formatINR } from './util.js';

const RETAILER_UNAVAILABLE_AFTER = 3; // consecutive failures
const SOURCE_ALERT_AFTER = 3;
const ORPHAN_SWEEP_MS = 10 * 60_000;

export class Monitor {
  constructor({ db, adapters, telegram = null, bus = null, now = Date.now, rand = Math.random, log = console }) {
    this.db = db;
    this.adapters = adapters;
    this.telegram = telegram;
    this.bus = bus;
    this.now = now;
    this.rand = rand;
    this.log = log;
    this.buckets = new Map();
    this.inflight = new Map();
    this.running = new Set();
    this.lastTickAt = null;
    this.lastSweepAt = 0;
    for (const a of Object.values(adapters)) {
      db.prepare('INSERT OR IGNORE INTO retailers(id) VALUES (?)').run(a.id);
    }
  }

  start() {
    // Anything left "running" belongs to a previous process.
    this.db.prepare(`UPDATE jobs SET status='queued' WHERE status='running'`).run();
    this.tickTimer = setInterval(() => this.tick(), 1000);
    this.pumpTimer = setInterval(() => this.pump(), 250);
    this.tick();
  }

  async stop() {
    clearInterval(this.tickTimer);
    clearInterval(this.pumpTimer);
    await this.idle();
  }

  idle() {
    return Promise.allSettled([...this.running]);
  }

  bucket(adapter) {
    if (!this.buckets.has(adapter.id)) {
      this.buckets.set(adapter.id, new TokenBucket(adapter.rps, Math.max(1, Math.ceil(adapter.rps)), this.now));
    }
    return this.buckets.get(adapter.id);
  }

  retailerRows() {
    const map = new Map();
    for (const r of this.db.prepare('SELECT * FROM retailers').all()) map.set(r.id, r);
    return map;
  }

  /** Scheduler: decides which sources are due and puts them on the queue (at most once each). */
  tick() {
    const now = this.now();
    this.lastTickAt = now;
    try {
      this.scheduleDue(now);
      if (now - this.lastSweepAt > ORPHAN_SWEEP_MS) {
        this.lastSweepAt = now;
        this.db.prepare('DELETE FROM sources WHERE id NOT IN (SELECT source_id FROM listings)').run();
        this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
      }
    } catch (e) {
      this.log.error?.('[monitor] tick failed:', e.message);
    }
  }

  scheduleDue(now) {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.retailer, s.last_checked_at, s.next_attempt_at, MIN(st.interval_sec) AS interval_sec
         FROM sources s
         JOIN listings l ON l.source_id = s.id
         JOIN phones p ON p.id = l.phone_id AND p.selected = 1
         JOIN settings st ON st.user_id = p.user_id AND st.monitoring_enabled = 1
         LEFT JOIN jobs j ON j.source_id = s.id
         WHERE j.source_id IS NULL
         GROUP BY s.id`,
      )
      .all();
    if (!rows.length) return 0;
    const retailers = this.retailerRows();
    const insert = this.db.prepare('INSERT OR IGNORE INTO jobs(source_id, run_at, enqueued_at) VALUES (?,?,?)');
    let queued = 0;
    for (const r of rows) {
      const adapter = this.adapters[r.retailer];
      if (!adapter || !adapter.isConfigured()) continue;
      if (now < (retailers.get(r.retailer)?.backoff_until ?? 0)) continue;
      const intervalMs = Math.max(r.interval_sec, adapter.minIntervalSec) * 1000;
      const dueAt = Math.max((r.last_checked_at ?? 0) + intervalMs, r.next_attempt_at ?? 0);
      if (now >= dueAt) {
        insert.run(r.id, now, now);
        queued += 1;
      }
    }
    return queued;
  }

  /** Used by the "check now" button. Never bypasses the retailer's rate limits or the cache. */
  requestCheck(sourceId) {
    const now = this.now();
    const s = this.db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
    if (!s) return { queued: false, reason: 'not_found' };
    const adapter = this.adapters[s.retailer];
    if (!adapter?.isConfigured()) return { queued: false, reason: 'not_configured' };
    const r = this.retailerRows().get(s.retailer);
    if (now < (r?.backoff_until ?? 0)) return { queued: false, reason: 'backoff', retryAt: r.backoff_until };
    const nextAllowed = Math.max((s.last_checked_at ?? 0) + adapter.minIntervalSec * 1000, s.next_attempt_at ?? 0);
    if (now < nextAllowed) return { queued: false, reason: 'cached', retryAt: nextAllowed };
    const res = this.db.prepare('INSERT OR IGNORE INTO jobs(source_id, run_at, enqueued_at) VALUES (?,?,?)').run(sourceId, now, now);
    return { queued: res.changes > 0, reason: res.changes > 0 ? 'queued' : 'already_queued' };
  }

  /** Worker: starts queued jobs while honouring per-retailer rate limits and concurrency. */
  pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const now = this.now();
      this.db.prepare(`UPDATE jobs SET status='queued' WHERE status='running' AND locked_until < ?`).run(now);
      const jobs = this.db
        .prepare(
          `SELECT j.source_id, s.retailer FROM jobs j JOIN sources s ON s.id = j.source_id
           WHERE j.status='queued' AND j.run_at <= ? ORDER BY j.run_at LIMIT 100`,
        )
        .all(now);
      for (const j of jobs) {
        const adapter = this.adapters[j.retailer];
        if (!adapter) {
          this.db.prepare('DELETE FROM jobs WHERE source_id=?').run(j.source_id);
          continue;
        }
        if ((this.inflight.get(adapter.id) ?? 0) >= (adapter.concurrency ?? 2)) continue;
        if (!this.bucket(adapter).tryTake()) continue;
        const claimed = this.db
          .prepare(`UPDATE jobs SET status='running', locked_until=? WHERE source_id=? AND status='queued'`)
          .run(now + 60_000, j.source_id);
        if (!claimed.changes) continue;
        this.inflight.set(adapter.id, (this.inflight.get(adapter.id) ?? 0) + 1);
        const p = this.runJob(j.source_id, adapter).finally(() => {
          this.inflight.set(adapter.id, (this.inflight.get(adapter.id) ?? 1) - 1);
          this.running.delete(p);
        });
        this.running.add(p);
      }
    } catch (e) {
      this.log.error?.('[monitor] pump failed:', e.message);
    } finally {
      this.pumping = false;
    }
  }

  async runJob(sourceId, adapter) {
    const s = this.db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
    try {
      if (!s) return;
      try {
        const result = await adapter.fetch(s.ref);
        this.onSuccess(s, adapter, result);
      } catch (e) {
        this.onFailure(s, adapter, e);
      }
    } catch (e) {
      this.log.error?.('[monitor] job crashed:', e.message);
    } finally {
      this.db.prepare('DELETE FROM jobs WHERE source_id=?').run(sourceId);
    }
  }

  watchers(sourceId) {
    return this.db
      .prepare(
        `SELECT l.id AS listing_id, l.target_price, p.id AS phone_id, p.name AS phone_name,
                u.id AS user_id, u.telegram_chat_id,
                st.monitoring_enabled, st.notify_drop, st.notify_restock, st.notify_failure, st.min_drop_pct
         FROM listings l
         JOIN phones p ON p.id = l.phone_id
         JOIN users u ON u.id = p.user_id
         JOIN settings st ON st.user_id = u.id
         WHERE l.source_id = ?`,
      )
      .all(sourceId);
  }

  alert(w, type, title, body, url, sourceId) {
    const id = createAlert(
      this.db,
      { userId: w.user_id, type, phoneId: w.phone_id, sourceId, title, body, url },
      { telegramConfigured: Boolean(this.telegram?.configured), chatId: w.telegram_chat_id, now: this.now() },
    );
    this.telegram?.kick();
    return id;
  }

  onSuccess(s, adapter, r) {
    const now = this.now();
    const first = s.last_ok_at == null;
    const price = r.price ?? null;
    const inStock = r.inStock == null ? null : r.inStock ? 1 : 0;
    const priceChanged = price != null && price !== s.price;
    const stockChanged = inStock != null && inStock !== s.in_stock;
    const newPrice = price ?? s.price;
    const newStock = inStock ?? s.in_stock;
    const prevPrice = priceChanged && s.price != null ? s.price : s.prev_price;
    const url = r.url ?? s.url;

    this.db
      .prepare(
        `UPDATE sources SET title=COALESCE(?,title), url=?, price=?, mrp=COALESCE(?,mrp), prev_price=?, in_stock=?,
           last_checked_at=?, last_ok_at=?, last_change_at=?, last_error=NULL, last_error_code=NULL,
           fail_count=0, next_attempt_at=0, failure_alerted=0 WHERE id=?`,
      )
      .run(r.title ?? null, url, newPrice, r.mrp ?? null, prevPrice, newStock, now, now,
        priceChanged || stockChanged ? now : s.last_change_at, s.id);

    if (first || priceChanged || stockChanged) {
      this.db
        .prepare('INSERT INTO price_history(source_id, ts, price, mrp, in_stock) VALUES (?,?,?,?,?)')
        .run(s.id, now, newPrice, r.mrp ?? s.mrp, newStock);
    }

    this.db
      .prepare(`UPDATE retailers SET status='ok', last_checked_at=?, last_ok_at=?, last_error=NULL, consecutive_failures=0, backoff_until=0 WHERE id=?`)
      .run(now, now, adapter.id);

    const watchers = this.watchers(s.id).filter((w) => w.monitoring_enabled);
    const dropped = !first && priceChanged && s.price != null && price < s.price;
    const restocked = !first && stockChanged && s.in_stock === 0 && inStock === 1;
    const label = adapter.label;

    for (const w of watchers) {
      if (w.notify_drop && price != null) {
        const dropPct = dropped ? ((s.price - price) / s.price) * 100 : 0;
        const hitTarget = w.target_price != null && price <= w.target_price && (first || s.price == null || s.price > w.target_price);
        if ((dropped && dropPct >= w.min_drop_pct) || hitTarget) {
          const parts = [];
          if (dropped) parts.push(`${label}: ${formatINR(s.price)} → ${formatINR(price)} (−${dropPct.toFixed(1)}%)`);
          else parts.push(`${label}: now ${formatINR(price)}`);
          if (hitTarget) parts.push(`Your target of ${formatINR(w.target_price)} has been reached.`);
          this.alert(w, 'price_drop', `Price drop: ${w.phone_name}`, parts.join('\n'), url, s.id);
        }
      }
      if (restocked && w.notify_restock) {
        const where = newPrice != null ? ` at ${formatINR(newPrice)}` : '';
        this.alert(w, 'restock', `Back in stock: ${w.phone_name}`, `${label}: available again${where}`, url, s.id);
      }
      if (s.failure_alerted && w.notify_failure) {
        this.alert(w, 'source_recovered', `Source recovered: ${label}`, `Checks for ${w.phone_name} on ${label} are working again.`, url, s.id);
      }
    }
    this.pushUpdate(watchers, s.id);
  }

  onFailure(s, adapter, err) {
    const now = this.now();
    const code = err.code || 'UPSTREAM';
    const message = String(err.message || 'unknown error').slice(0, 300);
    const failCount = s.fail_count + 1;

    let nextAttempt;
    if (code === 'NOT_FOUND') nextAttempt = now + 60 * 60_000;
    else if (code === 'RATE_LIMITED' && err.retryAfterMs) nextAttempt = now + err.retryAfterMs;
    else nextAttempt = now + backoffMs(failCount, undefined, this.rand);

    this.db
      .prepare(
        `UPDATE sources SET last_checked_at=?, last_error=?, last_error_code=?, fail_count=?, next_attempt_at=? WHERE id=?`,
      )
      .run(now, message, code, failCount, nextAttempt, s.id);

    // Retailer-wide health (a bad product link must not mark the whole retailer as down).
    if (code !== 'NOT_FOUND') {
      const row = this.db.prepare('SELECT * FROM retailers WHERE id=?').get(adapter.id);
      const consecutive = (row?.consecutive_failures ?? 0) + 1;
      let status = consecutive >= RETAILER_UNAVAILABLE_AFTER ? 'unavailable' : 'degraded';
      let backoffUntil = row?.backoff_until ?? 0;
      if (code === 'AUTH') {
        status = 'auth_error';
        backoffUntil = now + 10 * 60_000;
      } else if (code === 'RATE_LIMITED') {
        status = 'rate_limited';
        backoffUntil = now + (err.retryAfterMs ?? 60_000);
      } else if (consecutive >= RETAILER_UNAVAILABLE_AFTER) {
        backoffUntil = now + backoffMs(consecutive - RETAILER_UNAVAILABLE_AFTER + 1, { base: 30_000, max: 10 * 60_000 }, this.rand);
      }
      this.db
        .prepare(`UPDATE retailers SET status=?, last_checked_at=?, last_error=?, consecutive_failures=?, backoff_until=? WHERE id=?`)
        .run(status, now, message, consecutive, backoffUntil, adapter.id);
    }

    const watchers = this.watchers(s.id).filter((w) => w.monitoring_enabled);
    if (failCount >= SOURCE_ALERT_AFTER && !s.failure_alerted) {
      this.db.prepare('UPDATE sources SET failure_alerted=1 WHERE id=?').run(s.id);
      for (const w of watchers) {
        if (!w.notify_failure) continue;
        this.alert(
          w,
          'source_failure',
          `Source problem: ${adapter.label}`,
          `Could not check ${w.phone_name} on ${adapter.label} after ${failCount} attempts. ${message}. Retrying automatically.`,
          s.url,
          s.id,
        );
      }
    }
    this.pushUpdate(watchers, s.id);
  }

  pushUpdate(watchers, sourceId) {
    const seen = new Set();
    for (const w of watchers) {
      if (seen.has(w.user_id)) continue;
      seen.add(w.user_id);
      this.bus?.emit(w.user_id, { sourceId, at: this.now() });
    }
  }
}
