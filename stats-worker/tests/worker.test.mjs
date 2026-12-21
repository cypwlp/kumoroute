import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import worker, { refreshGithubDownloads } from "../src/index.js";

class FakeStatement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new FakeStatement(this.sqlite, this.sql, params.map((value) => (value === undefined ? null : value)));
  }

  run() {
    const info = this.sqlite.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
      results: [],
    };
  }

  all() {
    const rows = this.sqlite.prepare(this.sql).all(...this.params);
    return { success: true, meta: { changes: 0 }, results: rows.map((row) => ({ ...row })) };
  }

  first() {
    const row = this.sqlite.prepare(this.sql).get(...this.params);
    return row ? { ...row } : null;
  }
}

function createEnv(options = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    sqlite,
    exec(sql) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    prepare(sql) {
      return new FakeStatement(sqlite, sql);
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(statement.run());
      return results;
    },
  };
  const env = {
    STATS_DB: db,
    ALLOWED_ORIGINS: "https://cypwlp.github.io,http://localhost:8000",
  };
  if (options.githubRepo) env.GITHUB_REPO = options.githubRepo;
  return env;
}

async function api(env, path, { method = "GET", body, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  let requestBody;
  if (body !== undefined) {
    requestHeaders["content-type"] = "text/plain;charset=UTF-8";
    requestBody = JSON.stringify(body);
  }
  const request = new Request(`https://stats.example.test${path}`, {
    method,
    headers: requestHeaders,
    body: requestBody,
  });
  const ctx = {
    promises: [],
    waitUntil(promise) {
      this.promises.push(promise);
    },
  };
  const response = await worker.fetch(request, env, ctx);
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  await Promise.allSettled(ctx.promises);
  return { response, json, headers: response.headers };
}

test("records visits and unique visitors per day", async () => {
  const env = createEnv();
  const visitorA = "visitor_aaaaaaaaaaaa";
  const visitorB = "visitor_bbbbbbbbbbbb";

  await api(env, "/api/visit", { method: "POST", body: { visitor: visitorA } });
  let stats = await api(env, "/api/stats");
  assert.equal(stats.response.status, 200);
  assert.equal(stats.json.visits_total, 1);
  assert.equal(stats.json.visits_today, 1);
  assert.equal(stats.json.visitors_total, 1);
  assert.equal(stats.json.visitors_today, 1);

  await api(env, "/api/visit", { method: "POST", body: { visitor: visitorA } });
  await api(env, "/api/visit", { method: "POST", body: { visitor: visitorB } });
  stats = await api(env, "/api/stats");
  assert.equal(stats.json.visits_total, 3);
  assert.equal(stats.json.visits_today, 3);
  assert.equal(stats.json.visitors_total, 2);
  assert.equal(stats.json.visitors_today, 2);

  const invalid = await api(env, "/api/visit", { method: "POST", body: { visitor: "bad id!" } });
  assert.equal(invalid.response.status, 200);
  stats = await api(env, "/api/stats");
  assert.equal(stats.json.visits_total, 4);
  assert.equal(stats.json.visitors_total, 2);
});

test("tracks online sessions and removes stale heartbeats", async () => {
  const env = createEnv();
  const first = await api(env, "/api/heartbeat", {
    method: "POST",
    body: { session: "session_aaaaaaaaaaaa" },
  });
  assert.equal(first.response.status, 200);
  assert.equal(first.json.online, 1);

  await api(env, "/api/heartbeat", { method: "POST", body: { session: "session_bbbbbbbbbbbb" } });
  await api(env, "/api/heartbeat", { method: "POST", body: { session: "session_aaaaaaaaaaaa" } });
  let stats = await api(env, "/api/stats");
  assert.equal(stats.json.online, 2);

  env.STATS_DB.sqlite
    .prepare("INSERT INTO online_sessions (session, last_seen) VALUES (?, ?)")
    .run("session_stale_old", Math.floor(Date.now() / 1000) - 5000);
  stats = await api(env, "/api/stats");
  assert.equal(stats.json.online, 2);

  await api(env, "/api/heartbeat", { method: "POST", body: { session: "session_cccccccccccc" } });
  const stale = env.STATS_DB.sqlite
    .prepare("SELECT COUNT(*) AS count FROM online_sessions WHERE session = ?")
    .get("session_stale_old");
  assert.equal(stale.count, 0);

  const missing = await api(env, "/api/heartbeat", { method: "POST", body: {} });
  assert.equal(missing.response.status, 400);
});

test("counts download clicks by platform and rejects unknown platforms", async () => {
  const env = createEnv();
  const first = await api(env, "/api/download", { method: "POST", body: { platform: "win-setup" } });
  assert.equal(first.response.status, 200);
  await api(env, "/api/download", { method: "POST", body: { platform: "win-setup" } });
  await api(env, "/api/download", { method: "POST", body: { platform: "mac-dmg" } });

  let stats = await api(env, "/api/stats");
  assert.equal(stats.json.downloads_total, 3);
  assert.equal(stats.json.downloads_by_platform["win-setup"], 2);
  assert.equal(stats.json.downloads_by_platform["mac-dmg"], 1);
  assert.equal(stats.json.downloads_by_platform["linux-deb"], 0);

  const rejected = await api(env, "/api/download", { method: "POST", body: { platform: "unknown" } });
  assert.equal(rejected.response.status, 400);
  stats = await api(env, "/api/stats");
  assert.equal(stats.json.downloads_total, 3);
});

test("tracks install reports idempotently", async () => {
  const env = createEnv();
  const payload = { installId: "install_12345678", version: "0.8.13", platform: "windows" };
  const first = await api(env, "/api/install", { method: "POST", body: payload });
  assert.equal(first.response.status, 200);
  await api(env, "/api/install", {
    method: "POST",
    body: { ...payload, version: "0.8.14", platform: "linux" },
  });
  const stats = await api(env, "/api/stats");
  assert.equal(stats.json.installs_total, 1);
  assert.equal(stats.json.active_installs, 1);
  const row = env.STATS_DB.sqlite.prepare("SELECT version, platform FROM installs").get();
  assert.equal(row.version, "0.8.14");
  assert.equal(row.platform, "linux");

  const invalid = await api(env, "/api/install", { method: "POST", body: { version: "0.8.13" } });
  assert.equal(invalid.response.status, 400);
});

test("enforces the origin allowlist and answers CORS preflight", async () => {
  const env = createEnv();
  const allowedOrigin = "https://cypwlp.github.io";

  const allowed = await api(env, "/api/visit", {
    method: "POST",
    body: { visitor: "visitor_aaaaaaaaaaaa" },
    headers: { origin: allowedOrigin },
  });
  assert.equal(allowed.response.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), allowedOrigin);

  const stats = await api(env, "/api/stats", { headers: { origin: allowedOrigin } });
  assert.equal(stats.headers.get("access-control-allow-origin"), allowedOrigin);

  const blocked = await api(env, "/api/visit", {
    method: "POST",
    body: { visitor: "visitor_bbbbbbbbbbbb" },
    headers: { origin: "https://evil.example" },
  });
  assert.equal(blocked.response.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);

  const preflight = await api(env, "/api/visit", {
    method: "OPTIONS",
    headers: { origin: allowedOrigin },
  });
  assert.equal(preflight.response.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);

  const blockedPreflight = await api(env, "/api/visit", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(blockedPreflight.response.status, 403);
});

test("syncs GitHub release download counts", async () => {
  const env = createEnv({ githubRepo: "cypwlp/kumoroute" });
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(
      JSON.stringify([
        {
          assets: [
            { name: "KumoRoute-win-x64-setup.exe", download_count: 12 },
            { name: "KumoRoute-win-x64.zip", download_count: 3 },
            { name: "KumoRoute-macos-universal.dmg", download_count: 4 },
            { name: "SHA256SUMS.txt", download_count: 999 },
          ],
        },
        {
          assets: [
            { name: "KumoRoute-win-x64-setup.exe", download_count: 5 },
            { name: "KumoRoute-linux-amd64.deb", download_count: 2 },
          ],
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const result = await refreshGithubDownloads(env, 1_800_000_000);
    assert.equal(result.total, 26);
    assert.deepEqual(result.platforms, {
      "win-setup": 17,
      "win-zip": 3,
      "linux-appimage": 0,
      "linux-deb": 2,
      "mac-dmg": 4,
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.github\.com\/repos\/cypwlp\/kumoroute\/releases/);

    const stats = await api(env, "/api/stats");
    assert.equal(stats.json.github_downloads_total, 26);
    assert.equal(stats.json.github_downloads_by_platform["win-setup"], 17);
    assert.equal(stats.json.github_downloads_by_platform["mac-dmg"], 4);
    assert.equal(stats.json.github_synced_at, 1_800_000_000);
    assert.equal(calls.length, 1);
    assert.equal(result.usedFallback, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back to shields.io when the GitHub API is rate limited", async () => {
  const env = createEnv({ githubRepo: "cypwlp/kumoroute" });
  const originalFetch = globalThis.fetch;
  const calls = [];
  const shieldsCounts = {
    "KumoRoute-win-x64-setup.exe": 118,
    "KumoRoute-win-x64.zip": 69,
    "KumoRoute-linux-x86_64.AppImage": 62,
    "KumoRoute-linux-amd64.deb": 59,
    "KumoRoute-macos-universal.dmg": 66,
  };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("https://api.github.com/")) {
      return new Response("rate limited", { status: 403 });
    }
    const asset = decodeURIComponent(String(url).split("/").pop().replace(/\.json$/, ""));
    assert.ok(asset in shieldsCounts, `unexpected shields asset: ${asset}`);
    return new Response(
      JSON.stringify({ message: `${shieldsCounts[asset]} [${asset}]` }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = await refreshGithubDownloads(env, 1_800_000_100);
    assert.equal(result.usedFallback, true);
    assert.equal(result.total, 374);
    assert.deepEqual(result.platforms, {
      "win-setup": 118,
      "win-zip": 69,
      "linux-appimage": 62,
      "linux-deb": 59,
      "mac-dmg": 66,
    });
    assert.equal(calls.length, 6);
    const stats = await api(env, "/api/stats");
    assert.equal(stats.json.github_downloads_total, 374);
    assert.equal(stats.json.github_downloads_by_platform["win-setup"], 118);
    assert.equal(stats.json.github_downloads_by_platform["linux-deb"], 59);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test("throttles failed GitHub sync attempts", async () => {
  const env = createEnv({ githubRepo: "cypwlp/kumoroute" });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("rate limited", { status: 403 });
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const first = await api(env, "/api/stats");
    assert.equal(first.response.status, 200);
    assert.equal(first.json.github_downloads_total, 0);
    const callsAfterFirst = calls;
    assert.ok(callsAfterFirst >= 1);
    const second = await api(env, "/api/stats");
    assert.equal(second.response.status, 200);
    assert.equal(calls, callsAfterFirst);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
});

test("reports missing storage and rejects unsupported methods", async () => {
  const missing = await api({}, "/api/stats");
  assert.equal(missing.response.status, 503);
  assert.equal(missing.json.ok, false);

  const env = createEnv();
  const wrongMethod = await api(env, "/api/stats", { method: "POST", body: {} });
  assert.equal(wrongMethod.response.status, 405);

  const notFound = await api(env, "/api/nope");
  assert.equal(notFound.response.status, 404);

  const health = await api(env, "/api/health");
  assert.equal(health.response.status, 200);
  assert.equal(health.json.ok, true);
});
