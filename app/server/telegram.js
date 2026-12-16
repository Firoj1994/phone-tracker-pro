import crypto from 'node:crypto';
import { backoffMs } from './backoff.js';
import { SlidingWindow } from './limiter.js';
import { escapeHtml, sleep } from './util.js';

const MAX_ATTEMPTS = 8;

// Telegram bot: delivers alerts (with retry) and links user accounts via /start <code>.
// The bot token lives only in the server environment and is redacted from any logged error.
export class Telegram {
  constructor({ db, token, apiBase, botUsername, fetchImpl = fetch, now = Date.now, log = console }) {
    this.db = db;
    this.token = token;
    this.apiBase = apiBase;
    this.botUsername = botUsername;
    this.f = fetchImpl;
    this.now = now;
    this.log = log;
    this.offset = 0;
    this.running = false;
    this.kicked = false;
    this.lastError = null;
    this.lastPollAt = null;
    this.attempts = new SlidingWindow(10, 10 * 60_000, now);
  }

  get configured() {
    return Boolean(this.token);
  }

  status() {
    return {
      configured: this.configured,
      botUsername: this.botUsername || null,
      lastError: this.lastError,
      lastPollAt: this.lastPollAt,
    };
  }

  redact(s) {
    return this.token ? String(s).split(this.token).join('[token]') : String(s);
  }

  async api(method, body, timeoutMs = 15_000) {
    let res;
    try {
      res = await this.f(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = new Error(this.redact(`telegram ${method}: ${e?.cause?.code || e?.message || 'network error'}`));
      err.network = true;
      throw err;
    }
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok || !j?.ok) {
      const err = new Error(this.redact(`telegram ${method}: ${j?.description || `HTTP ${res.status}`}`));
      err.status = res.status;
      err.retryAfter = j?.parameters?.retry_after;
      throw err;
    }
    return j.result;
  }

  sendText(chatId, html) {
    return this.api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  }

  start() {
    if (!this.configured || this.running) return;
    this.running = true;
    this.outboxTimer = setInterval(() => this.pumpOutbox(), 2000);
    this.pollLoop();
  }

  async stop() {
    this.running = false;
    clearInterval(this.outboxTimer);
  }

  kick() {
    if (this.configured && !this.kicked) {
      this.kicked = true;
      setTimeout(() => {
        this.kicked = false;
        this.pumpOutbox();
      }, 50);
    }
  }

  formatAlert(a) {
    const link = a.url ? `\n${escapeHtml(a.url)}` : '';
    return `<b>${escapeHtml(a.title)}</b>\n${escapeHtml(a.body)}${link}`;
  }

  /** Sends every pending alert that is due. Failed sends are retried with exponential backoff. */
  async pumpOutbox() {
    if (!this.configured || this.pumping) return;
    this.pumping = true;
    try {
      const due = this.db
        .prepare(
          `SELECT a.*, u.telegram_chat_id AS chat_id FROM alerts a JOIN users u ON u.id = a.user_id
           WHERE a.tg_status='pending' AND a.tg_next_try <= ? ORDER BY a.id LIMIT 20`,
        )
        .all(this.now());
      for (const a of due) {
        if (!a.chat_id) {
          this.db.prepare(`UPDATE alerts SET tg_status='not_sent', tg_error='Telegram is not linked' WHERE id=?`).run(a.id);
          continue;
        }
        try {
          await this.sendText(a.chat_id, this.formatAlert(a));
          this.db.prepare(`UPDATE alerts SET tg_status='sent', tg_error=NULL, tg_attempts=tg_attempts+1 WHERE id=?`).run(a.id);
        } catch (e) {
          const attempts = a.tg_attempts + 1;
          if (e.status === 403 || e.status === 400) {
            this.db.prepare(`UPDATE alerts SET tg_status='failed', tg_error=?, tg_attempts=? WHERE id=?`).run(e.message.slice(0, 200), attempts, a.id);
          } else if (attempts >= MAX_ATTEMPTS) {
            this.db.prepare(`UPDATE alerts SET tg_status='failed', tg_error=?, tg_attempts=? WHERE id=?`).run(e.message.slice(0, 200), attempts, a.id);
          } else {
            const wait = e.status === 429 && e.retryAfter ? e.retryAfter * 1000 : backoffMs(attempts, { base: 5000, max: 10 * 60_000 });
            this.db
              .prepare(`UPDATE alerts SET tg_error=?, tg_attempts=?, tg_next_try=? WHERE id=?`)
              .run(e.message.slice(0, 200), attempts, this.now() + wait, a.id);
          }
          this.log.warn?.('[telegram] send failed:', e.message);
        }
        await sleep(40);
      }
    } finally {
      this.pumping = false;
    }
  }

