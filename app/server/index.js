import path from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { buildAdapters } from './adapters/index.js';
import { Telegram } from './telegram.js';
import { Monitor } from './monitor.js';
import { Bus } from './bus.js';
import { createApp } from './app.js';

const config = loadConfig();
const db = openDb(path.join(config.dataDir, 'tracker.sqlite'));
const adapters = buildAdapters(config);
const bus = new Bus();
const telegram = new Telegram({ db, ...config.telegram, token: config.telegram.token });
const monitor = new Monitor({ db, adapters, telegram, bus });
const { server } = createApp({ db, config, adapters, monitor, telegram, bus });

server.listen(config.port, () => {
  console.log(`Phone Tracker Pro listening on :${config.port}`);
  for (const a of Object.values(adapters)) {
    console.log(`  ${a.label.padEnd(18)} ${a.isConfigured() ? 'configured' : `NOT configured (needs ${a.requires.join(', ')})`}`);
  }
  console.log(`  Telegram           ${telegram.configured ? 'configured' : 'NOT configured (needs TELEGRAM_BOT_TOKEN)'}`);
  monitor.start();
  telegram.start();
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`${signal} received, shutting down`);
  server.close();
  bus.close();
  await telegram.stop();
  await monitor.stop();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
