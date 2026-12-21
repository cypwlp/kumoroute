const SCHEMA_STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS visitors (day TEXT NOT NULL, visitor TEXT NOT NULL, PRIMARY KEY (day, visitor))",
  "CREATE TABLE IF NOT EXISTS online_sessions (session TEXT PRIMARY KEY, last_seen INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_online_sessions_last_seen ON online_sessions (last_seen)",
  "CREATE TABLE IF NOT EXISTS installs (install_id TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, version TEXT NOT NULL DEFAULT '', platform TEXT NOT NULL DEFAULT '')",
];

export const DOWNLOAD_PLATFORMS = ["win-setup", "win-zip", "linux-appimage", "linux-deb", "mac-dmg"];

const ASSET_PLATFORMS = {
  "KumoRoute-win-x64-setup.exe": "win-setup",
  "KumoRoute-win-x64.zip": "win-zip",
  "KumoRoute-linux-x86_64.AppImage": "linux-appimage",
  "KumoRoute-linux-amd64.deb": "linux-deb",
  "KumoRoute-macos-universal.dmg": "mac-dmg",
};

const ONLINE_WINDOW_SECONDS = 75;
const ONLINE_RETENTION_SECONDS = 120;
const INSTALL_ACTIVE_WINDOW_SECONDS = 30 * 24 * 3600;
const GITHUB_SYNC_INTERVAL_SECONDS = 6 * 3600;
const VISITOR_RETENTION_DAYS = 30;
const TIMEZONE_OFFSET_SECONDS = 8 * 3600;
const MAX_BODY_BYTES = 4096;
const TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

const schemaReady = new WeakMap();

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function parseOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  const allowed = parseOrigins(env);
  if (!allowed.includes(origin) && !allowed.includes("*")) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const allowed = parseOrigins(env);
  return allowed.includes(origin) || allowed.includes("*");
}

async function ensureSchema(env) {
  const db = env.STATS_DB;
  if (!db) throw new Error("STATS_DB binding is not configured");
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = Promise.resolve()
      .then(() => db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql))))
      .catch((error) => {
        schemaReady.delete(db);
        throw error;
      });
    schemaReady.set(db, ready);
  }
  await ready;
}

function dayKey(nowSeconds) {
  return new Date((nowSeconds + TIMEZONE_OFFSET_SECONDS) * 1000).toISOString().slice(0, 10);
}

