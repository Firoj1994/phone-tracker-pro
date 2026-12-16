// Creates an in-app alert and decides up front whether Telegram delivery is possible.
export function createAlert(db, a, { telegramConfigured, chatId, now }) {
  let status = 'pending';
  let error = null;
  if (!telegramConfigured) {
    status = 'not_sent';
    error = 'Telegram bot is not configured on the server';
  } else if (!chatId) {
    status = 'not_sent';
    error = 'Telegram is not linked for this account';
  }
  const r = db
    .prepare(
      `INSERT INTO alerts(user_id, ts, type, phone_id, source_id, title, body, url, tg_status, tg_error)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(a.userId, now, a.type, a.phoneId ?? null, a.sourceId ?? null, a.title, a.body, a.url ?? null, status, error);
  return Number(r.lastInsertRowid);
}