  async pollOnce(timeoutSec = 25) {
    const updates = await this.api(
      'getUpdates',
      { timeout: timeoutSec, offset: this.offset, allowed_updates: ['message'] },
      (timeoutSec + 10) * 1000,
    );
    this.lastPollAt = this.now();
    this.lastError = null;
    for (const u of updates) {
      this.offset = u.update_id + 1;
      await this.handleUpdate(u).catch((e) => this.log.warn?.('[telegram] update failed:', e.message));
    }
  }

  async pollLoop() {
    let failures = 0;
    while (this.running) {
      try {
        await this.pollOnce();
        failures = 0;
      } catch (e) {
        failures += 1;
        this.lastError = e.message;
        if (failures === 1 || failures % 10 === 0) this.log.warn?.('[telegram] polling error:', e.message);
        await sleep(e.status === 401 ? 60_000 : backoffMs(failures, { base: 2000, max: 60_000 }));
      }
    }
  }

  createLinkCode(userId) {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    this.db.prepare('UPDATE users SET tg_link_code=?, tg_link_expires=? WHERE id=?').run(code, this.now() + 15 * 60_000, userId);
    return code;
  }

  async handleUpdate(u) {
    const m = u.message;
    if (!m?.text || m.chat?.type !== 'private') return;
    const chatId = String(m.chat.id);
    const [cmdRaw, arg] = m.text.trim().split(/\s+/);
    const cmd = cmdRaw.split('@')[0].toLowerCase();

    if ((cmd === '/start' || cmd === '/link') && arg) {
      if (!this.attempts.allowed(chatId)) return this.sendText(chatId, 'Too many attempts. Please wait a few minutes.');
      this.attempts.hit(chatId);
      const user = this.db
        .prepare('SELECT id FROM users WHERE tg_link_code=? AND tg_link_expires > ?')
        .get(arg.toUpperCase(), this.now());
      if (!user) return this.sendText(chatId, 'That code is invalid or expired. Generate a new one in the app (Settings → Telegram).');
      this.db
        .prepare('UPDATE users SET telegram_chat_id=?, telegram_username=?, tg_link_code=NULL, tg_link_expires=NULL WHERE id=?')
        .run(chatId, m.from?.username ?? null, user.id);
      return this.sendText(chatId, '✅ <b>Linked.</b> You will now receive price drop, restock and source alerts here.');
    }
    if (cmd === '/stop') {
      const r = this.db.prepare('UPDATE users SET telegram_chat_id=NULL, telegram_username=NULL WHERE telegram_chat_id=?').run(chatId);
      return this.sendText(chatId, r.changes ? 'Unlinked. You will no longer receive alerts here.' : 'This chat is not linked to an account.');
    }
    if (cmd === '/status') {
      const u2 = this.db.prepare('SELECT id FROM users WHERE telegram_chat_id=?').get(chatId);
      if (!u2) return this.sendText(chatId, 'This chat is not linked. Open the app → Settings → Telegram to get a code.');
      const n = this.db.prepare('SELECT COUNT(*) c FROM phones WHERE user_id=? AND selected=1').get(u2.id).c;
      return this.sendText(chatId, `Linked. Monitoring ${n} selected phone${n === 1 ? '' : 's'}.`);
    }
    return this.sendText(chatId, 'Commands: /start CODE to link, /status, /stop');
  }
}