function cleanToken(value) {
  return typeof value === "string" && TOKEN_RE.test(value) ? value : "";
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function counterUpsert(db, key, amount = 1) {
  return db
    .prepare(
      "INSERT INTO counters (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = value + excluded.value"
    )
    .bind(key, amount);
}

function counterSet(db, key, value) {
  return db
    .prepare(
      "INSERT INTO counters (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .bind(key, value);
}

async function readJson(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) return null;
  let text;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (!text || text.length > MAX_BODY_BYTES) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

async function handleVisit(request, env, headers, now) {
  const body = await readJson(request);
  if (!body) return jsonResponse({ ok: false, error: "invalid body" }, 400, headers);
  const db = env.STATS_DB;
  const today = dayKey(now);
  const visitor = cleanToken(body.visitor);
  const statements = [
    counterUpsert(db, "visit:total"),
    counterUpsert(db, `visit:${today}`),
  ];
  if (visitor) {
    const inserted = await db
      .prepare("INSERT OR IGNORE INTO visitors (day, visitor) VALUES (?, ?)")
      .bind(today, visitor)
      .run();
    if (inserted && inserted.meta && Number(inserted.meta.changes) > 0) {
      statements.push(counterUpsert(db, "visitor:total"));
      statements.push(counterUpsert(db, `visitor:${today}`));
    }
  }
  statements.push(
    db
      .prepare("DELETE FROM visitors WHERE day < ?")
      .bind(dayKey(now - VISITOR_RETENTION_DAYS * 86400))
  );
  await db.batch(statements);
  return jsonResponse({ ok: true }, 200, headers);
}

async function handleHeartbeat(request, env, headers, now) {
  const body = await readJson(request);
  if (!body) return jsonResponse({ ok: false, error: "invalid body" }, 400, headers);
  const session = cleanToken(body.session);
  if (!session) return jsonResponse({ ok: false, error: "invalid session" }, 400, headers);
  const db = env.STATS_DB;
  await db.batch([
    db
      .prepare(
        "INSERT INTO online_sessions (session, last_seen) VALUES (?, ?) " +
          "ON CONFLICT(session) DO UPDATE SET last_seen = excluded.last_seen"
      )
      .bind(session, now),
    db
      .prepare("DELETE FROM online_sessions WHERE last_seen < ?")
      .bind(now - ONLINE_RETENTION_SECONDS),
  ]);
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM online_sessions WHERE last_seen >= ?")
    .bind(now - ONLINE_WINDOW_SECONDS)
    .first();
  return jsonResponse({ ok: true, online: Number(row?.count || 0) }, 200, headers);
}

async function handleDownload(request, env, headers) {
  const body = await readJson(request);
  const platform = typeof body?.platform === "string" ? body.platform : "";
  if (!DOWNLOAD_PLATFORMS.includes(platform)) {
    return jsonResponse({ ok: false, error: "invalid platform" }, 400, headers);
  }
  const db = env.STATS_DB;
  await db.batch([
    counterUpsert(db, "download:total"),
    counterUpsert(db, `download:${platform}`),
  ]);
  return jsonResponse({ ok: true }, 200, headers);
}

async function handleInstall(request, env, headers, now) {
  const body = await readJson(request);
  if (!body) return jsonResponse({ ok: false, error: "invalid body" }, 400, headers);
  const installId = cleanToken(body.installId);
  if (!installId) return jsonResponse({ ok: false, error: "invalid installId" }, 400, headers);
  const version = cleanText(body.version, 32);
  const platform = cleanText(body.platform, 32);
  const db = env.STATS_DB;
  const inserted = await db
    .prepare(
      "INSERT OR IGNORE INTO installs (install_id, first_seen, last_seen, version, platform) " +
        "VALUES (?, ?, ?, ?, ?)"
    )
    .bind(installId, now, now, version, platform)
    .run();
  const statements = [
    db
      .prepare("UPDATE installs SET last_seen = ?, version = ?, platform = ? WHERE install_id = ?")
      .bind(now, version, platform, installId),
  ];
  if (inserted && inserted.meta && Number(inserted.meta.changes) > 0) {
    statements.push(counterUpsert(db, "install:total"));
  }
  await db.batch(statements);
  return jsonResponse({ ok: true }, 200, headers);
}

async function fetchShieldsDownloads(repo) {
  const totals = Object.fromEntries(DOWNLOAD_PLATFORMS.map((platform) => [platform, 0]));
  await Promise.all(
    Object.entries(ASSET_PLATFORMS).map(async ([assetName, platform]) => {
      const url = `https://img.shields.io/github/downloads/${repo}/${encodeURIComponent(assetName)}.json`;
      const response = await fetch(url, {
        headers: { "User-Agent": "KumoRouteStats/1.0", Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`Shields API returned HTTP ${response.status}`);
      const data = await response.json();
      const text = String(data?.message || data?.value || "");
      const match = /^(\d[\d,]*)/.exec(text);
      if (!match) throw new Error("invalid Shields payload");
      totals[platform] = Number(match[1].replace(/,/g, "")) || 0;
    })
  );
  return totals;
}

export async function refreshGithubDownloads(env, now = Math.floor(Date.now() / 1000)) {
  await ensureSchema(env);
  const repo = String(env.GITHUB_REPO || "cypwlp/kumoroute");
  await counterSet(env.STATS_DB, "github:sync_attempt", now).run();
  const totals = Object.fromEntries(DOWNLOAD_PLATFORMS.map((platform) => [platform, 0]));
  let total = 0;
  let usedFallback = false;
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
      headers: {
        "User-Agent": "KumoRouteStats/1.0",
        Accept: "application/vnd.github+json",
      },
    });
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new Error("invalid GitHub releases payload");
    for (const release of releases) {
      const assets = Array.isArray(release?.assets) ? release.assets : [];
      for (const asset of assets) {
        const platform = ASSET_PLATFORMS[asset?.name];
        if (!platform) continue;
        const count = Math.max(0, Number(asset.download_count) || 0);
        totals[platform] += count;
        total += count;
      }
    }
  } catch (apiError) {
    // GitHub's unauthenticated API is rate-limited on shared Cloudflare egress IPs.
    // Shields.io mirrors the same per-asset counters and is much more forgiving.
    usedFallback = true;
    const fallbackTotals = await fetchShieldsDownloads(repo);
    for (const platform of DOWNLOAD_PLATFORMS) {
      totals[platform] = fallbackTotals[platform] || 0;
      total += totals[platform];
    }
    console.warn("GitHub API unavailable, used shields.io fallback:", apiError?.message || apiError);
  }
  const db = env.STATS_DB;
  const statements = DOWNLOAD_PLATFORMS.map((platform) =>
    counterSet(db, `github:download:${platform}`, totals[platform])
  );
  statements.push(counterSet(db, "github:download:total", total));
  statements.push(counterSet(db, "github:synced_at", now));
  await db.batch(statements);
  return { total, platforms: totals, usedFallback };
}

async function handleStats(request, env, ctx, headers, now) {
  const db = env.STATS_DB;
  const syncRows = await db
    .prepare("SELECT key, value FROM counters WHERE key IN ('github:synced_at', 'github:sync_attempt')")
    .all();
  let syncedAt = 0;
  let attemptAt = 0;
  for (const row of syncRows.results || []) {
    if (row.key === "github:synced_at") syncedAt = Number(row.value) || 0;
    if (row.key === "github:sync_attempt") attemptAt = Number(row.value) || 0;
  }
  const lastSyncActivity = Math.max(syncedAt, attemptAt);
  if (env.GITHUB_REPO && now - lastSyncActivity >= GITHUB_SYNC_INTERVAL_SECONDS) {
    const refresh = refreshGithubDownloads(env, now)
      .then(() => {
        syncedAt = now;
      })
      .catch((error) => {
        console.error("GitHub download sync failed", error);
      });
    if (!lastSyncActivity || !ctx || typeof ctx.waitUntil !== "function") await refresh;
    else ctx.waitUntil(refresh);
  }

  const rows = await db.prepare("SELECT key, value FROM counters").all();
  const counters = {};
  for (const row of rows.results || []) counters[row.key] = Number(row.value) || 0;
  const onlineRow = await db
    .prepare("SELECT COUNT(*) AS count FROM online_sessions WHERE last_seen >= ?")
    .bind(now - ONLINE_WINDOW_SECONDS)
    .first();
  const installsRow = await db
    .prepare("SELECT COUNT(*) AS count FROM installs WHERE last_seen >= ?")
    .bind(now - INSTALL_ACTIVE_WINDOW_SECONDS)
    .first();
  const today = dayKey(now);
  const downloads = {};
  const githubDownloads = {};
  for (const platform of DOWNLOAD_PLATFORMS) {
    downloads[platform] = counters[`download:${platform}`] || 0;
    githubDownloads[platform] = counters[`github:download:${platform}`] || 0;
  }
  return jsonResponse(
    {
      ok: true,
      visits_total: counters["visit:total"] || 0,
      visits_today: counters[`visit:${today}`] || 0,
      visitors_total: counters["visitor:total"] || 0,
      visitors_today: counters[`visitor:${today}`] || 0,
      online: Number(onlineRow?.count || 0),
      downloads_total: counters["download:total"] || 0,
      downloads_by_platform: downloads,
      github_downloads_total: counters["github:download:total"] || 0,
      github_downloads_by_platform: githubDownloads,
      github_synced_at: syncedAt || null,
      installs_total: counters["install:total"] || 0,
      active_installs: Number(installsRow?.count || 0),
      generated_at: now,
    },
    200,
    headers
  );
}

const ROUTES = {
  "/api/visit": "POST",
  "/api/heartbeat": "POST",
  "/api/download": "POST",
  "/api/install": "POST",
  "/api/stats": "GET",
};

async function routeRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const headers = corsHeaders(request, env);
  const now = Math.floor(Date.now() / 1000);

  if (request.method === "OPTIONS") {
    if (!originAllowed(request, env)) {
      return jsonResponse({ ok: false, error: "origin not allowed" }, 403);
    }
    return new Response(null, { status: 204, headers });
  }
  if (path === "/" && request.method === "GET") {
    return jsonResponse({ ok: true, service: "kumoroute-stats" }, 200, headers);
  }
  if (path === "/api/health" && request.method === "GET") {
    return jsonResponse({ ok: true }, 200, headers);
  }
  const method = ROUTES[path];
  if (!method) return jsonResponse({ ok: false, error: "not found" }, 404, headers);
  if (request.method !== method) {
    return jsonResponse({ ok: false, error: "method not allowed" }, 405, {
      ...headers,
      Allow: method,
    });
  }
  if (!originAllowed(request, env)) {
    return jsonResponse({ ok: false, error: "origin not allowed" }, 403);
  }
  if (!env.STATS_DB) {
    return jsonResponse({ ok: false, error: "stats storage is not configured" }, 503, headers);
  }
  await ensureSchema(env);

  switch (path) {
    case "/api/visit":
      return handleVisit(request, env, headers, now);
    case "/api/heartbeat":
      return handleHeartbeat(request, env, headers, now);
    case "/api/download":
      return handleDownload(request, env, headers);
    case "/api/install":
      return handleInstall(request, env, headers, now);
    case "/api/stats":
      return handleStats(request, env, ctx, headers, now);
    default:
      return jsonResponse({ ok: false, error: "not found" }, 404, headers);
  }
}

export async function handleRequest(request, env, ctx = null) {
  try {
    return await routeRequest(request, env, ctx);
  } catch (error) {
    console.error("stats worker request failed", error);
    return jsonResponse({ ok: false, error: "internal error" }, 500, corsHeaders(request, env || {}));
  }
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
  async scheduled(_event, env) {
    try {
      await ensureSchema(env);
      await refreshGithubDownloads(env);
    } catch (error) {
      console.error("stats worker scheduled sync failed", error);
    }
  },
};
