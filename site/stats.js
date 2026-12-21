"use strict";
// Anonymous site counters (visits, online sessions, download clicks).
// Loaded after stats-config.js; when KUMOROUTE_STATS_API is empty the script
// stays completely idle and sends no requests.

(() => {
  const API = String(window.KUMOROUTE_STATS_API || "").replace(/\/+$/, "");
  if (!API) return;
  if (navigator.doNotTrack === "1" || navigator.globalPrivacyControl === true) return;

  const lang = String(document.documentElement.lang || "en").toLowerCase();
  const LABELS = lang.startsWith("zh-hans") || lang.startsWith("zh-cn")
    ? { visits: "总访问", today: "今日", online: "在线", downloads: "下载", installs: "安装" }
    : lang.startsWith("zh")
      ? { visits: "總訪問", today: "今日", online: "在線", downloads: "下載", installs: "安裝" }
      : { visits: "Visits", today: "Today", online: "Online", downloads: "Downloads", installs: "Installs" };

  const PLATFORMS = {
    "win-setup": "win-setup",
    "download-btn": "win-setup",
    "win-zip": "win-zip",
    "linux-appimage": "linux-appimage",
    "linux-deb": "linux-deb",
    "mac-dmg": "mac-dmg",
  };
  const FILES = {
    "KumoRoute-win-x64-setup.exe": "win-setup",
    "KumoRoute-win-x64.zip": "win-zip",
    "KumoRoute-Linux-x86_64.AppImage": "linux-appimage",
    "KumoRoute-linux-x86_64.AppImage": "linux-appimage",
    "KumoRoute-linux-amd64.deb": "linux-deb",
    "KumoRoute-macos-universal.dmg": "mac-dmg",
  };

  function makeId(prefix) {
    let random = "";
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      random = window.crypto.randomUUID().replace(/-/g, "");
    } else if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      random = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    } else {
      random = Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
    return `${prefix}_${random.slice(0, 32)}`;
  }

  function storedId(storage, key, prefix) {
    try {
      if (storage) {
        const existing = storage.getItem(key);
        if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
        const created = makeId(prefix);
        storage.setItem(key, created);
        return created;
      }
    } catch (_) { /* storage blocked */ }
    return makeId(prefix);
  }

  function safeStorage(name) {
    try {
      return window[name] || null;
    } catch (_) {
      return null;
    }
  }

  const visitor = storedId(safeStorage("localStorage"), "kumoroute_stats_visitor", "visitor");
  const session = storedId(safeStorage("sessionStorage"), "kumoroute_stats_session", "session");

  function postJson(path, payload, keepalive) {
    return fetch(API + path, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(payload),
      keepalive: Boolean(keepalive),
    }).catch(() => null);
  }

  function beacon(path, payload) {
    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([JSON.stringify(payload)], { type: "text/plain;charset=UTF-8" });
        if (navigator.sendBeacon(API + path, blob)) return;
      }
    } catch (_) { /* fall through to fetch */ }
    postJson(path, payload, true);
  }

  function formatNumber(value) {
    const number = Number(value) || 0;
    try {
      return number.toLocaleString(lang);
    } catch (_) {
      return String(number);
    }
  }

  function renderStats(stats) {
    const container = document.getElementById("site-stats");
    if (!container || !stats || !stats.ok) return;
    const downloads = Number(stats.github_downloads_total) > 0
      ? Number(stats.github_downloads_total)
      : Number(stats.downloads_total) || 0;
    const items = [
      [LABELS.visits, stats.visits_total],
      [LABELS.today, stats.visits_today],
      [LABELS.online, stats.online],
      [LABELS.downloads, downloads],
    ];
    if (Number(stats.installs_total) > 0) items.push([LABELS.installs, stats.installs_total]);
    container.replaceChildren(
      ...items.map(([label, value]) => {
        const span = document.createElement("span");
        const strong = document.createElement("b");
        strong.textContent = formatNumber(value);
        span.append(label + " ", strong);
        return span;
      })
    );
    container.hidden = false;
  }

  let statsInFlight = false;
  function refreshStats() {
    if (statsInFlight || document.hidden) return;
    if (!document.getElementById("site-stats")) return;
    statsInFlight = true;
    fetch(API + "/api/stats", { mode: "cors", credentials: "omit", cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then(renderStats)
      .catch(() => {})
      .finally(() => { statsInFlight = false; });
  }

  let heartbeatInFlight = false;
  function sendHeartbeat() {
    if (heartbeatInFlight || document.hidden) return;
    heartbeatInFlight = true;
    postJson("/api/heartbeat", { session }, false).finally(() => { heartbeatInFlight = false; });
  }

  postJson(
    "/api/visit",
    { visitor, path: location.pathname, lang: document.documentElement.lang || "" },
    true
  );
  sendHeartbeat();
  refreshStats();

  window.setInterval(() => {
    if (document.hidden) return;
    sendHeartbeat();
    refreshStats();
  }, 30000);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    sendHeartbeat();
    refreshStats();
  });

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const anchor = target.closest("a[href]");
    if (!anchor) return;
    const dataKey = String(anchor.getAttribute("data-dl") || "").trim();
    let platform = PLATFORMS[dataKey] || "";
    if (!platform) {
      const href = String(anchor.getAttribute("href") || "").split(/[?#]/)[0];
      const file = href.slice(href.lastIndexOf("/") + 1);
      platform = FILES[file] || "";
    }
    if (!platform) return;
    beacon("/api/download", { platform });
  }, true);
})();
