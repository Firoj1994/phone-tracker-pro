import path from 'node:path';

export const ALLOWED_INTERVALS = [10, 60, 300, 600, 1800];

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const flt = (v, d) => {
  const n = Number.parseFloat(v ?? '');
  return Number.isFinite(n) ? n : d;
};

// All secrets come from environment variables only. Nothing here is ever sent to the browser.
export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  return {
    production,
    port: int(env.PORT, 3000),
    dataDir: path.resolve(env.DATA_DIR || './data'),
    trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY === 'true' : production,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : production,
    allowRegistration: env.ALLOW_REGISTRATION === 'true',
    sessionDays: int(env.SESSION_DAYS, 30),
    telegram: {
      token: env.TELEGRAM_BOT_TOKEN || '',
      botUsername: (env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, ''),
      apiBase: env.TELEGRAM_API_BASE || 'https://api.telegram.org',
    },
    retailers: {
      amazon_in: {
        clientId: env.AMAZON_CREATORS_CLIENT_ID || '',
        clientSecret: env.AMAZON_CREATORS_CLIENT_SECRET || '',
        tokenUrl: env.AMAZON_CREATORS_TOKEN_URL || '',
        partnerTag: env.AMAZON_PARTNER_TAG || '',
        marketplace: env.AMAZON_MARKETPLACE || 'www.amazon.in',
        apiBase: env.AMAZON_API_BASE || 'https://creatorsapi.amazon/catalog/v1',
        rps: flt(env.AMAZON_RPS, 1),
        minIntervalSec: int(env.AMAZON_MIN_INTERVAL_SEC, 10),
        debugRaw: env.AMAZON_DEBUG_RAW === '1',
      },
      flipkart: {
        affiliateId: env.FLIPKART_AFFILIATE_ID || '',
        token: env.FLIPKART_AFFILIATE_TOKEN || '',
        apiBase: env.FLIPKART_API_BASE || 'https://affiliate-api.flipkart.net/affiliate',
        rps: flt(env.FLIPKART_RPS, 5),
        minIntervalSec: int(env.FLIPKART_MIN_INTERVAL_SEC, 10),
      },
      croma: {
        providerUrl: env.CROMA_PROVIDER_URL || '',
        providerKey: env.CROMA_PROVIDER_KEY || '',
        rps: flt(env.CROMA_RPS, 1),
        minIntervalSec: int(env.CROMA_MIN_INTERVAL_SEC, 60),
      },
      reliance_digital: {
        providerUrl: env.RELIANCE_PROVIDER_URL || '',
        providerKey: env.RELIANCE_PROVIDER_KEY || '',
        rps: flt(env.RELIANCE_RPS, 1),
        minIntervalSec: int(env.RELIANCE_MIN_INTERVAL_SEC, 60),
      },
    },
  };
}
