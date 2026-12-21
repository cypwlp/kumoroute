# KumoRoute Stats Worker

Cloudflare Worker + Pages Functions + D1 backend for the anonymous usage counters on the
KumoRoute download site.

- `POST /api/visit` — page visits (total, today) and unique browser visitors (local random ID, no cookies)
- `POST /api/heartbeat` — online presence (session heartbeats, 75-second online window)
- `POST /api/download` — download button clicks per platform
- `POST /api/install` — optional first-run/update report for the desktop app (idempotent per install ID)
- `GET /api/stats` — aggregate counters consumed by `site/stats.js`

It also refreshes GitHub Release `download_count` totals every 6 hours (cron) and
lazily when `/api/stats` sees stale data, falling back to Shields.io when GitHub's
unauthenticated API rate-limits Cloudflare's shared egress IPs (HTTP 403). The worker
creates its tables on first use, so no separate migration step is required.

Two endpoints share the same source and D1 database:

- `https://kumoroute-stats-api.pages.dev` — Cloudflare Pages Functions project
  `kumoroute-stats-api` (`_worker.js` + `_routes.json` limited to `/api/*`). This is
  the URL `site/stats-config.js` points at because `pages.dev` stays reachable from
  mainland China, whereas `workers.dev` is SNI-blocked.
- `https://kumoroute-stats.kumoroute.workers.dev` — standalone Worker with the cron
  trigger (optional; the Pages endpoint lazily syncs GitHub counts on demand too).

## Deploy

1. Create a Cloudflare API token with **Workers Scripts:Edit** and **D1:Edit**
   permissions, and add `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` to the
   GitHub repository secrets. The existing `.github/workflows/deploy-stats.yml`
   deploys on pushes touching `stats-worker/`.
2. Push to `main`, or run the workflow manually. The workflow either uses the
   `STATS_D1_DATABASE_ID` repository variable or looks up/creates the
   `kumoroute-stats` D1 database, injects its ID into `wrangler.toml`, runs
   `schema.sql`, deploys the Worker, and deploys the `kumoroute-stats-api` Pages
   project. The D1 database ID is also committed in `wrangler.toml`.
3. `site/stats-config.js` currently points at `https://kumoroute-stats-api.pages.dev`.
   The site deploy workflows only override it when the repository variable
   `STATS_API_URL` is set; otherwise the committed URL is used.
4. Optional custom domain: bind one to the Pages project or Worker in Cloudflare,
   add that origin to `ALLOWED_ORIGINS` in `wrangler.toml` and the Pages config, and
   update `CONNECT_SRC` in `scripts/inline_css.py` (rerun `python scripts/inline_css.py`).
5. Manual Pages deploy without GitHub secrets (uses a local `wrangler login` session):

   ```bash
   cd stats-worker
   npx wrangler d1 execute kumoroute-stats --remote --file=schema.sql --yes
   npx wrangler deploy
   WORKDIR="$(mktemp -d)"
   mkdir -p "$WORKDIR/public"
   cp src/index.js "$WORKDIR/public/_worker.js"
   printf '{"version":1,"include":["/api/*"],"exclude":[]}\n' > "$WORKDIR/public/_routes.json"
   printf '<!doctype html><title>KumoRoute Stats</title>ok\n' > "$WORKDIR/public/index.html"
   # copy the [vars]/[[d1_databases]] fields from the workflow into $WORKDIR/wrangler.toml
   cd "$WORKDIR"
   npx wrangler pages deploy public --project-name=kumoroute-stats-api --branch=main --commit-dirty=true --force
   ```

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
