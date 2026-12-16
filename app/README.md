# Phone Tracker Pro

Price and stock tracker for phones in India. A Node.js backend (SQLite, persistent job queue, scheduler, Telegram bot) serves an installable mobile web app (PWA) that works on Android Chrome ("Add to Home screen"). **Zero npm dependencies; Node 22.13+.**

Run it: `npm start` (needs env vars below) · Test: `npm test` (39 tests) · Deploy: `Dockerfile`, `render.yaml` or `fly.toml`.

## What needs external access (read this first)

| Source | Status | What you need |
|---|---|---|
| **Flipkart** | Implemented from Flipkart's official Affiliate API docs. Tested against a local stand-in, **not against live credentials**. | Free Flipkart Affiliate account → `FLIPKART_AFFILIATE_ID`, `FLIPKART_AFFILIATE_TOKEN` |
| **Amazon India** | Written against Amazon's **Creators API** (PA-API 5 is being retired). Amazon's public docs omit the OAuth token URL and full response schema, so the parser is **unverified against live credentials**. Set `AMAZON_DEBUG_RAW=1` to log the first raw response and adjust `server/adapters/amazon.js` if needed. | Approved Associates (India) account, Creators API credentials, and the qualifying-sales threshold Amazon requires. Needs `AMAZON_CREATORS_TOKEN_URL` from Amazon's docs. |
| **Croma** | **No public API exists.** The app does not scrape. | A data provider you license (paid scraping/data service or retailer feed) that follows the contract below. |
| **Reliance Digital** | **No public API exists.** Same as Croma. | Same as Croma. |
| **Telegram** | Fully working (long-polling bot, retry with backoff). | Free. Create a bot with @BotFather → `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`. |
| **Hosting** | The scheduler must run 24/7 on a host with a persistent disk. | Paid tier on most hosts (Render Starter + disk, Fly.io machine + volume, or any VPS). |

Until a source is configured, the app shows it as **Not connected** and displays **no price** for it. Nothing is simulated or estimated.

### Provider contract (Croma / Reliance Digital)
`GET $PROVIDER_URL?ref=<product url>` with `Authorization: Bearer $PROVIDER_KEY` →
`{ "price": number|null, "mrp": number|null, "inStock": boolean|null, "title": string|null, "url": string|null }`.
Malformed responses are rejected and shown as source errors.

## How automatic monitoring works
- **Scheduler** (1 s tick) finds sources due for a check and puts each on a **persistent SQLite queue** (one row per source → no duplicate jobs, survives restarts).
- **Workers** pull jobs under per-retailer **token-bucket rate limits** and concurrency caps. A source shared by several users is fetched once.
- Interval = the fastest setting among users watching it, clamped to the retailer minimum (Flipkart/Amazon 10 s by default; Croma/Reliance 60 s). The UI says when 10 s isn't supported.
- **Failures**: exponential backoff with jitter; `Retry-After` honoured; auth errors pause the retailer; one alert per outage and a recovery alert.
- **Only verified changes** are written to price history. Missing data (`null`) never overwrites the last verified value.
- **Live UI**: dashboard polls every 10 s and also receives server-sent events the moment new data is verified. Shows last successful update per phone/source and per platform.
- **Telegram** alerts go through a database outbox with retries, so they're sent even when the app is closed (as long as the server runs).

## Security
Secrets only in server env vars (never sent to the browser). Passwords hashed with scrypt; sessions are random tokens stored hashed, in HttpOnly SameSite cookies. Login throttling, strict CSP, same-origin checks on writes, SQLite file mode 0600. Registration is closed after the first (owner) account unless `ALLOW_REGISTRATION=true`. Serve over HTTPS (Render/Fly do this).

## Setup
1. Set the env vars from `.env.example` for the sources you have.
2. Deploy; open the URL on your phone; create the owner account.
3. Settings → Telegram → Link Telegram, press Start in the bot.
4. Watchlist → add a phone → add retailer product links (Flipkart `pid`/link, Amazon ASIN/link, Croma/Reliance product URL).
