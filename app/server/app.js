import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, verifyPassword, sha256, newToken, DUMMY_HASH } from './auth.js';
import { SlidingWindow } from './limiter.js';
import { ALLOWED_INTERVALS } from './config.js';
import { tx } from './db.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

export function createApp({ db, config, adapters, monitor, telegram, bus, now = Date.now }) {
  const authLimiter = new SlidingWindow(10, 15 * 60_000, now);
  const registerLimiter = new SlidingWindow(10, 60 * 60_000, now);
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, auth: opts.auth !== false });
  };

  // ---------- helpers ----------
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const ip = (req) => {
    if (config.trustProxy) {
      const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xf) return xf;
    }
    return req.socket.remoteAddress || 'unknown';
  };
  const readBody = (req, limit = 65_536) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new HttpError(413, 'Request body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        if (!size) return resolve({});
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(v && typeof v === 'object' ? v : {});
        } catch {
          reject(new HttpError(400, 'Body must be valid JSON'));
        }
      });
      req.on('error', reject);
    });
  const parseCookies = (h) =>
    Object.fromEntries(
      String(h || '')
        .split(';')
        .map((p) => p.trim().split('='))
        .filter((p) => p[0])
        .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]),
    );
  const setSession = (res, token) => {
    const maxAge = config.sessionDays * 86400;
    res.setHeader(
      'set-cookie',
      `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`,
    );
  };
  const clearSession = (res) =>
    res.setHeader('set-cookie', `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`);
  const startSession = (res, userId) => {
    const token = newToken();
    const t = now();
    db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').run(
      sha256(token),
      userId,
      t,
      t + config.sessionDays * 86400_000,
    );
    setSession(res, token);
  };
  const need = (cond, msg, status = 400) => {
    if (!cond) throw new HttpError(status, msg);
  };
  const toBool = (v, d) => (v === undefined ? d : v ? 1 : 0);

  // ---------- views ----------
  const getSettings = (userId) => db.prepare('SELECT * FROM settings WHERE user_id=?').get(userId);

  function retailerViews() {
    const rows = new Map(db.prepare('SELECT * FROM retailers').all().map((r) => [r.id, r]));
    return Object.values(adapters).map((a) => {
      const r = rows.get(a.id) || {};
      const configured = a.isConfigured();
      return {
        id: a.id,
        label: a.label,
        configured,
        status: configured ? r.status || 'unknown' : 'not_configured',
        lastOkAt: r.last_ok_at ?? null,
        lastCheckedAt: r.last_checked_at ?? null,
        lastError: configured ? r.last_error ?? null : null,
        backoffUntil: r.backoff_until > now() ? r.backoff_until : null,
        minIntervalSec: a.minIntervalSec,
        supportsTenSeconds: a.minIntervalSec <= 10,
        requires: a.requires,
        access: a.access,
      };
    });
  }

  function listingView(row, settings) {
    const a = adapters[row.retailer];
    const effective = Math.max(settings.interval_sec, a?.minIntervalSec ?? 0);
    const t = now();
    let status;
    if (!a || !a.isConfigured()) status = 'not_configured';
    else if (!settings.monitoring_enabled || !row.phone_selected) status = 'paused';
    else if (row.fail_count > 0) status = 'error';
    else if (row.last_ok_at == null) status = 'pending';
    else if (t - row.last_ok_at > effective * 3000 + 60_000) status = 'stale';
    else status = 'ok';
    const drop = row.prev_price && row.price != null && row.price < row.prev_price ? ((row.prev_price - row.price) / row.prev_price) * 100 : 0;
    return {
      listingId: row.listing_id,
      sourceId: row.source_id,
      retailer: row.retailer,
      retailerLabel: a?.label ?? row.retailer,
      title: row.title,
      url: row.url,
      price: row.price,
      prevPrice: row.prev_price,
      mrp: row.mrp,
      dropPct: Math.round(drop * 10) / 10,
      lowest: row.lowest,
      inStock: row.in_stock == null ? null : Boolean(row.in_stock),
      targetPrice: row.target_price,
      status,
      error: row.last_error,
      lastOkAt: row.last_ok_at,
      lastCheckedAt: row.last_checked_at,
      effectiveIntervalSec: effective,
    };
  }

  function phoneViews(userId) {
    const settings = getSettings(userId);
    const phones = db.prepare('SELECT id, name, selected, created_at FROM phones WHERE user_id=? ORDER BY name COLLATE NOCASE').all(userId);
    const rows = db
      .prepare(
        `SELECT l.id AS listing_id, l.phone_id, l.target_price, p.selected AS phone_selected,
                s.id AS source_id, s.retailer, s.title, s.url, s.price, s.prev_price, s.mrp, s.in_stock,
                s.last_ok_at, s.last_checked_at, s.last_error, s.fail_count,
                (SELECT MIN(price) FROM price_history h WHERE h.source_id = s.id AND h.price IS NOT NULL) AS lowest
         FROM listings l JOIN phones p ON p.id = l.phone_id JOIN sources s ON s.id = l.source_id
         WHERE p.user_id = ? ORDER BY l.id`,
      )
      .all(userId);
    const byPhone = new Map();
    for (const r of rows) {
      if (!byPhone.has(r.phone_id)) byPhone.set(r.phone_id, []);
      byPhone.get(r.phone_id).push(listingView(r, settings));
    }
    return phones.map((p) => {
      const listings = byPhone.get(p.id) || [];
      const priced = listings.filter((l) => l.price != null);
      const inStock = priced.filter((l) => l.inStock === true);
      const pool = inStock.length ? inStock : priced;
      const best = pool.length ? pool.reduce((a, b) => (b.price < a.price ? b : a)) : null;
      return { id: p.id, name: p.name, selected: Boolean(p.selected), listings, bestListingId: best?.listingId ?? null };
    });
  }

  function dashboard(userId) {
    const settings = getSettings(userId);
    const phones = phoneViews(userId);
    const all = phones.flatMap((p) => p.listings);
    const dayAgo = now() - 86400_000;
    const drops24 = db.prepare(`SELECT COUNT(*) c FROM alerts WHERE user_id=? AND type='price_drop' AND ts>?`).get(userId, dayAgo).c;
    return {
      serverTime: now(),
      monitoring: {
        enabled: Boolean(settings.monitoring_enabled),
        intervalSec: settings.interval_sec,
        schedulerAlive: monitor.lastTickAt != null && now() - monitor.lastTickAt < 5000,
        queueDepth: db.prepare('SELECT COUNT(*) c FROM jobs').get().c,
      },
      summary: {
        phones: phones.filter((p) => p.selected).length,
        listings: all.length,
        inStock: all.filter((l) => l.inStock === true).length,
        drops24h: drops24,
        problems: all.filter((l) => ['error', 'stale', 'not_configured'].includes(l.status)).length,
      },
      phones,
      retailers: retailerViews(),
      alerts: alertViews(userId, 5),
      unreadAlerts: db.prepare('SELECT COUNT(*) c FROM alerts WHERE user_id=? AND read=0').get(userId).c,
    };
  }

  function alertViews(userId, limit) {
    return db
      .prepare('SELECT id, ts, type, phone_id, title, body, url, tg_status, tg_error, read FROM alerts WHERE user_id=? ORDER BY id DESC LIMIT ?')
      .all(userId, limit)
      .map((a) => ({ ...a, read: Boolean(a.read) }));
  }

  function me(user) {
    const row = db.prepare('SELECT telegram_chat_id, telegram_username FROM users WHERE id=?').get(user.id);
    const s = getSettings(user.id);
    return {
      id: user.id,
      email: user.email,
      settings: {
        monitoringEnabled: Boolean(s.monitoring_enabled),
        intervalSec: s.interval_sec,
        notifyDrop: Boolean(s.notify_drop),
        notifyRestock: Boolean(s.notify_restock),
        notifyFailure: Boolean(s.notify_failure),
        minDropPct: s.min_drop_pct,
      },
      allowedIntervals: ALLOWED_INTERVALS,
      telegram: { ...telegram.status(), linked: Boolean(row.telegram_chat_id), username: row.telegram_username },
    };
  }

  const ownPhone = (userId, id) => {
    const p = db.prepare('SELECT * FROM phones WHERE id=? AND user_id=?').get(Number(id), userId);
    need(p, 'Phone not found', 404);
    return p;
  };
  const ownListing = (userId, id) => {
    const l = db
      .prepare('SELECT l.* FROM listings l JOIN phones p ON p.id=l.phone_id WHERE l.id=? AND p.user_id=?')
      .get(Number(id), userId);
    need(l, 'Listing not found', 404);
    return l;
  };
  const parseTarget = (v) => {
    if (v === null || v === '' || v === undefined) return null;
    const n = Number(v);
    need(Number.isFinite(n) && n > 0 && n <= 10_000_000, 'Target price must be a positive number');
    return n;
  };

  // ---------- routes ----------
  route('GET', '/api/health', (req, res) => {
    let dbOk = true;
    try {
      db.prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    const alive = monitor.lastTickAt != null && now() - monitor.lastTickAt < 5000;
    send(res, dbOk ? 200 : 503, { ok: dbOk, scheduler: alive ? 'running' : 'stopped' });
  }, { auth: false });

  route('POST', '/api/auth/register', async (req, res) => {
    const key = ip(req);
    need(registerLimiter.allowed(key), 'Too many attempts. Try again later.', 429);
    registerLimiter.hit(key);
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    need(/^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(email) && email.length <= 254, 'Enter a valid email address');
    need(password.length >= 10 && password.length <= 200, 'Password must be 10–200 characters');
    const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
    need(count === 0 || config.allowRegistration, 'Registration is closed on this server', 403);
    const pass = await hashPassword(password);
    let id;
    try {
      id = Number(db.prepare('INSERT INTO users(email, pass_hash, created_at) VALUES (?,?,?)').run(email, pass, now()).lastInsertRowid);
    } catch {
      throw new HttpError(409, 'That email is already registered');
    }
    db.prepare('INSERT INTO settings(user_id) VALUES (?)').run(id);
    startSession(res, id);
    send(res, 201, me({ id, email }));
  }, { auth: false });

  route('POST', '/api/auth/login', async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const key = `${ip(req)}|${email}`;
    need(authLimiter.allowed(key), 'Too many failed attempts. Try again in 15 minutes.', 429);
    const user = db.prepare('SELECT id, email, pass_hash FROM users WHERE email=?').get(email);
    const ok = await verifyPassword(password, user ? user.pass_hash : DUMMY_HASH);
    if (!user || !ok) {
      authLimiter.hit(key);
      throw new HttpError(401, 'Incorrect email or password');
    }
    authLimiter.reset(key);
    startSession(res, user.id);
    send(res, 200, me(user));
  }, { auth: false });

  route('POST', '/api/auth/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token));
    clearSession(res);
    send(res, 200, { ok: true });
  }, { auth: false });

  route('GET', '/api/me', (req, res) => send(res, 200, me(req.user)));

  route('PUT', '/api/settings', (req, res) => {
    const b = req.body;
    const cur = getSettings(req.user.id);
    const interval = b.intervalSec === undefined ? cur.interval_sec : Number(b.intervalSec);
    need(ALLOWED_INTERVALS.includes(interval), `intervalSec must be one of ${ALLOWED_INTERVALS.join(', ')}`);
    const minDrop = b.minDropPct === undefined ? cur.min_drop_pct : Number(b.minDropPct);
    need(Number.isFinite(minDrop) && minDrop >= 0 && minDrop <= 90, 'minDropPct must be between 0 and 90');
    db.prepare(
      `UPDATE settings SET monitoring_enabled=?, interval_sec=?, notify_drop=?, notify_restock=?, notify_failure=?, min_drop_pct=? WHERE user_id=?`,
    ).run(
      toBool(b.monitoringEnabled, cur.monitoring_enabled),
      interval,
      toBool(b.notifyDrop, cur.notify_drop),
      toBool(b.notifyRestock, cur.notify_restock),
      toBool(b.notifyFailure, cur.notify_failure),
      minDrop,
      req.user.id,
    );
    send(res, 200, me(req.user));
  });

  route('GET', '/api/dashboard', (req, res) => send(res, 200, dashboard(req.user.id)));
  route('GET', '/api/retailers', (req, res) => send(res, 200, retailerViews()));
  route('GET', '/api/phones', (req, res) => send(res, 200, phoneViews(req.user.id)));

  route('POST', '/api/phones', (req, res) => {
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
    need(name.length >= 2 && name.length <= 80, 'Phone name must be 2–80 characters');
    try {
      const r = db.prepare('INSERT INTO phones(user_id, name, created_at) VALUES (?,?,?)').run(req.user.id, name, now());
      send(res, 201, { id: Number(r.lastInsertRowid), name });
    } catch {
      throw new HttpError(409, 'You already track a phone with that name');
    }
  });

  route('PATCH', '/api/phones/:id', (req, res, { id }) => {
    const p = ownPhone(req.user.id, id);
    const name = req.body.name === undefined ? p.name : String(req.body.name).trim().replace(/\s+/g, ' ');
    need(name.length >= 2 && name.length <= 80, 'Phone name must be 2–80 characters');
    try {
      db.prepare('UPDATE phones SET name=?, selected=? WHERE id=?').run(name, toBool(req.body.selected, p.selected), p.id);
    } catch {
      throw new HttpError(409, 'You already track a phone with that name');
    }
    send(res, 200, { ok: true });
  });

  route('DELETE', '/api/phones/:id', (req, res, { id }) => {
    const p = ownPhone(req.user.id, id);
    db.prepare('DELETE FROM phones WHERE id=?').run(p.id);
    send(res, 200, { ok: true });
  });

  route('POST', '/api/phones/:id/listings', (req, res, { id }) => {
    const p = ownPhone(req.user.id, id);
    const adapter = adapters[String(req.body.retailer)];
    need(adapter, 'Unknown retailer');
    const ref = adapter.parseRef(req.body.input);
    need(ref, `That doesn't look like a ${adapter.label} product link or ID`);
    const target = parseTarget(req.body.targetPrice);
    const out = tx(db, () => {
      db.prepare('INSERT OR IGNORE INTO sources(retailer, ref) VALUES (?,?)').run(adapter.id, ref);
      const src = db.prepare('SELECT id FROM sources WHERE retailer=? AND ref=?').get(adapter.id, ref);
      try {
        const r = db.prepare('INSERT INTO listings(phone_id, source_id, target_price, created_at) VALUES (?,?,?,?)').run(p.id, src.id, target, now());
        return { listingId: Number(r.lastInsertRowid), sourceId: src.id };
      } catch {
        throw new HttpError(409, 'That product is already on this phone');
      }
    });
    const check = monitor.requestCheck(out.sourceId);
    send(res, 201, { ...out, check });
  });

  route('PATCH', '/api/listings/:id', (req, res, { id }) => {
    const l = ownListing(req.user.id, id);
    db.prepare('UPDATE listings SET target_price=? WHERE id=?').run(parseTarget(req.body.targetPrice), l.id);
    send(res, 200, { ok: true });
  });

  route('DELETE', '/api/listings/:id', (req, res, { id }) => {
    const l = ownListing(req.user.id, id);
    db.prepare('DELETE FROM listings WHERE id=?').run(l.id);
    send(res, 200, { ok: true });
  });

  route('POST', '/api/listings/:id/check', (req, res, { id }) => {
    const l = ownListing(req.user.id, id);
    send(res, 200, monitor.requestCheck(l.source_id));
  });

  route('GET', '/api/sources/:id/history', (req, res, { id }, url) => {
    const allowed = db
      .prepare('SELECT 1 FROM listings l JOIN phones p ON p.id=l.phone_id WHERE l.source_id=? AND p.user_id=?')
      .get(Number(id), req.user.id);
    need(allowed, 'Not found', 404);
    const range = url.searchParams.get('range') || '30d';
    const spans = { '24h': 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, '90d': 90 * 86400_000 };
    const since = spans[range] ? now() - spans[range] : 0;
    // Include the last point before the window so the line starts at the price that was in force.
    const before = db
      .prepare('SELECT ts, price, in_stock FROM price_history WHERE source_id=? AND ts<? ORDER BY ts DESC LIMIT 1')
      .get(Number(id), since);
    const points = db
      .prepare('SELECT ts, price, in_stock FROM price_history WHERE source_id=? AND ts>=? ORDER BY ts LIMIT 5000')
      .all(Number(id), since);
    if (before && since) points.unshift(before);
    send(res, 200, {
      range,
      points: points.map((p) => ({ ts: p.ts, price: p.price, inStock: p.in_stock == null ? null : Boolean(p.in_stock) })),
    });
  });

  route('GET', '/api/alerts', (req, res, _p, url) => {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    send(res, 200, alertViews(req.user.id, limit));
  });
  route('POST', '/api/alerts/read', (req, res) => {
    db.prepare('UPDATE alerts SET read=1 WHERE user_id=?').run(req.user.id);
    send(res, 200, { ok: true });
  });

  route('POST', '/api/telegram/link-code', (req, res) => {
    need(telegram.configured, 'The Telegram bot is not configured on this server (TELEGRAM_BOT_TOKEN is not set)', 503);
    const code = telegram.createLinkCode(req.user.id);
    const bot = telegram.botUsername;
    send(res, 200, { code, expiresInSec: 900, botUsername: bot || null, deepLink: bot ? `https://t.me/${bot}?start=${code}` : null });
  });
  route('POST', '/api/telegram/test', async (req, res) => {
    need(telegram.configured, 'The Telegram bot is not configured on this server', 503);
    const u = db.prepare('SELECT telegram_chat_id FROM users WHERE id=?').get(req.user.id);
    need(u.telegram_chat_id, 'Telegram is not linked yet');
    try {
      await telegram.sendText(u.telegram_chat_id, '✅ <b>Phone Tracker Pro</b>\nThis is a test notification.');
    } catch (e) {
      throw new HttpError(502, `Telegram rejected the message: ${e.message}`);
    }
    send(res, 200, { ok: true });
  });
  route('DELETE', '/api/telegram', (req, res) => {
    db.prepare('UPDATE users SET telegram_chat_id=NULL, telegram_username=NULL, tg_link_code=NULL, tg_link_expires=NULL WHERE id=?').run(req.user.id);
    send(res, 200, { ok: true });
  });

  route('GET', '/api/events', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\nevent: hello\ndata: {}\n\n');
    bus.subscribe(req.user.id, res);
  });

  // ---------- static files ----------
  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || !path.extname(rel)) rel = '/index.html';
    const file = path.resolve(PUBLIC_DIR, '.' + rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    if (!st.isFile()) throw new HttpError(404, 'Not found');
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const headers = {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  // ---------- dispatcher ----------
  async function handle(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (config.cookieSecure) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    try {
      const url = new URL(req.url, 'http://local');
      const isApi = url.pathname.startsWith('/api/');
      if (!isApi) {
        need(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed', 405);
        return serveStatic(req, res, url.pathname);
      }
      const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      if (mutating) {
        const origin = req.headers.origin;
        if (origin) {
          let host = '';
          try {
            host = new URL(origin).host;
          } catch {
            /* invalid */
          }
          need(host === req.headers.host, 'Cross-origin request blocked', 403);
        }
        req.body = await readBody(req);
      }
      const cookie = parseCookies(req.headers.cookie).sid;
      if (cookie) {
        const row = db
          .prepare('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?')
          .get(sha256(cookie), now());
        if (row) req.user = row;
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        if (r.auth && !req.user) throw new HttpError(401, 'Not signed in');
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        return await r.handler(req, res, params, url);
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error('[http] unhandled:', e);
      send(res, 500, { error: 'Internal server error' });
    }
  }

  return { handle, server: http.createServer(handle) };
}
