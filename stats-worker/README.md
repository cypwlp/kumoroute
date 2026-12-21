# KumoRoute Stats Worker

Cloudflare Worker + D1 backend for the anonymous usage counters on the KumoRoute
download site:

- `POST /api/visit` — page visits (total, today) and unique browser visitors (local random ID, no cookies)
- `POST /api/heartbeat` — online presence (session heartbeats, 75-second online window)
- `POST /api/download` — download button clicks per platform
- `POST /api/install` — optional first-run/update report for the desktop app (idempotent per install ID)
- `GET /api/stats` — aggregate counters consumed by `site/stats.js`

It also refreshes GitHub Release `download_count` totals every 6 hours (cron) and
lazily when `/api/stats` sees stale data. The worker creates its tables on first
use, so no separate migration step is required.

## Deploy

1. Create a Cloudflare API token with **Workers Scripts:Edit** and **D1:Edit**
   permissions, and add `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` to the
   GitHub repository secrets. The existing `.github/workflows/deploy-stats.yml`
   deploys on pushes touching `stats-worker/`.
2. Push to `main`, or run the workflow manually. The workflow either uses the
   `STATS_D1_DATABASE_ID` repository variable or looks up/creates the
   `kumoroute-stats` D1 database, injects its ID into `wrangler.toml`, runs
   `schema.sql`, and deploys the worker.
3. Copy the deployed `https://kumoroute-stats.<your-subdomain>.workers.dev` URL
   into the repository variable `STATS_API_URL`. The site deploy workflows write
   `site/stats-config.js` from that variable; until it is set, `site/stats.js`
   stays idle and no requests are made.
4. Optional custom domain: bind it to the worker in Cloudflare, add that origin
   to `ALLOWED_ORIGINS` in `wrangler.toml`, and add it to `CONNECT_SRC` in
   `scripts/inline_css.py` before rerunning `python scripts/inline_css.py`.

## Local development

```bash
cd stats-worker
npx wrangler d1 create kumoroute-stats   # only once, copy database_id into wrangler.toml
npx wrangler d1 execute kumoroute-stats --local --file=schema.sql
npx wrangler dev
npm test
```

Point `site/stats-config.js` at `http://127.0.0.1:8787` and serve the site on
`http://localhost:8000` (`python -m http.server 8000 --directory site`) to test
the frontend against the local worker. The localhost origins are already in
`ALLOWED_ORIGINS` and the CSP `connect-src`.
