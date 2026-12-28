"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

let demo = false;
let state = null;
let groups = [];
let groupDelays = {};
let nodeDelayUpdated = {};
let lastAutoRetest = 0;
let page = "overview";
let prevTotals = null;
let sparkDown = [];
let sparkUp = [];
let toastTimer = null;
let pendingDelete = { id: null, timer: null };
let lastProxyRecovery = null;
let diagnosticsText = "";

const STATS_KEY = "kumoroute.stats.v1";
const PREFS_KEY = "kumoroute.preferences.v1";
const PROXY_STRATEGY_KEY = "kumoroute.proxy-strategies.v1";
const STATS_KEEP_DAYS = 35;
const MAX_EVENTS = 100;
let usageData = loadUsageData();
let prefs = loadPreferences();
let latestUpdate = null;
let updateState = null;
let updateDownloading = false;
let updateFailureNotified = false;
let sessionStartedAt = Date.now();
let peakConnections = 0;
let peakDownSpeed = 0;
let peakUpSpeed = 0;
let statsDirty = false;
let lastStatsSave = 0;
let lastSeenCoreRunning = null;
let lastSeenSysProxy = null;
let proxyOnSince = null;
let connectionSnapshots = new Map();
let knownGroupNames = new Set();
let proxyGroupIndex = 0;
let proxySearch = "";
let proxyFilter = "all";
let logSearch = "";
let logOnlyProblems = false;
const LOG_PROBLEM_RE = /error|fail|warn|失敗|錯誤|逾時|超时/i;
const LOG_ERROR_RE = /error|fail|失敗|錯誤|逾時|超时/i;
const LOG_WARN_RE = /warn/i;
let cachedLogLines = null;
let lastLogHtml = null;
let lastStatsHeavyRender = 0;
let proxyNodeLimit = 240;
let proxyStrategies = loadProxyStrategies();
let proxyFixedNodes = loadProxyFixedNodes();
let groupTestState = null;
let proxyStrategyApplying = false;
let clearStatsPending = false;
let clearStatsTimer = null;
let vpnData = null;
let vpnRefreshing = false;
let vpnRefreshQueued = false;
let vpnPending = new Map();
let vpnCredSubmitting = false;
let vpnAdvancedBusy = false;
let vpnRefreshTimer = null;
let pendingVpnCredential = null;
let pendingVpnProfile = null;
let networkModeBusy = false;
let lastHiddenLiveTick = 0;
let lastHiddenStateSync = 0;
let lastLiveNonViewTick = 0;
let stateRefreshSeq = 0;
let lastStateSignature = "";
let liveBusy = false;
let groupsBusy = false;
let logsBusy = false;

/* ---------- helpers ---------- */

function setText(selector, value) {
  const el = $(selector);
  if (!el) return;
  const text = String(value);
  const translated = window.KumoI18n ? window.KumoI18n.translate(text) : text;
  if (el.textContent !== translated && el.textContent !== text) el.textContent = text;
}

function fmtBytes(n, perSec) {
  n = Number(n) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  const v = i === 0 ? Math.round(n) : n >= 100 ? n.toFixed(0) : n.toFixed(1);
  return v + " " + units[i] + (perSec ? "/s" : "");
}

function localDayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function loadProxyStrategies() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROXY_STRATEGY_KEY + ".modes") || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (e) { return {}; }
}

function loadProxyFixedNodes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROXY_STRATEGY_KEY + ".fixed") || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (e) { return {}; }
}

function saveProxyStrategy() {
  try {
    localStorage.setItem(PROXY_STRATEGY_KEY + ".modes", JSON.stringify(proxyStrategies));
    localStorage.setItem(PROXY_STRATEGY_KEY + ".fixed", JSON.stringify(proxyFixedNodes));
  } catch (e) { /* storage may be unavailable */ }
}

function loadPreferences() {
  const defaults = { autoUpdateCheck: true, lastUpdateCheck: 0, lastUpdateAttempt: 0, lastUpdatePromptVersion: "", theme: "system", fontSize: "normal", language: "system" };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      autoUpdateCheck: parsed.autoUpdateCheck !== false,
      lastUpdateCheck: Number(parsed.lastUpdateCheck || 0),
      lastUpdateAttempt: Number(parsed.lastUpdateAttempt || 0),
      lastUpdatePromptVersion: typeof parsed.lastUpdatePromptVersion === "string" ? parsed.lastUpdatePromptVersion : "",
      theme: ["system", "dark", "light", "contrast"].includes(parsed.theme) ? parsed.theme : "system",
      fontSize: ["small", "normal", "large"].includes(parsed.fontSize) ? parsed.fontSize : "normal",
      language: ["system", "zh-Hant", "zh-Hans", "en"].includes(parsed.language) ? parsed.language : "system",
    };
  } catch (e) {
    return defaults;
  }
}

function savePreferences() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* ignore */ }
}

function tr(text) {
  return window.KumoI18n ? window.KumoI18n.translate(text) : text;
}

function applyTheme(theme) {
  const value = ["system", "dark", "light", "contrast"].includes(theme) ? theme : "system";
  document.documentElement.dataset.theme = value;
  document.documentElement.style.colorScheme =
    value === "light" ? "light" : value === "system" ? "light dark" : "dark";
}

function applyFontSize(size) {
  const value = ["small", "normal", "large"].includes(size) ? size : "normal";
  document.documentElement.dataset.fontSize = value;
}

function applyLanguage(language) {
  if (!window.KumoI18n) return;
  const value = window.KumoI18n.setLanguage(language);
  document.documentElement.lang = value;
}

function currentLocale() {
  const lang = window.KumoI18n ? window.KumoI18n.language : "zh-Hant";
  return lang === "en" ? "en-US" : lang === "zh-Hans" ? "zh-CN" : "zh-TW";
}

function isLightTheme() {
  const value = document.documentElement.dataset.theme || "system";
  return value === "light" || (value === "system" && window.matchMedia("(prefers-color-scheme: light)").matches);
}

function chartPalette() {
  return isLightTheme() ? {
    grid: "rgba(29, 41, 57, 0.10)",
    axis: "#68778e",
    value: "#40516a",
    down: "rgba(82, 139, 226, 0.92)",
    up: "rgba(28, 164, 112, 0.90)",
    sparkDown: "#4f8fe5",
    sparkUp: "#16a66f",
    sparkFill: "rgba(79, 143, 229, 0.24)",
    sparkFillEnd: "rgba(79, 143, 229, 0)",
  } : {
    grid: "rgba(255, 255, 255, 0.055)",
    axis: "rgba(139, 149, 167, 0.95)",
    value: "rgba(232, 237, 246, 0.80)",
    down: "rgba(110, 168, 255, 0.90)",
    up: "rgba(61, 220, 151, 0.88)",
    sparkDown: "#6ea8ff",
    sparkUp: "rgba(61, 220, 151, 0.90)",
    sparkFill: "rgba(110, 168, 255, 0.28)",
    sparkFillEnd: "rgba(110, 168, 255, 0)",
  };
}

function redrawCharts() {
  drawSpark();
  if (page === "stats") drawStatsChart();
}

function updateInstallModeLabel(mode) {
  return mode === "portable" ? "ZIP 免安裝版" : "Windows 安裝版";
}

function renderUpdateUi() {
  if (!$("#update-current")) return;
  const mode = latestUpdate?.install_mode || updateState?.install_mode || "installed";
  $("#update-current").textContent = "v" + (latestUpdate?.current || (state ? state.app_version : "—"));
  $("#update-install-mode").textContent = updateInstallModeLabel(mode);
  $("#sw-auto-update").checked = prefs.autoUpdateCheck !== false;
  const latest = latestUpdate?.latest ? "v" + latestUpdate.latest : "尚未檢查";
  $("#update-latest").textContent = latest;
  const hasUpdate = !!(latestUpdate && latestUpdate.update_available);
  const asset = latestUpdate?.asset || null;
  const isZip = !!(asset?.filename || "").toLowerCase().endsWith(".zip");
  $("#btn-open-update").disabled = !(hasUpdate && latestUpdate.url) || updateDownloading;
  $("#btn-install-update").disabled = !(hasUpdate && asset?.download_url && asset?.sha256_url) || updateDownloading;
  $("#btn-install-update").textContent = hasUpdate
    ? (isZip ? "下載 ZIP 更新" : "立即更新（" + (asset?.size_mb || 0) + " MB）")
    : "立即更新";
  if (hasUpdate) {
    $("#update-status").textContent = isZip ? "可下載 ZIP 免安裝更新。" : "可下載並啟動安裝程式。";
  } else if (latestUpdate && latestUpdate.latest) {
    $("#update-status").textContent = "目前已是最新版本。";
  } else {
    $("#update-status").textContent = "可手動下載並安裝新版本；應用程式不會在背景自動執行安裝檔。";
  }
  renderUpdateBackupState();
}

function closeUpdatePrompt() {
  const modal = $("#update-modal");
  if (modal) modal.classList.add("hidden");
}

function openUpdatePage() {
  const url = latestUpdate && latestUpdate.url;
  if (!url) return;
  if (demo) window.open(url, "_blank");
  else api("open_url", url);
}

function maybeShowUpdatePrompt(update) {
  if (!update || !update.update_available) return false;
  const latest = String(update.latest || "").trim();
  const modal = $("#update-modal");
  if (!latest || !modal || prefs.lastUpdatePromptVersion === latest) return false;
  prefs.lastUpdatePromptVersion = latest;
  savePreferences();
  $("#update-modal-current").textContent = "v" + (update.current || (state ? state.app_version : "—"));
  $("#update-modal-latest").textContent = "v" + latest;
  const asset = update.asset || null;
  const size = asset && asset.size_mb ? ` · ${asset.size_mb} MB` : "";
  $("#update-modal-size").textContent = size;
  $("#update-modal-mode").textContent = updateInstallModeLabel(update.install_mode || updateState?.install_mode || "installed");
  const notes = String(update.notes || "").trim().slice(0, 1200);
  const notesEl = $("#update-modal-notes");
  if (notesEl) {
    notesEl.textContent = notes;
    notesEl.classList.toggle("hidden", !notes);
  }
  const updateNow = $("#btn-update-now");
  if (updateNow) {
    updateNow.disabled = !(asset && asset.download_url && asset.sha256_url);
    updateNow.textContent = (asset?.filename || "").toLowerCase().endsWith(".zip") ? "下載 ZIP 更新" : "立即更新";
  }
  setUpdateProgressUi({ active: false, phase: "idle", percent: 0 });
  modal.classList.remove("hidden");
  window.setTimeout(() => $("#btn-update-now")?.focus(), 0);
  return true;
}

function renderUpdateBackupState() {
  const panel = $("#update-backup-panel");
  if (!panel) return;
  const available = !!updateState?.backup_available;
  panel.classList.toggle("hidden", !available);
  if (!available) return;
  const failed = !!updateState.failed;
  const previous = updateState.previous_version ? "v" + updateState.previous_version : "上一版";
  $("#update-backup-title").textContent = failed ? "上次更新未完成" : "已保留上一版";
  $("#update-backup-detail").textContent = failed
    ? `目前仍是 v${updateState.current_version}；可按下方按鈕還原 ${previous}。`
    : `${previous} 的程式與核心已備份，可手動還原。`;
  $("#btn-rollback-update").disabled = updateDownloading;
  if (failed && !updateFailureNotified) {
    updateFailureNotified = true;
    toast("上次更新未完成，已保留上一版備份", "error");
  }
}

async function refreshUpdateState() {
  try {
    const res = demo ? await demoApi("get_update_state") : await api("get_update_state");
    if (res && res.ok) {
      updateState = res;
      renderUpdateUi();
    }
  } catch (e) { /* update state is optional until backend is ready */ }
}

function setUpdateProgressUi(status = {}) {
  const phase = String(status.phase || "idle");
  const active = !!status.active;
  const percent = Math.max(0, Math.min(100, Number(status.percent) || 0));
  const received = Number(status.received) || 0;
  const total = Number(status.total) || 0;
  const label = phase === "verifying" ? "驗證更新檔…" : phase === "complete" ? "下載完成" : phase === "error" ? "更新失敗" : phase === "cancelled" ? "已取消" : status.resumed ? "續傳中…" : "下載中…";
  const bytes = total ? `${fmtBytes(received)} / ${fmtBytes(total)}` : "";
  const fields = [
    ["#update-progress", "#update-progress-bar", "#update-progress-text", "#update-progress-bytes"],
    ["#update-modal-progress", "#update-modal-progress-bar", "#update-modal-progress-text", "#update-modal-progress-bytes"],
  ];
  for (const [panel, bar, text, bytesEl] of fields) {
    const p = $(panel);
    if (!p) continue;
    p.classList.toggle("hidden", !active && !["verifying", "complete", "error", "cancelled"].includes(phase));
    const b = $(bar);
    if (b) b.style.width = percent + "%";
    if ($(text)) $(text).textContent = `${label} ${percent}%`;
    if ($(bytesEl)) $(bytesEl).textContent = bytes;
  }
  updateDownloading = active;
  const promptButtons = ["#btn-update-now", "#btn-update-later", "#btn-update-view"].map((id) => $(id)).filter(Boolean);
  promptButtons.forEach((button) => { button.disabled = active; });
  const cancelButtons = ["#btn-cancel-update", "#btn-cancel-update-prompt"].map((id) => $(id)).filter(Boolean);
  cancelButtons.forEach((button) => { button.disabled = !active; });
  if (!active) renderUpdateUi();
}

async function cancelUpdateDownload() {
  if (!updateDownloading) return;
  try {
    const res = demo ? await demoApi("cancel_update_download") : await api("cancel_update_download");
    if (!res || !res.ok) toast((res && res.error) || "取消更新失敗", "error");
  } catch (e) { toast(String(e), "error"); }
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function downloadAndInstallUpdate() {
  const asset = latestUpdate && latestUpdate.asset;
  if (!asset || !asset.download_url) {
    openUpdatePage();
    return;
  }
  if (updateDownloading) return;
  updateDownloading = true;
  let lastStatus = null;
  setUpdateProgressUi({ active: true, phase: "verifying", percent: 0, received: 0, total: Number(asset.size) || 0 });
  const status = $("#update-status");
  if (status) status.textContent = "正在下載更新安裝檔…";
  try {
    const started = demo
      ? await demoApi("start_update_download", asset.download_url, asset.filename, asset.sha256_url || "")
      : await api("start_update_download", asset.download_url, asset.filename, asset.sha256_url || "");
    if (!started || !started.ok) {
      toast((started && started.error) || "無法開始下載更新", "error");
      return;
    }
    let result = null;
    while (true) {
      await wait(250);
      const poll = demo ? await demoApi("update_download_status") : await api("update_download_status");
      result = poll && poll.status ? poll.status : poll;
      if (!result) continue;
      lastStatus = result;
      setUpdateProgressUi(result);
      if (!result.active && result.phase === "complete") break;
      if (!result.active && (result.phase === "error" || result.phase === "cancelled")) {
        const keepHint = Number(result.received) > 0 && Number(result.total) > Number(result.received)
          ? "（已保留進度，下次會自動續傳）"
          : "";
        if (result.phase === "cancelled") toast("更新下載已取消" + keepHint, "ok");
        else toast((result.error || "下載更新失敗") + keepHint, "error");
        return;
      }
    }
    toast("更新已下載：", "ok", result.path);
    if (status) status.textContent = latestUpdate.install_mode === "portable" ? "更新 ZIP 已下載完成。" : "更新安裝檔已下載，將以原地覆蓋方式安裝，不需先卸載。";
    const confirmText = latestUpdate.install_mode === "portable"
      ? "更新 ZIP 已下載完成。是否立即套用並重新啟動 KumoRoute？"
      : "更新安裝檔已下載完成。將以原地覆蓋方式安裝，不需先卸載，完成後會自動重新啟動。\n是否立即更新？";
    if (confirm(tr(confirmText))) {
      const run = demo
        ? await demoApi("run_update_installer", result.path, latestUpdate.latest || "")
        : await api("run_update_installer", result.path, latestUpdate.latest || "");
      if (!run || !run.ok) toast((run && run.error) || "啟動更新安裝檔失敗", "error");
      else toast("正在啟動原地更新，完成後會自動重新啟動", "ok");
    }
  } catch (e) {
    if (status) status.textContent = String(e);
    toast(String(e), "error");
  } finally {
    updateDownloading = false;
    setUpdateProgressUi(lastStatus || { active: false, phase: "idle", percent: 0 });
    renderUpdateUi();
  }
}

async function checkForUpdates(manual = true) {
  if (demo) {
    const previewVersion = new URLSearchParams(location.search).get("preview-update");
    const previewMode = new URLSearchParams(location.search).get("preview-mode") === "portable" ? "portable" : "installed";
    const hasPreviewUpdate = !!previewVersion;
    latestUpdate = {
      ok: true,
      current: demoCfg.app_version,
      latest: previewVersion || demoCfg.app_version,
      update_available: hasPreviewUpdate,
      install_mode: previewMode,
      url: "https://github.com/cypwlp/kumoroute/releases",
      notes: hasPreviewUpdate ? "本次更新加入每個版本只提示一次的非強制更新視窗，並保留手動檢查與 SHA256 安全驗證。" : "",
      asset: hasPreviewUpdate ? {
        filename: previewMode === "portable" ? "KumoRoute-win-x64.zip" : "KumoRoute-win-x64-setup.exe",
        download_url: `https://github.com/cypwlp/kumoroute/releases/latest/download/${previewMode === "portable" ? "KumoRoute-win-x64.zip" : "KumoRoute-win-x64-setup.exe"}`,
        sha256_url: "https://github.com/cypwlp/kumoroute/releases/latest/download/SHA256SUMS.txt",
        size_mb: previewMode === "portable" ? 30.4 : 22.6,
      } : null,
    };
    renderUpdateUi();
    if (hasPreviewUpdate) maybeShowUpdatePrompt(latestUpdate);
    else if (manual) toast("目前已是最新版本", "ok");
    return latestUpdate;
  }
  const btn = $("#btn-check-update");
  if (btn) { btn.disabled = true; btn.textContent = "檢查中…"; }
  // Record the attempt up front so failed/offline checks back off for 6 hours too.
  prefs.lastUpdateAttempt = Date.now();
  savePreferences();
  try {
    const res = await api("check_update");
    if (res && res.ok) {
      latestUpdate = res;
      prefs.lastUpdateCheck = Date.now();
      savePreferences();
      renderUpdateUi();
      if (res.update_available) {
        const prompted = maybeShowUpdatePrompt(res);
        if (!prompted && manual) toast("發現新版本 v" + res.latest + "，可選擇立即更新", "ok");
      } else if (manual) toast("目前已是最新版本", "ok");
      return res;
    }
    if (manual) toast((res && res.error) || "檢查更新失敗", "error");
  } catch (e) {
    if (manual) toast(String(e), "error");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "檢查更新"; }
  }
  return null;
}

function initUpdateChecker() {
  renderUpdateUi();
  refreshUpdateState();
  const recentAttempt = () => Math.max(Number(prefs.lastUpdateCheck || 0), Number(prefs.lastUpdateAttempt || 0));
  if (prefs.autoUpdateCheck && Date.now() - recentAttempt() > 6 * 3600 * 1000) {
    window.setTimeout(() => {
      if (prefs.autoUpdateCheck && Date.now() - recentAttempt() > 6 * 3600 * 1000) checkForUpdates(false);
    }, 8000);
  }
}

function installUiCrashHandlers() {
  const report = (message, stack) => {
    if (demo) return;
    if (!((window.pywebview && window.pywebview.api) || (window.__TAURI__ && window.__TAURI__.core))) return;
    api("record_ui_error", String(message || "unknown UI error"), String(stack || "")).catch(() => {});
  };
  window.addEventListener("error", (event) => report(event.message, event.error && event.error.stack));
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    report(reason && reason.message ? reason.message : reason, reason && reason.stack ? reason.stack : "");
  });
}

function emptyAttribution() {
  return { profiles: {}, groups: {}, nodes: {}, domains: {}, rules: {} };
}

function defaultUsageData() {
  return {
    days: {},
    limits: { daily: 0, weekly: 0, notifiedDay: "", notifiedWeek: "" },
    domainTracking: false,
    events: [],
    nodeHealth: {},
    attribution: emptyAttribution(),
    core: { starts: 0, restarts: 0, lastStartedAt: null },
    systemProxySeconds: 0,
    updatedAt: null,
  };
}

function loadUsageData() {
  const empty = defaultUsageData();
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return empty;
    const attr = parsed.attribution && typeof parsed.attribution === "object" ? parsed.attribution : {};
    return {
      days: parsed.days && typeof parsed.days === "object" && !Array.isArray(parsed.days) ? parsed.days : {},
      limits: {
        daily: Number(parsed.limits?.daily || 0),
        weekly: Number(parsed.limits?.weekly || 0),
        notifiedDay: String(parsed.limits?.notifiedDay || ""),
        notifiedWeek: String(parsed.limits?.notifiedWeek || ""),
      },
      domainTracking: !!parsed.domainTracking,
      events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_EVENTS) : [],
      nodeHealth: parsed.nodeHealth && typeof parsed.nodeHealth === "object" ? parsed.nodeHealth : {},
      attribution: {
        profiles: attr.profiles && typeof attr.profiles === "object" ? attr.profiles : {},
        groups: attr.groups && typeof attr.groups === "object" ? attr.groups : {},
        nodes: attr.nodes && typeof attr.nodes === "object" ? attr.nodes : {},
        domains: attr.domains && typeof attr.domains === "object" ? attr.domains : {},
        rules: attr.rules && typeof attr.rules === "object" ? attr.rules : {},
      },
      core: {
        starts: Number(parsed.core?.starts || 0),
        restarts: Number(parsed.core?.restarts || 0),
        lastStartedAt: parsed.core?.lastStartedAt || null,
      },
      systemProxySeconds: Number(parsed.systemProxySeconds || 0),
      updatedAt: parsed.updatedAt || null,
    };
  } catch (e) {
    return empty;
  }
}

function pruneUsageData() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - STATS_KEEP_DAYS);
  const cutoffKey = localDayKey(cutoff);
  Object.keys(usageData.days).forEach((key) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < cutoffKey) delete usageData.days[key];
  });
}

function saveUsageData(force = false) {
  if (!force && !statsDirty) return;
  flushSystemProxyUptime();
  pruneUsageData();
  usageData.updatedAt = new Date().toISOString();
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(usageData));
    statsDirty = false;
    lastStatsSave = Date.now();
  } catch (e) { /* storage may be unavailable */ }
}

function addUsage(down, up) {
  if (down <= 0 && up <= 0) return;
  const key = localDayKey();
  const day = usageData.days[key] || { down: 0, up: 0 };
  day.down = Number(day.down || 0) + Math.max(0, down);
  day.up = Number(day.up || 0) + Math.max(0, up);
  usageData.days[key] = day;
  statsDirty = true;
}

function recentDays(count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const key = localDayKey(d);
    const item = usageData.days[key] || { down: 0, up: 0 };
    out.push({
      key,
      date: d,
      down: Number(item.down || 0),
      up: Number(item.up || 0),
    });
  }
  return out;
}

function fmtDuration(totalSeconds) {
  totalSeconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h} 小時 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function addEvent(type, title, detail = "", silent = false) {
  const item = { t: new Date().toISOString(), type, title, detail };
  usageData.events.push(item);
  if (usageData.events.length > MAX_EVENTS) usageData.events.splice(0, usageData.events.length - MAX_EVENTS);
  statsDirty = true;
  if (page === "stats" && !silent) renderStatsPage();
}

function flushSystemProxyUptime() {
  if (lastSeenSysProxy && proxyOnSince) {
    const now = Date.now();
    usageData.systemProxySeconds += Math.max(0, (now - proxyOnSince) / 1000);
    proxyOnSince = now;
    statsDirty = true;
  }
}

function currentSystemProxySeconds() {
  return Number(usageData.systemProxySeconds || 0) + (lastSeenSysProxy && proxyOnSince ? (Date.now() - proxyOnSince) / 1000 : 0);
}

function trackRuntimeTransitions(s, silent = false) {
  const now = Date.now();
  const running = !!s.running;
  if (lastSeenCoreRunning === null) {
    lastSeenCoreRunning = running;
    if (running) {
      usageData.core.starts += 1;
      usageData.core.lastStartedAt = new Date().toISOString();
      addEvent("core", "核心已啟動", s.core_version ? "mihomo " + s.core_version : "", silent);
    }
  } else if (running !== lastSeenCoreRunning) {
    if (running) {
      usageData.core.starts += 1;
      usageData.core.restarts += 1;
      usageData.core.lastStartedAt = new Date().toISOString();
      addEvent("core", "核心已重新啟動", s.core_version ? "mihomo " + s.core_version : "", silent);
    } else {
      addEvent("core", "核心已停止", "", silent);
    }
    lastSeenCoreRunning = running;
  }

  const proxyOn = !!s.sys_proxy;
  if (lastSeenSysProxy === null) {
    lastSeenSysProxy = proxyOn;
    proxyOnSince = proxyOn ? now : null;
  } else if (proxyOn !== lastSeenSysProxy) {
    if (lastSeenSysProxy && proxyOnSince) {
      usageData.systemProxySeconds += Math.max(0, (now - proxyOnSince) / 1000);
    }
    proxyOnSince = proxyOn ? now : null;
    lastSeenSysProxy = proxyOn;
    addEvent("proxy", proxyOn ? "系統代理已開啟" : "系統代理已關閉", "", silent);
  }
}

function startOfWeekKey(date = new Date()) {
  const d = new Date(date);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDayKey(d);
}

function maybeRequestNotifications() {
  try {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
  } catch (e) { /* ignore */ }
}

function sendDesktopNotification(title, body) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body, icon: "icon.png" });
    }
  } catch (e) { /* ignore */ }
}

function checkUsageLimits() {
  const daily = usageData.days[localDayKey()] || { down: 0, up: 0 };
  const weeklyTotal = recentDays(7).reduce((sum, d) => sum + d.down + d.up, 0);
  const dailyTotal = Number(daily.down || 0) + Number(daily.up || 0);
  const dayKey = localDayKey();
  const weekKey = startOfWeekKey();
  const messages = [];
  let newlyExceeded = false;

  if (usageData.limits.daily > 0 && dailyTotal >= usageData.limits.daily) {
    messages.push(`今日流量 ${fmtBytes(dailyTotal)} / 上限 ${fmtBytes(usageData.limits.daily)}`);
    if (usageData.limits.notifiedDay !== dayKey) {
      usageData.limits.notifiedDay = dayKey;
      newlyExceeded = true;
    }
  }
  if (usageData.limits.weekly > 0 && weeklyTotal >= usageData.limits.weekly) {
    messages.push(`近 7 日流量 ${fmtBytes(weeklyTotal)} / 上限 ${fmtBytes(usageData.limits.weekly)}`);
    if (usageData.limits.notifiedWeek !== weekKey) {
      usageData.limits.notifiedWeek = weekKey;
      newlyExceeded = true;
    }
  }

  const alert = $("#usage-alert");
  if (alert) {
    alert.textContent = messages.length ? messages.join(" · ") : "";
    alert.classList.toggle("hidden", !messages.length);
  }
  if (newlyExceeded) {
    const text = messages.join(" · ");
    addEvent("limit", "流量上限提醒", text);
    toast(text, "error");
    sendDesktopNotification("KumoRoute 流量提醒", text);
    statsDirty = true;
  }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(msg, type = "", detail = "") {
  const t = $("#toast");
  t.dataset.noI18n = "";
  t.replaceChildren();
  const label = document.createElement("span");
  label.textContent = tr(msg);
  t.appendChild(label);
  if (detail) {
    t.appendChild(document.createTextNode(" "));
    const value = document.createElement("span");
    value.dataset.noI18n = "";
    value.textContent = String(detail);
    t.appendChild(value);
  }
  t.className = "toast " + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}

async function waitBridge() {
  return new Promise((resolve) => {
    if (window.pywebview && window.pywebview.api) return resolve();
    if (window.__TAURI__ && window.__TAURI__.core) return resolve();
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("pywebviewready", done);
      resolve();
    };
    timer = setTimeout(done, 1600);
    window.addEventListener("pywebviewready", done);
  });
}

// Tauri invoke 需要 named（camelCase）參數；pywebview 用 positional。
const TAURI_SIG = {
  set_mode: ["mode"],
  set_system_proxy: ["enabled"],
  select_proxy: ["group", "name"],
  test_group_delay: ["group"],
  test_node_delay: ["name"],
  add_subscription: ["url", "name"],
  import_profile: [],
  set_subscription_auto_update: ["hours"],
  subscription_auto_update: ["force"],
  export_backup: [],
  import_backup: [],
  update_profile: ["pid"],
  delete_profile: ["pid"],
  set_active_profile: ["pid"],
  save_settings: ["mixedPort", "controllerPort"],
  save_stats_export: ["format", "content"],
  record_ui_error: ["message", "stack"],
  open_url: ["url"],
  install_update: ["url", "filename", "sha256Url"],
  run_update_installer: ["path", "targetVersion"],
  start_update_download: ["url", "filename", "sha256Url"],
  update_download_status: [],
  cancel_update_download: [],
  get_update_state: [],
  rollback_update: [],
  vpn_connect: ["name"],
  vpn_disconnect: ["name"],
  vpn_connect_with_credentials: ["name", "username", "password", "remember"],
  vpn_set_advanced: ["setting", "enabled"],
  vpn_set_auto_proxy: ["enabled"],
  vpn_forget_credentials: ["name"],
  vpn_set_restore_proxy: ["enabled"],
  set_network_mode: ["mode"],
  network_diagnostics: [],
  network_repair: ["action"],
  reset_network: [],
  reconcile_network: [],
  detect_egress: [],
  vpn_add: ["name", "server", "tunnelType"],
  vpn_edit: ["name", "server", "tunnelType"],
  vpn_delete: ["name"],
};

const SINGLE_FLIGHT_METHODS = new Set([
  "get_state",
  "get_live",
  "get_proxy_groups",
  "detect_egress",
  "vpn_list",
  "get_update_state",
  "get_logs",
]);
const apiInFlight = new Map();

function api(fn, ...args) {
  const key = SINGLE_FLIGHT_METHODS.has(fn) ? fn + "\0" + JSON.stringify(args) : null;
  if (key) {
    const pending = apiInFlight.get(key);
    if (pending) return pending;
  }
  const call = demo ? demoApi(fn, ...args) : (async () => {
    if (window.__TAURI__ && window.__TAURI__.core) {
      const names = TAURI_SIG[fn] || [];
      const payload = {};
      names.forEach((n, i) => (payload[n] = args[i]));
      return await window.__TAURI__.core.invoke(fn, payload);
    }
    return await window.pywebview.api[fn](...args);
  })();
  if (key) {
    apiInFlight.set(key, call);
    call.finally(() => {
      if (apiInFlight.get(key) === call) apiInFlight.delete(key);
    }).catch(() => {});
  }
  return call;
}

/* ---------- demo mode ---------- */

const demoCfg = {
  running: true,
  sys_proxy: false,
  vpnConnected: false,
  vpnAdvanced: { metered: true, roaming: true },
  vpnDisableSystemProxy: true,
  vpnRestoreProxy: true,
  vpnProxyPending: false,
  networkMode: "coexist",
  subscriptionUpdateHours: 0,
  lastSubscriptionUpdate: "",
  vpnCredentialSaved: false,
  vpnUsername: "super",
  updateDownload: null,
  mode: "rule",
  mixed_port: 7890,
  controller_port: 9090,
  core_version: "v1.19.33",
  app_version: "0.8.14",
  data_dir: "C:\\Users\\…\\AppData\\Roaming\\KumoRoute",
  test_url: "https://cp.cloudflare.com/generate_204",
  profiles: [
    { id: "demo1", name: "範例機場", kind: "remote", updated_at: "2026-11-10 10:42:18" },
    { id: "direct", name: "內建直連（DIRECT）", kind: "builtin", updated_at: "2026-11-10 10:38:02" },
  ],
  active_profile: "demo1",
  totals: { down: 734003200, up: 28311552 },
  connections: [
    { id: "demo-c1", download: 124000000, upload: 6400000, host: "youtube.com", rule: "DomainSuffix", rulePayload: "youtube.com", chains: ["PROXY", "日本 02"] },
    { id: "demo-c2", download: 58000000, upload: 2100000, host: "github.com", rule: "DomainKeyword", rulePayload: "github", chains: ["PROXY", "香港 01"] },
    { id: "demo-c3", download: 33000000, upload: 1800000, host: "openai.com", rule: "DomainSuffix", rulePayload: "openai.com", chains: ["自動選擇", "新加坡 04"] },
  ],
  groups: null,
};

const mkNodes = (region, count, type) =>
  Array.from({ length: count }, (_, i) => ({ name: `${region} ${String(i + 1).padStart(2, "0")}`, type }));

if (!demoCfg.groups) {
  demoCfg.groups = [
    {
      name: "PROXY", type: "Selector", now: "香港 01",
      nodes: [{ name: "自動選擇", type: "URLTest" }, ...mkNodes("香港", 6, "Trojan"), ...mkNodes("日本", 6, "Shadowsocks"), ...mkNodes("新加坡", 4, "Vmess"), { name: "DIRECT", type: "Direct" }],
    },
    {
      name: "自動選擇", type: "URLTest", now: "日本 02",
      nodes: [...mkNodes("香港", 4, "Trojan"), ...mkNodes("日本", 4, "Shadowsocks"), ...mkNodes("新加坡", 2, "Vmess")],
    },
    {
      name: "串流媒體", type: "Selector", now: "DIRECT",
      nodes: [...mkNodes("新加坡", 3, "Vmess"), { name: "DIRECT", type: "Direct" }],
    },
  ];
  for (const g of demoCfg.groups) {
    groupDelays[g.name] = {};
    for (const n of g.nodes) {
      if (n.type === "Direct") continue;
      groupDelays[g.name][n.name] = Math.round(28 + Math.random() * 520);
    }
  }
}

function demoState() {
  const active = demoCfg.profiles.find((p) => p.id === demoCfg.active_profile) || demoCfg.profiles[0];
  return {
    app_version: demoCfg.app_version,
    core_version: demoCfg.running ? demoCfg.core_version : null,
    running: demoCfg.running,
    sys_proxy: demoCfg.sys_proxy,
    network_mode: demoCfg.networkMode,
    subscription_update_hours: demoCfg.subscriptionUpdateHours,
    last_subscription_update: demoCfg.lastSubscriptionUpdate,
    mode: demoCfg.mode,
    mixed_port: demoCfg.mixed_port,
    controller_port: demoCfg.controller_port,
    active_profile: active,
    profiles: demoCfg.profiles,
    data_dir: demoCfg.data_dir,
    core_found: true,
    test_url: demoCfg.test_url,
  };
}

function demoLive() {
  if (!demoCfg.running) return { running: false };
  demoCfg.totals.down += Math.random() * 900000;
  demoCfg.totals.up += Math.random() * 90000;
  demoCfg.connections.forEach((conn, index) => {
    conn.download += Math.random() * (360000 - index * 70000);
    conn.upload += Math.random() * (32000 - index * 4000);
  });
  return {
    running: true,
    down_total: Math.round(demoCfg.totals.down),
    up_total: Math.round(demoCfg.totals.up),
    count: 24 + Math.round(Math.random() * 40),
    connections: demoCfg.connections,
  };
}

async function demoApi(fn, ...args) {
  await new Promise((r) => setTimeout(r, 120));
  switch (fn) {
    case "get_state": return demoState();
    case "get_live": return demoLive();
    case "get_proxy_groups": return { ok: true, groups: demoCfg.groups };
    case "select_proxy": {
      const g = demoCfg.groups.find((x) => x.name === args[0]);
      if (g) g.now = args[1];
      return { ok: true };
    }
    case "test_group_delay": {
      const g = demoCfg.groups.find((x) => x.name === args[0]);
      const delays = {};
      if (g) for (const n of g.nodes) if (n.type !== "Direct") delays[n.name] = Math.round(25 + Math.random() * 600);
      return { ok: true, delays };
    }
    case "test_node_delay": {
      const name = String(args[0] || "");
      return { ok: true, name, delay: Math.round(25 + Math.random() * 600) };
    }
    case "set_mode": demoCfg.mode = args[0]; return { ok: true };
    case "start_core": demoCfg.running = true; return { ok: true };
    case "stop_core": demoCfg.running = false; demoCfg.sys_proxy = false; prevTotals = null; return { ok: true };
    case "set_system_proxy": demoCfg.sys_proxy = !!args[0]; return { ok: true, sys_proxy: demoCfg.sys_proxy };
    case "add_subscription": {
      demoCfg.profiles.unshift({ id: "demo" + Date.now(), name: args[1] || "新訂閱", kind: "remote", updated_at: new Date().toLocaleString("zh-TW") });
      demoCfg.active_profile = demoCfg.profiles[0].id;
      return { ok: true };
    }
    case "update_profile": return { ok: true };
    case "delete_profile": {
      demoCfg.profiles = demoCfg.profiles.filter((p) => p.id !== args[0] || p.kind === "builtin");
      if (!demoCfg.profiles.some((p) => p.id === demoCfg.active_profile)) demoCfg.active_profile = demoCfg.profiles[0].id;
      return { ok: true };
    }
    case "set_active_profile": demoCfg.active_profile = args[0]; return { ok: true };
    case "import_profile": return { ok: false, cancelled: true };
    case "set_subscription_auto_update": demoCfg.subscriptionUpdateHours = Number(args[0]) || 0; return { ok: true, hours: demoCfg.subscriptionUpdateHours };
    case "subscription_auto_update": demoCfg.lastSubscriptionUpdate = new Date().toISOString(); return { ok: true, skipped: false, updated: 2, names: ["範例機場"], failed: [], checked_at: demoCfg.lastSubscriptionUpdate };
    case "export_backup": return { ok: true, path: "C:\\Users\\…\\Downloads\\KumoRoute-backup.json" };
    case "import_backup": return { ok: true, path: "C:\\Users\\…\\Downloads\\KumoRoute-backup.json", safety_backup: "C:\\Users\\…\\AppData\\Roaming\\KumoRoute\\backups\\pre-restore.json" };
    case "get_logs": return { ok: true, lines: [
      "time=\"2026-11-10T10:42:19+08:00\" level=info msg=\"Start initial configuration in progress\"",
      "time=\"2026-11-10T10:42:19+08:00\" level=info msg=\"Initial configuration completed\"",
      "time=\"2026-11-10T10:42:19+08:00\" level=info msg=\"RESTful API listening at: 127.0.0.1:9090\"",
      "time=\"2026-11-10T10:42:19+08:00\" level=info msg=\"Mixed(http+socks) proxy listening at: 127.0.0.1:7890\"",
      "time=\"2026-11-10T10:43:02+08:00\" level=info msg=\"[TCP] 192.168.1.10:52631 --> www.google.com:443 match DomainSuffix(google.com) using PROXY[香港 01]\"",
      "time=\"2026-11-10T10:43:02+08:00\" level=info msg=\"[TCP] 192.168.1.10:52633 --> api.github.com:443 match DomainKeyword(github) using PROXY[香港 01]\"",
      "time=\"2026-11-10T10:43:05+08:00\" level=warning msg=\"[DNS] resolve www.youtube.com fail: context deadline exceeded\"",
      "time=\"2026-11-10T10:43:09+08:00\" level=info msg=\"[UDP] 192.168.1.10:52640 --> 8.8.8.8:53 match Match() using PROXY[香港 01]\"",
    ] };
    case "save_settings": demoCfg.mixed_port = Number(args[0]); demoCfg.controller_port = Number(args[1]); return { ok: true };
    case "open_data_dir": return { ok: true };
    case "open_url": return { ok: true };
    case "vpn_list": return {
      ok: true,
      supported: true,
      connections: [{ name: "vn", server: "192.168.86.18", type: "Pptp", status: demoCfg.vpnConnected ? "Connected" : "Disconnected", connected: demoCfg.vpnConnected, remember_credential: true, all_user: false, credential_saved: demoCfg.vpnCredentialSaved, saved_username: demoCfg.vpnCredentialSaved ? demoCfg.vpnUsername : "" }],
      advanced: { allow_metered: demoCfg.vpnAdvanced.metered, allow_roaming: demoCfg.vpnAdvanced.roaming },
      settings: {
        disable_system_proxy: demoCfg.vpnDisableSystemProxy,
        restore_system_proxy: demoCfg.vpnRestoreProxy,
        network_mode: demoCfg.networkMode,
      },
    };
    case "vpn_connect":
      if (!demoCfg.vpnCredentialSaved) return { ok: false, needs_credentials: true, username: demoCfg.vpnUsername };
      if (demoCfg.vpnDisableSystemProxy && demoCfg.sys_proxy) {
        demoCfg.sys_proxy = false;
        demoCfg.vpnProxyPending = true;
      }
      demoCfg.vpnConnected = true; return { ok: true, connected: true, validated: true, proxy_disabled: demoCfg.vpnProxyPending, validation: { ok: true, status: 204, latency_ms: 42, error: "" } };
    case "vpn_connect_with_credentials":
      if (demoCfg.vpnDisableSystemProxy && demoCfg.sys_proxy) {
        demoCfg.sys_proxy = false;
        demoCfg.vpnProxyPending = true;
      }
      demoCfg.vpnConnected = true; demoCfg.vpnUsername = String(args[1] || ""); demoCfg.vpnCredentialSaved = !!args[3];
      return { ok: true, connected: true, credentials_saved: !!args[3], validated: true, proxy_disabled: demoCfg.vpnProxyPending, validation: { ok: true, status: 204, latency_ms: 42, error: "" } };
    case "vpn_disconnect":
      demoCfg.vpnConnected = false;
      if (demoCfg.vpnProxyPending) {
        demoCfg.vpnProxyPending = false;
        if (demoCfg.vpnRestoreProxy) demoCfg.sys_proxy = true;
      }
      return { ok: true, disconnected: true, proxy_restored: demoCfg.sys_proxy };
    case "vpn_set_advanced": demoCfg.vpnAdvanced[args[0]] = !!args[1]; return { ok: true, pending: false };
    case "vpn_set_auto_proxy": demoCfg.vpnDisableSystemProxy = !!args[0]; return { ok: true, disable_system_proxy: !!args[0] };
    case "vpn_set_restore_proxy": demoCfg.vpnRestoreProxy = !!args[0]; return { ok: true, restore_system_proxy: !!args[0] };
    case "set_network_mode": {
      const mode = String(args[0] || "coexist");
      demoCfg.networkMode = mode;
      if (mode === "vpn") demoCfg.sys_proxy = false;
      if (mode === "proxy") { demoCfg.vpnConnected = false; demoCfg.sys_proxy = true; }
      return { ok: true, network_mode: demoCfg.networkMode };
    }
    case "network_diagnostics": return { ok: true, ipv6_route: false, ipv6_connectivity: false, ipv6_preferred: true, dns_ok: true, dns_servers: ["192.168.1.1"], dns_resolver_ip: "203.0.113.8", proxy_egress_ip: demoCfg.sys_proxy ? "198.51.100.24" : "", dns_leak_confirmed: false, doh_templates: 0, dot_templates: 0, dns_encryption_conflict: false, dns_leak_suspected: false, proxy_on: demoCfg.sys_proxy, network_mode: demoCfg.networkMode, issues: [{ type: "ipv6", count: 3, message: "IPv6 連線不可達" }] };
    case "network_repair": return { ok: true, action: String(args[0] || "") };
    case "reconcile_network": return { ok: true, mode: demoCfg.networkMode, changed: false, needs_relogin: false, sys_proxy: demoCfg.sys_proxy, proxy_matches_mode: true, error: "" };
    case "detect_egress": return demoCfg.sys_proxy
      ? { ok: true, ip: "103.172.183.80", country: "SG", via: "proxy", latency_ms: 210 }
      : { ok: true, ip: "203.210.192.36", country: "VN", via: "vpn", latency_ms: 180 };
    case "reset_network":
      demoCfg.sys_proxy = false; demoCfg.vpnConnected = false; demoCfg.networkMode = "coexist";
      return { ok: true, proxy: "已還原為接管前的設定", vpn_disconnected: ["範例 VPN"], dns_flushed: true, core_reloaded: true, warnings: [] };
    case "install_update": return { ok: true, path: "C:\\Users\\…\\Downloads\\" + String(args[1] || "KumoRoute-update.exe") };
    case "start_update_download":
      demoCfg.updateDownload = { active: true, phase: "downloading", received: 0, total: 30442200, percent: 0, path: null, error: null, resumed: false };
      return { ok: true, started: true, status: { ...demoCfg.updateDownload } };
    case "update_download_status": {
      let status = demoCfg.updateDownload || { active: false, phase: "idle", received: 0, total: 0, percent: 0, path: null, error: null, resumed: false };
      if (status.active) {
        status = { ...status, received: Math.min(status.total, status.received + 1900000) };
        status.percent = Math.round((status.received / status.total) * 100);
        if (status.received >= status.total) status = { active: false, phase: "complete", percent: 100, received: status.total, total: status.total, path: "C:\\Users\\…\\Downloads\\KumoRoute-update.zip", error: null, resumed: status.resumed };
        demoCfg.updateDownload = status;
      }
      return { ok: true, status: { ...status } };
    }
    case "cancel_update_download":
      if (demoCfg.updateDownload) demoCfg.updateDownload = { ...demoCfg.updateDownload, active: false, phase: "cancelled" };
      return { ok: true, cancelled: true };
    case "get_update_state":
      return { ok: true, current_version: demoCfg.app_version, install_mode: latestUpdate?.install_mode || "installed", backup_available: false, previous_version: "", target_version: "", pending: false, failed: false, completed: false, created_at: "", backup_dir: "" };
    case "run_update_installer": return { ok: true };
    case "rollback_update": return { ok: true };
    case "vpn_open_settings": return { ok: true };
    default: return { ok: true };
  }
}

/* ---------- state / render ---------- */

function stateSignature(s) {
  return JSON.stringify({
    running: s.running,
    sys_proxy: s.sys_proxy,
    mode: s.mode,
    network_mode: s.network_mode,
    mixed_port: s.mixed_port,
    controller_port: s.controller_port,
    active_profile_id: s.active_profile && s.active_profile.id,
    active_profile_updated_at: s.active_profile && s.active_profile.updated_at,
    profiles_length: s.profiles ? s.profiles.length : 0,
    subscription_update_hours: s.subscription_update_hours,
    last_subscription_update: s.last_subscription_update,
    core_version: s.core_version,
    proxy_recovery: s.proxy_recovery || null,
  });
}

async function refreshState(silent = false) {
  const seq = ++stateRefreshSeq;
  try {
    const s = demo ? demoState() : await api("get_state");
    if (!s) return;
    // Any slower, older snapshot must never overwrite a newer refresh request.
    if (seq !== stateRefreshSeq) return;
    state = s;
    trackRuntimeTransitions(s, silent);
    if (silent) return;
    const sig = stateSignature(s);
    if (sig !== lastStateSignature) {
      renderAll();
      lastStateSignature = sig;
    }
    checkUsageLimits();
  } catch (e) {
    console.error(e);
  }
}

let egressInfo = null;
let egressBusy = false;
let lastEgressAt = 0;

function viaLabel(via) {
  if (via === "proxy") return tr("經系統代理");
  if (via === "vpn") return tr("經 VPN");
  if (via === "direct") return tr("直接連線");
  return tr("未知");
}

function renderEgress() {
  const line = $("#egress-line");
  if (!line) return;
  if (!egressInfo) { line.textContent = tr("偵測中…"); return; }
  if (!egressInfo.ok) { line.textContent = egressInfo.error || tr("無法取得出口資訊"); return; }
  const ip = egressInfo.ip || "—";
  const loc = (egressInfo.country || "").toUpperCase() || "—";
  line.replaceChildren();
  const ipNode = document.createElement("b");
  ipNode.textContent = ip;
  line.append(ipNode, document.createTextNode(` · ${loc}（${viaLabel(egressInfo.via)}）`));
}

async function refreshEgress(force) {
  if (egressBusy) return;
  if (!force && Date.now() - lastEgressAt < 30_000) return;
  egressBusy = true;
  try {
    const res = demo ? await demoApi("detect_egress") : await api("detect_egress");
    egressInfo = res || { ok: false, error: "無法取得出口資訊" };
    lastEgressAt = Date.now();
    renderEgress();
  } catch (e) {
    egressInfo = { ok: false, error: String(e) };
    renderEgress();
  } finally {
    egressBusy = false;
  }
}

function showProxyBanner(text, kind) {
  const banner = $("#proxy-banner");
  if (!banner) return;
  if (!text) { banner.classList.add("hidden"); banner.textContent = ""; return; }
  banner.textContent = text;
  banner.classList.toggle("info", kind === "info");
  banner.classList.remove("hidden");
}

async function reconcileNetwork(silent) {
  try {
    const res = demo ? await demoApi("reconcile_network") : await api("reconcile_network");
    if (res && res.needs_relogin) {
      showProxyBanner(tr("Windows 仍在保留系統代理設定，需要重新登入（或重開機）才會真正關閉。"));
    } else if (res && !res.ok && res.error) {
      showProxyBanner(String(res.error));
    } else {
      showProxyBanner("");
      if (!silent) toast(tr("已重新對賬接管方式"), "ok");
    }
    await refreshState();
    if (res && res.changed) await refreshEgress(true);
    else window.setTimeout(() => { refreshEgress(true).catch(() => {}); }, 600);
    return res;
  } catch (e) {
    if (!silent) toast(String(e), "error");
    return null;
  }
}

function renderAll() {
  if (!state) return;
  if (state.proxy_recovery && state.proxy_recovery !== lastProxyRecovery) {
    lastProxyRecovery = state.proxy_recovery;
    const recovery = state.proxy_recovery;
    if (recovery.error) toast(recovery.error, "error");
    else if (recovery.restored) toast("偵測到上次未清理的系統代理，已自動恢復原始設定。", "ok");
    else if (recovery.cleared_stale) toast("已清除過期的代理快照；目前系統代理未被覆蓋。", "ok");
  }  $("#foot-dot").className = "dot" + (state.running ? " on" : "");
  $("#foot-core").textContent = state.running ? "核心運行中" : "核心未啟動";
  $("#foot-proxy").textContent = "系統代理：" + (state.sys_proxy ? "開" : "關");
  $("#app-version").textContent = "v" + state.app_version;
  const themeSelect = $("#select-theme");
  const fontSizeSelect = $("#select-font-size");
  const languageSelect = $("#select-language");
  if (themeSelect) themeSelect.value = prefs.theme || "system";
  if (fontSizeSelect) fontSizeSelect.value = prefs.fontSize || "normal";
  if (languageSelect) languageSelect.value = prefs.language || "system";

  $("#st-dot").className = "dot big" + (state.running ? " on" : "");
  $("#st-text").textContent = state.running ? "核心運行中" : state.core_found ? "核心已停止" : "找不到 mihomo 核心";
  $("#st-version").textContent = state.core_version ? "mihomo " + state.core_version : "mihomo 未啟動";

  const btn = $("#btn-toggle-core");
  btn.textContent = state.running ? "停止核心" : "啟動 KumoRoute";
  btn.classList.toggle("primary", !state.running);

  $("#sw-sysproxy").checked = !!state.sys_proxy;
  $$("#mode-seg button").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.mode));

  const ap = state.active_profile;
  $("#cur-profile").textContent = ap ? ap.name : "—";
  $("#cur-profile-kind").textContent = !ap ? "" :
    ap.kind === "remote" ? "遠端訂閱 · 更新於 " + ap.updated_at :
    ap.kind === "builtin" ? "內建配置" : "本機 YAML · " + ap.updated_at;
  $("#cur-profile-tip").textContent = ap && ap.kind === "builtin"
    ? "目前是內建直連配置，流量不經任何代理。到「訂閱」新增你的 Clash 訂閱連結。"
    : "";
  $("#btn-update-profile").disabled = !(ap && ap.kind === "remote");

  $("#test-url-label").textContent = state.test_url || "";

  $("#about-appver").textContent = "v" + state.app_version;
  $("#about-corever").textContent = state.core_version || "—";
  $("#about-datadir").textContent = state.data_dir || "—";
  if (document.activeElement !== $("#in-mixed-port")) $("#in-mixed-port").value = state.mixed_port;
  if (document.activeElement !== $("#in-ctl-port")) $("#in-ctl-port").value = state.controller_port;

  renderProfiles();
  if (!state.running) { setSpeeds(0, 0, 0); }
  if (page === "vpn") renderVpnWarning();
  renderNetworkMode();
}

function renderProfiles() {
  const box = $("#profile-list");
  if (!box) return;
  const auto = $("#subscription-update-hours");
  if (auto && state) auto.value = String(state.subscription_update_hours || 0);
  const status = $("#subscription-update-status");
  if (status && state) {
    status.textContent = state.last_subscription_update
      ? `上次自動更新：${formatEventTime(state.last_subscription_update)}`
      : "尚未執行自動更新。";
  }
  const html = !state || !state.profiles.length
    ? '<div class="empty">尚無配置</div>'
    : state.profiles.map((p) => {
        const active = state.active_profile && p.id === state.active_profile.id;
        const kind = p.kind === "remote" ? "遠端訂閱" : p.kind === "builtin" ? "內建" : "本機 YAML";
        const isPending = pendingDelete.id === p.id;
        return `
    <div class="profile-row${active ? " active" : ""}" data-id="${esc(p.id)}">
      <div class="profile-info">
        <div class="name"><span data-no-i18n>${esc(p.name)}</span> ${active ? '<span class="badge-active">使用中</span>' : ""}</div>
        <div class="meta">${kind} · ${esc(p.updated_at || "")}</div>
      </div>
      <div class="profile-actions">
        ${active ? "" : `<button class="btn ghost small" data-act="activate">啟用</button>`}
        ${p.kind === "remote" ? `<button class="btn ghost small" data-act="update">更新</button>` : ""}
        ${p.kind !== "builtin" ? `<button class="btn ghost small ${isPending ? "danger" : ""}" data-act="delete">${isPending ? "確認刪除？" : "刪除"}</button>` : ""}
      </div>
    </div>`;
      }).join("");
  // The 5 s state poll calls renderAll(); rebuilding this list on every tick
  // resets hover/focus and thrashes the DOM even when nothing changed.
  if (html !== lastProfilesHtml || box.innerHTML !== html) {
    lastProfilesHtml = html;
    box.innerHTML = html;
  }
}
let lastProfilesHtml = "";

async function updateSubscriptionsNow(manual = true) {
  const btn = $("#btn-update-all-subscriptions");
  if (btn) { btn.disabled = true; btn.textContent = "更新中…"; }
  try {
    const res = demo ? await demoApi("subscription_auto_update", !!manual) : await api("subscription_auto_update", !!manual);
    if (!res || !res.ok) {
      toast((res && res.error) || "更新訂閱失敗", "error");
      return;
    }
    if (res.rolled_back && res.rolled_back.length) {
      toast(`核心重新載入失敗，已回滚 ${res.rolled_back.length} 個訂閱`, "error");
    } else if (res.failed && res.failed.length) {
      toast(`已更新 ${res.updated || 0} 個訂閱，${res.failed.length} 個失敗`, "error");
    } else if (manual) {
      toast(`已更新 ${res.updated || 0} 個訂閱`, "ok");
    }
    await refreshState();
    if (page === "proxies" && state && state.running) await refreshGroups();
  } catch (e) { toast(String(e), "error"); }
  finally {
    if (btn) { btn.disabled = false; btn.textContent = "立即更新全部訂閱"; }
  }
}

function initSubscriptionAutoUpdate() {
  if (state && state.subscription_update_hours) updateSubscriptionsNow(false);
}

/* ---------- live traffic ---------- */

function setSpeeds(down, up, count) {
  setText("#sp-down", fmtBytes(down, true));
  setText("#sp-up", fmtBytes(up, true));
  setText("#sp-count", String(count));
  sparkDown.push(down); sparkUp.push(up);
  if (sparkDown.length > 60) sparkDown.shift();
  if (sparkUp.length > 60) sparkUp.shift();
  drawSpark();
}

async function tickLive() {
  if (liveBusy) return;
  liveBusy = true;
  try {
    const hidden = !!document.hidden;
    if (hidden) {
      const nowMs = Date.now();
      if (nowMs - lastHiddenLiveTick < 4000) return;
      lastHiddenLiveTick = nowMs;
      // Keep runtime transition tracking alive while hidden without repainting UI.
      if (nowMs - lastHiddenStateSync >= 20_000) {
        lastHiddenStateSync = nowMs;
        refreshState(true);
      }
    }
    if (!state) return;
    if (!hidden && page !== "overview" && page !== "stats") {
      const nowMs = Date.now();
      if (nowMs - lastLiveNonViewTick < 3000) return;
      lastLiveNonViewTick = nowMs;
    }
    if (!state.running) {
      prevTotals = null;
      if (!hidden) {
        setSpeeds(0, 0, 0);
        if (page === "stats") renderStatsPage(false);
      }
      return;
    }
    try {
      const live = demo ? demoLive() : await api("get_live");
      if (!live || !live.running) {
        prevTotals = null;
        if (!hidden) {
          setSpeeds(0, 0, 0);
          if (page === "stats") renderStatsPage(false);
        }
        return;
      }
      const now = performance.now() / 1000;
      const count = Number(live.count) || 0;
      peakConnections = Math.max(peakConnections, count);
      let down = 0;
      let up = 0;
      if (prevTotals && now - prevTotals.t > 0.2) {
        const dt = now - prevTotals.t;
        const downDelta = Math.max(0, live.down_total - prevTotals.down);
        const upDelta = Math.max(0, live.up_total - prevTotals.up);
        down = downDelta / dt;
        up = upDelta / dt;
        peakDownSpeed = Math.max(peakDownSpeed, down);
        peakUpSpeed = Math.max(peakUpSpeed, up);
        addUsage(downDelta, upDelta);
        if (!hidden) {
          setSpeeds(down, up, count);
          if (downDelta || upDelta) checkUsageLimits();
        }
      }
      recordConnections(live.connections || []);
      prevTotals = { t: now, down: live.down_total, up: live.up_total };
      if (statsDirty && Date.now() - lastStatsSave > 5000) saveUsageData();
      if (hidden) return;
      setText("#sp-down-total", fmtBytes(live.down_total));
      setText("#sp-up-total", fmtBytes(live.up_total));
      if (page === "stats") renderStatsPage(false);
    } catch (e) { /* ignore */ }
  } finally {
    liveBusy = false;
  }
}

function drawSpark() {
  const cv = $("#spark");
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const all = sparkDown.concat(sparkUp);
  const max = Math.max(1024, ...all) * 1.15;
  const n = Math.max(sparkDown.length, 2);
  const stepX = w / Math.max(59, n - 1);
  const toXY = (arr, i) => [i * stepX, h - (arr[i] / max) * (h - 6) - 3];

  const drawLine = (arr, color) => {
    if (!arr.length) return;
    ctx.beginPath();
    arr.forEach((_, i) => {
      const [x, y] = toXY(arr, i);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = "round";
    ctx.stroke();
  };

  const palette = chartPalette();
  if (sparkDown.length > 1) {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, palette.sparkFill);
    grad.addColorStop(1, palette.sparkFillEnd);
    ctx.beginPath();
    sparkDown.forEach((_, i) => {
      const [x, y] = toXY(sparkDown, i);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.lineTo((sparkDown.length - 1) * stepX, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }
  drawLine(sparkDown, palette.sparkDown);
  drawLine(sparkUp, palette.sparkUp);
}

function recordDelayHistory(groupName, delays, reasons = {}) {
  if (!groupName || !delays || typeof delays !== "object") return;
  const now = new Date().toISOString();
  const bucket = usageData.nodeHealth[groupName] || {};
  Object.entries(delays).forEach(([nodeName, value]) => {
    const ms = Number(value) > 0 ? Number(value) : null;
    const history = Array.isArray(bucket[nodeName]) ? bucket[nodeName] : [];
    history.push({ t: now, ms, reason: ms === null ? String(reasons[nodeName] || "timeout") : "" });
    if (history.length > 10) history.splice(0, history.length - 10);
    bucket[nodeName] = history;
  });
  usageData.nodeHealth[groupName] = bucket;
  statsDirty = true;
  saveUsageData(true);
}

function healthSummary(samples) {
  const recent = (Array.isArray(samples) ? samples : [])
    .filter((sample) => sample && typeof sample === "object")
    .slice(-10);
  const successes = recent.map((s) => s.ms).filter((v) => typeof v === "number" && v > 0);
  const tests = recent.length;
  const avg = successes.length ? successes.reduce((a, b) => a + b, 0) / successes.length : null;
  const timeoutRate = tests ? 1 - successes.length / tests : 1;
  let stability = 0;
  let jitter = 0;
  if (successes.length && avg) {
    const variance = successes.reduce((sum, v) => sum + (v - avg) ** 2, 0) / successes.length;
    jitter = Math.sqrt(variance);
    stability = Math.max(0, Math.min(100, Math.round(100 - (jitter / Math.max(avg, 1)) * 100)));
  }
  const score = (1 - timeoutRate) * 10000 - (avg || 5000) - (100 - stability) * 2;
  const grade = timeoutRate > 0.4 || (avg || 9999) > 500 ? "bad" : timeoutRate > 0.15 || (avg || 9999) > 250 || stability < 55 ? "mid" : "good";
  const lastFailure = [...recent].reverse().find((item) => item.ms === null);
  return { tests, successes: successes.length, avg, jitter, timeoutRate, stability, score, grade, recent, lastFailure: lastFailure ? lastFailure.reason || "timeout" : "" };
}

function healthDotClass(ms) {
  if (ms === null || ms === undefined || ms <= 0) return "bad";
  if (ms <= 200) return "good";
  if (ms <= 500) return "mid";
  return "bad";
}

function renderNodeHealth() {
  const box = $("#node-health");
  if (!box) return;
  const groupNames = Array.from(new Set([
    ...groups.map((g) => g.name),
    ...Object.keys(usageData.nodeHealth || {}),
  ]));
  let rendered = 0;
  const html = groupNames.map((groupName, groupIndex) => {
    const bucket = usageData.nodeHealth[groupName] || {};
    const entries = Object.entries(bucket)
      .map(([name, samples]) => ({ name, samples, summary: healthSummary(samples) }))
      .filter((entry) => entry.samples.length > 0)
      .sort((a, b) => b.summary.score - a.summary.score);
    if (!entries.length) return "";
    rendered += 1;
    const best = entries.find((entry) => entry.summary.tests >= 2 && entry.summary.successes > 0);
    const rows = entries.map((entry) => {
      const s = entry.summary;
      const avg = s.avg === null ? "—" : `${Math.round(s.avg)} ms`;
      const timeout = `${Math.round(s.timeoutRate * 100)}% 逾時`;
      const dots = s.recent.map((sample) => {
        const label = sample.ms ? `${sample.ms} ms` : "逾時";
        return `<span class="health-dot ${healthDotClass(sample.ms)}" title="${esc(sample.t)} · ${label}"></span>`;
      }).join("");
      return `
        <div class="health-row">
          <div class="health-node" data-no-i18n title="${esc(entry.name)}">${esc(entry.name)}</div>
          <div class="health-history">${dots}</div>
          <div class="health-stat">${avg} · ${timeout} · 穩定 ${s.stability}</div>
          <span class="health-grade ${s.grade}">${s.grade === "good" ? "穩定" : s.grade === "mid" ? "普通" : "不穩"}</span>
        </div>`;
    }).join("");
    const bestHtml = best
      ? `<span class="health-best">推薦：<span data-no-i18n>${esc(best.name)}</span> · ${Math.round(best.summary.avg)} ms</span>
         <button class="btn ghost small health-use" data-use-node="1" data-group="${esc(groupName)}" data-node="${esc(best.name)}">套用</button>`
      : '<span class="health-best muted">再測速幾次即可推薦</span>';
    return `
      <details class="health-group" ${groupIndex === 0 ? "open" : ""}>
        <summary>
          <span class="health-group-name" data-no-i18n>${esc(groupName)}</span>
          ${bestHtml}
        </summary>
        <div class="health-list">${rows}</div>
      </details>`;
  }).join("");
  box.innerHTML = rendered
    ? html
    : '<div class="attr-empty">尚無節點測速紀錄。到「代理」頁按一次「測速」後，這裡會開始累積最近 10 次結果。</div>';
}

function safeAttrKey(key) {
  const value = String(key || "").trim();
  if (!value || value === "__proto__" || value === "constructor" || value === "prototype") return "";
  return value.slice(0, 180);
}

function pruneAttrBucket(bucket) {
  const keys = Object.keys(bucket);
  if (keys.length <= 150) return;
  keys
    .sort((a, b) => {
      const ea = bucket[a] || {};
      const eb = bucket[b] || {};
      return (Number(eb.down || 0) + Number(eb.up || 0) + Number(eb.count || 0)) -
             (Number(ea.down || 0) + Number(ea.up || 0) + Number(ea.count || 0));
    })
    .slice(150)
    .forEach((key) => delete bucket[key]);
}

function bumpAttr(bucket, key, down, up, count = 0) {
  key = safeAttrKey(key);
  if (!key) return;
  const item = bucket[key] || { down: 0, up: 0, count: 0 };
  item.down += Math.max(0, Number(down) || 0);
  item.up += Math.max(0, Number(up) || 0);
  item.count += Math.max(0, Number(count) || 0);
  bucket[key] = item;
}

function cleanHost(value) {
  let host = String(value || "").trim().toLowerCase();
  if (!host) return "";
  try {
    if (/^https?:\/\//.test(host)) host = new URL(host).hostname;
  } catch (e) { /* ignore */ }
  host = host.replace(/^\[|\]$/g, "").replace(/:\d+$/, "").replace(/\.$/, "");
  return host.slice(0, 180);
}

function uniqueChains(chains) {
  return Array.from(new Set((Array.isArray(chains) ? chains : []).map((x) => String(x || "").trim()).filter(Boolean)));
}

function recordConnections(connections) {
  if (!Array.isArray(connections) || !connections.length) {
    connectionSnapshots = new Map();
    return;
  }
  const next = new Map();
  const profile = state && state.active_profile ? state.active_profile.name : "未指定配置";
  connections.slice(0, 2000).forEach((conn) => {
    const id = String(conn.id || "");
    if (!id) return;
    const down = Math.max(0, Number(conn.download) || 0);
    const up = Math.max(0, Number(conn.upload) || 0);
    const prev = connectionSnapshots.get(id);
    const downDelta = prev ? Math.max(0, down - prev.down) : down;
    const upDelta = prev ? Math.max(0, up - prev.up) : up;
    const isNew = !prev;

    if (downDelta || upDelta) {
      bumpAttr(usageData.attribution.profiles, profile, downDelta, upDelta);
      const chains = uniqueChains(conn.chains);
      chains.forEach((chainName) => {
        if (knownGroupNames.has(chainName)) {
          bumpAttr(usageData.attribution.groups, chainName, downDelta, upDelta);
        } else {
          bumpAttr(usageData.attribution.nodes, chainName, downDelta, upDelta);
        }
      });
      if (usageData.domainTracking) {
        const host = cleanHost(conn.host);
        if (host) bumpAttr(usageData.attribution.domains, host, downDelta, upDelta);
      }
      statsDirty = true;
    }

    if (isNew && usageData.domainTracking) {
      const rule = safeAttrKey(conn.rule);
      if (rule) {
        const payload = safeAttrKey(conn.rulePayload);
        const label = payload ? `${rule}(${payload})` : rule;
        bumpAttr(usageData.attribution.rules, label, 0, 0, 1);
      }
    }
    next.set(id, { down, up });
  });
  const attribution = usageData.attribution;
  if (attribution) {
    [attribution.profiles, attribution.groups, attribution.nodes, attribution.domains, attribution.rules]
      .forEach((bucket) => { if (bucket) pruneAttrBucket(bucket); });
  }
  connectionSnapshots = next;
}

function topAttrEntries(bucket, limit = 5) {
  return Object.entries(bucket || {})
    .map(([name, value]) => ({ name, ...value }))
    .sort((a, b) => (Number(b.down || 0) + Number(b.up || 0) + Number(b.count || 0)) - (Number(a.down || 0) + Number(a.up || 0) + Number(a.count || 0)))
    .slice(0, limit);
}

function renderAttrList(selector, bucket, mode = "bytes", disabled = false) {
  const box = $(selector);
  if (!box) return;
  if (disabled) {
    box.innerHTML = '<div class="attr-empty">未啟用</div>';
    return;
  }
  const rows = topAttrEntries(bucket);
  if (!rows.length) {
    box.innerHTML = '<div class="attr-empty">尚無資料</div>';
    return;
  }
  box.innerHTML = rows.map((row) => `
    <div class="attr-row">
      <span class="attr-name" data-no-i18n title="${esc(row.name)}">${esc(row.name)}</span>
      <span class="attr-val">${mode === "count" ? `${Number(row.count || 0)} 次` : fmtBytes(Number(row.down || 0) + Number(row.up || 0))}</span>
    </div>`).join("");
}

function renderAttribution() {
  const attr = usageData.attribution || emptyAttribution();
  renderAttrList("#attr-profiles", attr.profiles);
  renderAttrList("#attr-groups", attr.groups);
  renderAttrList("#attr-nodes", attr.nodes);
  renderAttrList("#attr-domains", attr.domains, "bytes", !usageData.domainTracking);
  renderAttrList("#attr-rules", attr.rules, "count", !usageData.domainTracking);
}

function statsExportSnapshot() {
  flushSystemProxyUptime();
  const data = JSON.parse(JSON.stringify(usageData));
  data.systemProxySeconds = Math.round(currentSystemProxySeconds() * 1000) / 1000;
  return {
    product: "KumoRoute",
    appVersion: state ? state.app_version : "",
    exportedAt: new Date().toISOString(),
    sessionSeconds: Math.round((Date.now() - sessionStartedAt) / 1000),
    data,
  };
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function statsCsv(snapshot) {
  const lines = [];
  const section = (title) => { lines.push("", "# " + title); };
  const row = (values) => lines.push(values.map(csvCell).join(","));

  section("DAILY_USAGE");
  row(["date", "download_bytes", "upload_bytes"]);
  Object.entries(snapshot.data.days).sort().forEach(([date, value]) => row([date, value.down || 0, value.up || 0]));

  section("NODE_HEALTH");
  row(["group", "node", "tests", "successes", "avg_latency_ms", "timeout_rate", "stability"]);
  Object.entries(snapshot.data.nodeHealth).forEach(([group, nodes]) => {
    Object.entries(nodes).forEach(([node, samples]) => {
      const s = healthSummary(samples);
      row([group, node, s.tests, s.successes, s.avg === null ? "" : Math.round(s.avg), Math.round(s.timeoutRate * 100) + "%", s.stability]);
    });
  });

  section("ATTRIBUTION");
  row(["category", "name", "download_bytes", "upload_bytes", "count"]);
  Object.entries(snapshot.data.attribution).forEach(([category, bucket]) => {
    Object.entries(bucket || {}).forEach(([name, value]) => row([category, name, value.down || 0, value.up || 0, value.count || 0]));
  });

  section("EVENTS");
  row(["timestamp", "type", "title", "detail"]);
  snapshot.data.events.forEach((event) => row([event.t, event.type, event.title, event.detail]));

  section("CORE");
  row(["metric", "value"]);
  row(["starts", snapshot.data.core.starts]);
  row(["restarts", snapshot.data.core.restarts]);
  row(["last_started_at", snapshot.data.core.lastStartedAt || ""]);
  row(["system_proxy_seconds", snapshot.data.systemProxySeconds]);
  return lines.join("\n");
}

function demoDownload(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportStats(format) {
  const snapshot = statsExportSnapshot();
  const isCsv = format === "csv";
  const content = isCsv ? statsCsv(snapshot) : JSON.stringify(snapshot, null, 2);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const filename = `KumoRoute-stats-${stamp}.${format}`;
  if (demo) {
    demoDownload(filename, content, isCsv ? "text/csv;charset=utf-8" : "application/json;charset=utf-8");
    toast(`已匯出 ${filename}`, "ok");
    return;
  }
  try {
    const res = await api("save_stats_export", format, content);
    if (res && res.ok) toast("統計已匯出：", "ok", res.path);
    else toast((res && res.error) || "匯出失敗", "error");
  } catch (e) {
    toast(String(e), "error");
  }
}

function clearStatsData() {
  const limits = { ...usageData.limits, notifiedDay: "", notifiedWeek: "" };
  const domainTracking = usageData.domainTracking;
  usageData = defaultUsageData();
  usageData.limits = limits;
  usageData.domainTracking = domainTracking;
  connectionSnapshots = new Map();
  peakConnections = 0;
  peakDownSpeed = 0;
  peakUpSpeed = 0;
  sessionStartedAt = Date.now();
  statsDirty = true;
  saveUsageData(true);
  checkUsageLimits();
  renderStatsPage();
  toast("本機統計已清除", "ok");
}

function seedDemoStats() {
  const samples = [
    [180 * 1048576, 9 * 1048576],
    [245 * 1048576, 12 * 1048576],
    [120 * 1048576, 7 * 1048576],
    [430 * 1048576, 19 * 1048576],
    [280 * 1048576, 14 * 1048576],
    [610 * 1048576, 27 * 1048576],
    [365 * 1048576, 18 * 1048576],
  ];
  samples.forEach(([down, up], index) => {
    const d = new Date();
    d.setDate(d.getDate() - (samples.length - 1 - index));
    usageData.days[localDayKey(d)] = { down, up };
  });

  const now = Date.now();
  const mkHistory = (values) => values.map((ms, index) => ({
    t: new Date(now - (values.length - 1 - index) * 90000).toISOString(),
    ms: ms > 0 ? ms : null,
  }));
  usageData.nodeHealth = {
    PROXY: {
      "香港 01": mkHistory([96, 88, 102, 91, 110, 95, 87, 99]),
      "香港 02": mkHistory([188, 201, 176, 192, 210, 0, 185]),
      "日本 02": mkHistory([72, 68, 81, 76, 70, 74, 79, 73, 71]),
      "新加坡 04": mkHistory([98, 112, 105, 101, 108, 99, 103]),
      "香港 05": mkHistory([104, 118, 121, 0, 109]),
    },
    "自動選擇": {
      "日本 02": mkHistory([71, 78, 74, 69, 73, 76]),
      "香港 01": mkHistory([93, 101, 97, 95, 99, 92]),
      "新加坡 04": mkHistory([100, 109, 105, 112, 107, 104]),
    },
  };
  usageData.attribution = {
    profiles: { "範例機場": { down: 2415919104, up: 120586240, count: 0 } },
    groups: {
      PROXY: { down: 1900000000, up: 93000000, count: 0 },
      "自動選擇": { down: 1500000000, up: 74000000, count: 0 },
      "串流媒體": { down: 515919104, up: 27586240, count: 0 },
    },
    nodes: {
      "日本 02": { down: 928000000, up: 44200000, count: 0 },
      "香港 01": { down: 732000000, up: 35100000, count: 0 },
      "新加坡 04": { down: 611000000, up: 30200000, count: 0 },
    },
    domains: {
      "youtube.com": { down: 844000000, up: 32000000, count: 0 },
      "github.com": { down: 311000000, up: 12400000, count: 0 },
      "openai.com": { down: 266000000, up: 18800000, count: 0 },
      "google.com": { down: 152000000, up: 7600000, count: 0 },
    },
    rules: {
      "DomainSuffix(youtube.com)": { down: 0, up: 0, count: 128 },
      "DomainKeyword(github)": { down: 0, up: 0, count: 74 },
      "DomainSuffix(openai.com)": { down: 0, up: 0, count: 41 },
      "MATCH": { down: 0, up: 0, count: 219 },
    },
  };
  usageData.core = { starts: 18, restarts: 2, lastStartedAt: new Date(now - 42 * 60000).toISOString() };
  usageData.systemProxySeconds = 2 * 3600 + 17 * 60;
  usageData.limits = { daily: 10 * 1073741824, weekly: 50 * 1073741824, notifiedDay: "", notifiedWeek: "" };
  usageData.domainTracking = true;
  usageData.events = [
    { t: new Date(now - 42 * 60000).toISOString(), type: "core", title: "核心已啟動", detail: "mihomo v1.19.33" },
    { t: new Date(now - 36 * 60000).toISOString(), type: "proxy", title: "系統代理已開啟", detail: "" },
    { t: new Date(now - 21 * 60000).toISOString(), type: "subscription", title: "訂閱已更新", detail: "範例機場" },
    { t: new Date(now - 8 * 60000).toISOString(), type: "profile", title: "已套用推薦節點", detail: "PROXY → 日本 02" },
  ];
  saveUsageData(true);
}

function formatEventTime(value) {
  try {
    return new Date(value).toLocaleString(currentLocale(), { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch (e) {
    return "";
  }
}

function eventTypeName(type) {
  return ({ core: "核心", proxy: "代理", subscription: "訂閱", limit: "上限", profile: "配置" })[type] || "事件";
}

function renderEventList() {
  const box = $("#event-list");
  if (!box) return;
  const events = usageData.events.slice(-8).reverse();
  box.innerHTML = events.length
    ? events.map((event) => `
      <div class="event-row">
        <span class="event-type ${esc(event.type)}">${esc(eventTypeName(event.type))}</span>
        <span class="event-title" title="${esc(event.detail || "")}" data-no-i18n-attrs>${esc(event.title)}${event.detail ? " · <span data-no-i18n>" + esc(event.detail) + "</span>" : ""}</span>
        <span class="event-time">${esc(formatEventTime(event.t))}</span>
      </div>`).join("")
    : '<div class="attr-empty">尚無事件紀錄</div>';
}

function renderStatsPage(force = true) {
  if (!$("#stats-today-total")) return;
  const days = recentDays(30);
  const today = days[days.length - 1] || { down: 0, up: 0 };
  const totalDown = days.reduce((sum, d) => sum + d.down, 0);
  const totalUp = days.reduce((sum, d) => sum + d.up, 0);
  setText("#stats-today-total", fmtBytes(today.down + today.up));
  setText("#stats-today-down", fmtBytes(today.down));
  setText("#stats-today-up", fmtBytes(today.up));
  setText("#stats-session-time", fmtDuration((Date.now() - sessionStartedAt) / 1000));
  setText("#stats-peak-conn", String(peakConnections));
  setText("#stats-peak-speed", fmtBytes(peakDownSpeed, true));
  setText("#stats-peak-speed-sub", `上傳峰值 ${fmtBytes(peakUpSpeed, true)}`);
  setText("#stats-total-down", fmtBytes(totalDown));
  setText("#stats-total-up", fmtBytes(totalUp));
  setText("#stats-total-sum", fmtBytes(totalDown + totalUp));
  setText("#core-starts", `${usageData.core.starts || 0} 次`);
  setText("#core-restarts", `${usageData.core.restarts || 0} 次`);
  setText("#core-last-start", usageData.core.lastStartedAt ? formatEventTime(usageData.core.lastStartedAt) : "—");
  setText("#proxy-uptime", fmtDuration(currentSystemProxySeconds()));
  const dailyInput = $("#limit-daily");
  if (document.activeElement !== dailyInput) {
    const value = usageData.limits.daily > 0 ? (usageData.limits.daily / 1073741824).toFixed(2) : "0";
    if (dailyInput.value !== value) dailyInput.value = value;
  }
  const weeklyInput = $("#limit-weekly");
  if (document.activeElement !== weeklyInput) {
    const value = usageData.limits.weekly > 0 ? (usageData.limits.weekly / 1073741824).toFixed(2) : "0";
    if (weeklyInput.value !== value) weeklyInput.value = value;
  }
  $("#sw-domain-tracking").checked = !!usageData.domainTracking;
  // The 1 Hz live tick keeps the counters above fresh; rebuild the heavier
  // history sections (events, node health, attribution, chart) at most every 5 s
  // unless an explicit caller asks for a full refresh.
  const now = Date.now();
  if (!force && now - lastStatsHeavyRender < 5000) return;
  lastStatsHeavyRender = now;
  renderEventList();
  renderNodeHealth();
  renderAttribution();
  drawStatsChart();
}

function drawStatsChart() {
  const cv = $("#stats-chart");
  if (!cv) return;
  const w = cv.clientWidth;
  const h = cv.clientHeight || 180;
  if (!w) return;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const palette = chartPalette();
  const series = recentDays(7);
  const totals = series.map((d) => d.down + d.up);
  const max = Math.max(1, ...totals);
  const left = 8;
  const right = 8;
  const top = 20;
  const bottom = 27;
  const plotW = Math.max(1, w - left - right);
  const plotH = Math.max(1, h - top - bottom);
  const baseline = top + plotH;
  const slot = plotW / series.length;

  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const y = top + (plotH * i) / 3;
    ctx.beginPath();
    ctx.moveTo(left, y + 0.5);
    ctx.lineTo(w - right, y + 0.5);
    ctx.stroke();
  }

  series.forEach((day, i) => {
    const total = day.down + day.up;
    const totalH = total ? Math.max(3, (total / max) * plotH) : 0;
    const downH = total ? (day.down / total) * totalH : 0;
    const upH = total ? (day.up / total) * totalH : 0;
    const barW = Math.min(32, slot * 0.54);
    const x = left + i * slot + (slot - barW) / 2;
    const upY = baseline - totalH;
    const downY = upY + upH;

    if (downH > 0) {
      ctx.fillStyle = palette.down;
      ctx.fillRect(x, downY, barW, downH);
    }
    if (upH > 0) {
      ctx.fillStyle = palette.up;
      ctx.fillRect(x, upY, barW, upH);
    }

    ctx.fillStyle = palette.axis;
    ctx.font = "11px 'Microsoft JhengHei UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(`${day.date.getMonth() + 1}/${day.date.getDate()}`, x + barW / 2, h - 9);
    ctx.fillStyle = palette.value;
    ctx.font = "10px 'Microsoft JhengHei UI', sans-serif";
    if (total > 0) ctx.fillText(fmtBytes(total), x + barW / 2, Math.max(11, upY - 5));
  });
}

/* ---------- proxies ---------- */

async function refreshGroups() {
  if (!state || !state.running) {
    groups = [];
    proxyGroupIndex = 0;
    renderGroups();
    return;
  }
  if (groupsBusy) return;
  groupsBusy = true;
  try {
    const previousName = groups[proxyGroupIndex] ? groups[proxyGroupIndex].name : "";
    const nodeLimit = proxyNodeLimit;
    const res = demo ? await demoApi("get_proxy_groups") : await api("get_proxy_groups");
    groups = (res && res.groups) || [];
    knownGroupNames = new Set(groups.map((g) => g.name));
    hydrateDelaysFromHistory();
    syncGroupDelaysFromGroups();
    const previousIndex = groups.findIndex((g) => g.name === previousName);
    proxyGroupIndex = previousIndex >= 0 ? previousIndex : defaultProxyGroupIndex();
    const summary = document.querySelector(".proxy-summary");
    if (summary) {
      const group = groups[proxyGroupIndex];
      if (group) {
        const activeNode = (group.nodes || []).find((node) => node.name === group.now);
        const delay = activeNode ? delayBadge(group.name, activeNode) : "";
        summary.querySelector("h2").textContent = group.name;
        summary.querySelector(".proxy-summary-node strong").textContent = proxyEffectiveNode(group);
        summary.querySelector(".proxy-summary-type").textContent = group.type || "Selector";
        const chain = proxyChainFor(group);
        const chainBox = summary.querySelector(".proxy-chain");
        if (chainBox) {
          const chainHtml = chain.map((part, index) => `<span class="proxy-chain-part${index === chain.length - 1 ? " final" : ""}" data-no-i18n>${esc(part)}</span>`).join('<span class="proxy-arrow">→</span>') + (delay ? " · " + delay : "");
          if (chainBox._lastHtml !== chainHtml) {
            chainBox._lastHtml = chainHtml;
            chainBox.innerHTML = chainHtml;
          }
        }
      }
      if (!updateGroupPane()) {
        renderGroups();
      } else {
        updateProxyNodeCards();
      }
    } else {
      renderGroups();
    }
    await applyProxyStrategy();
    if (page === "stats") renderNodeHealth();
  } catch (e) {
    console.error(e);
  } finally {
    groupsBusy = false;
  }
}

function defaultProxyGroupIndex() {
  const preferred = ["♻️ 自动选择", "♻️ 自動選擇", "🔰 节点选择", "🔰 節點選擇", "🌍 国外媒体", "🌍 國外媒體"];
  for (const name of preferred) {
    const index = groups.findIndex((g) => g.name === name);
    if (index >= 0) return index;
  }
  const firstNonGlobal = groups.findIndex((g) => g.name !== "GLOBAL");
  return firstNonGlobal >= 0 ? firstNonGlobal : 0;
}

function proxyChainFor(group) {
  if (!group) return [];
  const chain = [group.name];
  const seen = new Set([group.name]);
  let current = group.now || "";
  while (current && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    const next = groups.find((g) => g.name === current);
    if (!next) break;
    current = next.now || "";
  }
  return chain;
}

function proxyEffectiveNode(group) {
  const chain = proxyChainFor(group);
  return chain.length ? chain[chain.length - 1] : "—";
}

function proxyIsGroup(name) {
  return knownGroupNames.has(name);
}

function delayUpdatedLabel(groupName, node) {
  const value = nodeDelayUpdated[groupName] && nodeDelayUpdated[groupName][node.name];
  if (!value) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  let text;
  if (seconds < 5) text = "剛剛";
  else if (seconds < 60) text = seconds + " 秒前";
  else text = Math.floor(seconds / 60) + " 分鐘前";
  const stale = seconds >= 120 ? " stale" : "";
  return `<span class="delay-time${stale}" title="${esc(value)}">${text}</span>`;
}

function delayBadge(groupName, node) {
  const d = (groupDelays[groupName] || {})[node.name];
  if (d === undefined || d === null) return '<span class="delay none">—</span>';
  if (!d) {
    const reason = nodeQualityInfo(groupName, node.name)?.lastFailure;
    return `<span class="delay bad"${reason ? ` title="${esc("最近失敗：" + reason)}"` : ""}>逾時</span>`;
  }
  const cls = d <= 200 ? "good" : d <= 500 ? "mid" : "bad";
  return `<span class="delay ${cls}">${d} ms</span>${delayUpdatedLabel(groupName, node)}`;
}

function hydrateDelaysFromHistory() {
  for (const group of groups) {
    groupDelays[group.name] = groupDelays[group.name] || {};
    nodeDelayUpdated[group.name] = nodeDelayUpdated[group.name] || {};
    for (const node of group.nodes || []) {
      const history = usageData.nodeHealth?.[group.name]?.[node.name];
      if (!Array.isArray(history) || !history.length) continue;
      const last = history[history.length - 1];
      if (!last || (typeof last.ms !== "number" && last.ms !== null)) continue;
      groupDelays[group.name][node.name] = typeof last.ms === "number" ? last.ms : 0;
      nodeDelayUpdated[group.name][node.name] = last.t || new Date().toISOString();
    }
  }
}

function nodeQualityInfo(groupName, nodeName) {
  const history = usageData.nodeHealth?.[groupName]?.[nodeName];
  if (!Array.isArray(history) || !history.length) return null;
  const summary = healthSummary(history);
  return {
    ...summary,
    successRate: summary.tests ? Math.round((summary.successes / summary.tests) * 100) : 0,
  };
}

function consecutiveTimeouts(groupName, nodeName) {
  const history = usageData.nodeHealth?.[groupName]?.[nodeName];
  if (!Array.isArray(history)) return 0;
  let count = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i] && history[i].ms === null) count += 1;
    else break;
  }
  return count;
}

function qualityBadge(groupName, nodeName) {
  const info = nodeQualityInfo(groupName, nodeName);
  if (!info || info.tests < 2) return "";
  const cls = info.successRate >= 80 ? "good" : info.successRate >= 50 ? "mid" : "bad";
  const detail = `成功率 ${info.successRate}% · 抖動 ${Math.round(info.jitter)} ms${info.lastFailure ? " · 最近失敗：" + info.lastFailure : ""}`;
  return `<span class="node-quality ${cls}" title="${esc(detail)}">${info.successRate}% ±${Math.round(info.jitter)}</span>`;
}

function proxyStrategy(groupName) {
  const value = proxyStrategies[groupName];
  return ["fixed", "auto", "lowest"].includes(value) ? value : "auto";
}

function setProxyStrategy(groupName, strategy) {
  if (!groupName || !["fixed", "auto", "lowest"].includes(strategy)) return;
  proxyStrategies[groupName] = strategy;
  saveProxyStrategy();
  renderGroups();
  applyProxyStrategy();
}

function bestHealthyNode(group) {
  const candidates = (group.nodes || []).filter((node) => !proxyIsGroup(node.name) && String(node.type || "").toLowerCase() !== "direct");
  let best = null;
  for (const node of candidates) {
    if (consecutiveTimeouts(group.name, node.name) >= 2) continue;
    const value = Number((groupDelays[group.name] || {})[node.name]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const info = nodeQualityInfo(group.name, node.name);
    const score = (info ? info.successRate * 10 : 500) - value - (info ? info.jitter : 0);
    if (!best || score > best.score) best = { node, score };
  }
  return best && best.node;
}

async function applyProxyStrategy() {
  if (proxyStrategyApplying || page !== "proxies") return;
  const group = groups[proxyGroupIndex];
  if (!group || !["Selector", "URLTest", "Fallback", "LoadBalance", "Relay", "Compatible"].includes(group.type)) return;
  const strategy = proxyStrategy(group.name);
  let target = "";
  if (strategy === "fixed") target = proxyFixedNodes[group.name] || group.now;
  else if (strategy === "lowest") target = bestHealthyNode(group)?.name || group.now;
  else if (consecutiveTimeouts(group.name, group.now) >= 2) target = bestHealthyNode(group)?.name || "";
  if (!target || target === group.now) return;
  proxyStrategyApplying = true;
  try {
    const res = demo ? await demoApi("select_proxy", group.name, target) : await api("select_proxy", group.name, target);
    if (res && res.ok) {
      group.now = target;
      if (strategy === "fixed") proxyFixedNodes[group.name] = target;
      saveProxyStrategy();
      renderGroups();
      toast("策略已切換至：" + target, "ok");
    }
  } catch (e) { /* background strategy */ }
  finally { proxyStrategyApplying = false; }
}

function syncGroupDelaysFromGroups() {
  const now = new Date().toISOString();
  for (const group of groups) {
    const bucket = groupDelays[group.name] || {};
    const stamps = nodeDelayUpdated[group.name] || {};
    const next = {};
    const changed = {};
    let changedAny = false;
    for (const node of group.nodes || []) {
      next[node.name] = node.name;
      if (typeof node.delay === "number") {
        const stamp = node.delay_updated_at || now;
        if (bucket[node.name] !== node.delay || stamps[node.name] !== stamp) {
          changed[node.name] = node.delay;
          changedAny = true;
        }
        bucket[node.name] = node.delay;
        stamps[node.name] = stamp;
      }
    }
    for (const key of Object.keys(stamps)) {
      if (!(key in next)) delete stamps[key];
    }
    groupDelays[group.name] = bucket;
    nodeDelayUpdated[group.name] = stamps;
    if (changedAny) recordDelayHistory(group.name, changed);
  }
}

function groupTestButtons(index = proxyGroupIndex) {
  return $$(`[data-test="${index}"]`);
}

function setGroupTestUi(running, text = "測速", index = proxyGroupIndex) {
  groupTestButtons(index).forEach((button) => {
    button.disabled = false;
    button.textContent = running ? text : (button.dataset.testLabel || "測速");
  });
}

async function runGroupTest(group) {
  if (!group || groupTestState) return;
  const groupIndex = proxyGroupIndex;
  const nodes = (group.nodes || []).filter((node) => !proxyIsGroup(node.name) && String(node.type || "").toLowerCase() !== "direct");
  if (!nodes.length) {
    toast("此策略組沒有可測速節點", "error");
    return;
  }
  const testState = { groupName: group.name, groupIndex, cancelled: false, completed: 0, total: nodes.length };
  groupTestState = testState;
  setGroupTestUi(true, `取消（0/${nodes.length}）`, groupIndex);
  const delays = {};
  const reasons = {};
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const state = groupTestState;
      if (!state || state !== testState || state.cancelled) return;
      const index = cursor++;
      if (index >= nodes.length) return;
      const node = nodes[index];
      try {
        const res = demo ? await demoApi("test_node_delay", node.name) : await api("test_node_delay", node.name);
        if (groupTestState !== testState || testState.cancelled) return;
        if (res && res.ok) {
          delays[node.name] = Number(res.delay) || 0;
          if (!delays[node.name]) reasons[node.name] = "timeout";
        } else {
          delays[node.name] = 0;
          reasons[node.name] = String((res && res.error) || "test failed");
        }
      } catch (e) {
        delays[node.name] = 0;
        reasons[node.name] = String(e);
      }
      if (groupTestState !== testState || testState.cancelled) return;
      groupDelays[group.name] = groupDelays[group.name] || {};
      groupDelays[group.name][node.name] = delays[node.name];
      nodeDelayUpdated[group.name] = nodeDelayUpdated[group.name] || {};
      nodeDelayUpdated[group.name][node.name] = new Date().toISOString();
      testState.completed += 1;
      setGroupTestUi(true, `取消（${testState.completed}/${testState.total}）`, groupIndex);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, nodes.length) }, () => worker()));
  const superseded = groupTestState && groupTestState !== testState;
  const cancelled = !groupTestState || groupTestState === testState && testState.cancelled;
  if (groupTestState === testState) groupTestState = null;
  if (superseded) return;
  setGroupTestUi(false, "測速", groupIndex);
  if (Object.keys(delays).length) {
    recordDelayHistory(group.name, delays, reasons);
    renderGroups();
    if (page === "stats") renderNodeHealth();
    await applyProxyStrategy();
    if (!cancelled) toast(`測速完成：${Object.keys(delays).length} 個節點`, "ok");
  }
}

function cancelGroupTest() {
  if (!groupTestState) return;
  const groupIndex = groupTestState.groupIndex;
  groupTestState.cancelled = true;
  groupTestState = null;
  setGroupTestUi(false, "測速", groupIndex);
  renderGroups();
  toast("已取消群組測速", "ok");
}

async function autoRetestStaleActive() {
  if (!state || !state.running || page !== "proxies" || document.hidden) return;
  if (Date.now() - lastAutoRetest < 60_000) return;
  const group = groups[proxyGroupIndex];
  if (!group || !group.now) return;
  const node = (group.nodes || []).find((item) => item.name === group.now);
  if (!node || proxyIsGroup(node.name)) return;
  const stamp = nodeDelayUpdated[group.name] && nodeDelayUpdated[group.name][node.name];
  const age = stamp ? Date.now() - new Date(stamp).getTime() : Infinity;
  if (Number.isFinite(age) && age < 120_000) return;
  lastAutoRetest = Date.now();
  try {
    const res = demo ? await demoApi("test_node_delay", node.name) : await api("test_node_delay", node.name);
    const delay = res && res.ok ? (Number(res.delay) || 0) : 0;
    const reason = res && res.ok ? (delay ? "" : "timeout") : String((res && res.error) || "test failed");
    groupDelays[group.name] = groupDelays[group.name] || {};
    groupDelays[group.name][node.name] = delay;
    nodeDelayUpdated[group.name] = nodeDelayUpdated[group.name] || {};
    nodeDelayUpdated[group.name][node.name] = new Date().toISOString();
    recordDelayHistory(group.name, { [node.name]: delay }, { [node.name]: reason });
    updateProxyNodeCards();
    updateGroupPane();
    await applyProxyStrategy();
  } catch (e) {
    groupDelays[group.name] = groupDelays[group.name] || {};
    groupDelays[group.name][node.name] = 0;
    nodeDelayUpdated[group.name] = nodeDelayUpdated[group.name] || {};
    nodeDelayUpdated[group.name][node.name] = new Date().toISOString();
    recordDelayHistory(group.name, { [node.name]: 0 }, { [node.name]: String(e) });
  }
}

function renderProxyNodeList() {
  const box = $("#proxy-node-list");
  const group = groups[proxyGroupIndex];
  if (!box || !group) return;
  const scrollTop = box.scrollTop;
  const query = proxySearch.trim().toLowerCase();
  const nodes = (group.nodes || []).filter((node) => {
    const isGroup = proxyIsGroup(node.name);
    if (proxyFilter === "nodes" && isGroup) return false;
    if (proxyFilter === "groups" && !isGroup) return false;
    return !query || node.name.toLowerCase().includes(query);
  });
  if (!nodes.length) {
    box.innerHTML = `<div class="proxy-node-empty">${query ? "找不到符合的節點或策略組。" : "此策略組沒有可顯示的節點。"}</div>`;
    return;
  }
  const shown = nodes.slice(0, proxyNodeLimit);
  box.innerHTML = shown.map((node) => {
    const isGroup = proxyIsGroup(node.name);
    const active = node.name === group.now;
    const type = isGroup ? "策略組" : (node.type || "節點");
    return `
      <div class="node${active ? " active" : ""}" role="button" tabindex="0" data-group="${esc(group.name)}" data-node="${esc(node.name)}" title="${esc(node.name)}" data-no-i18n-attrs>
        <span class="node-state">${active ? "✓" : isGroup ? "↗" : ""}</span>
        <span class="node-copy">
          <span class="node-name" data-no-i18n>${esc(node.name)}</span>
          <span class="node-type">${esc(type)}</span>
        </span>
        <span class="node-meta">
          ${active ? '<span class="node-active-label">使用中</span>' : ""}
          ${delayBadge(group.name, node)}
          ${qualityBadge(group.name, node.name)}
          <button class="node-retest" data-retest-node="${esc(node.name)}" title="重新測試此節點">重測</button>
        </span>
      </div>`;
  }).join("") + (nodes.length > shown.length ? `<button class="btn ghost proxy-node-more" data-node-more>顯示更多（還剩 ${nodes.length - shown.length} 個）</button>` : "");
  box.scrollTop = scrollTop;
}

function updateProxyNodeCards() {
  const box = $("#proxy-node-list");
  const group = groups[proxyGroupIndex];
  if (!box || !group) return;
  const query = proxySearch.trim().toLowerCase();
  const nodes = (group.nodes || []).filter((node) => {
    const isGroup = proxyIsGroup(node.name);
    if (proxyFilter === "nodes" && isGroup) return false;
    if (proxyFilter === "groups" && !isGroup) return false;
    return !query || node.name.toLowerCase().includes(query);
  });
  const shown = nodes.slice(0, proxyNodeLimit);
  const cards = Array.from(box.querySelectorAll(".node"));
  if (cards.length !== shown.length || cards.some((card, index) => card.dataset.node !== shown[index].name)) {
    renderProxyNodeList();
    return;
  }
  cards.forEach((card, index) => {
    const node = shown[index];
    const active = node.name === group.now;
    const type = proxyIsGroup(node.name) ? "策略組" : (node.type || "節點");
    card.classList.toggle("active", active);
    const state = card.querySelector(".node-state");
    const kind = card.querySelector(".node-type");
    if (state) state.textContent = active ? "✓" : proxyIsGroup(node.name) ? "↗" : "";
    if (kind) kind.textContent = type;
    const meta = card.querySelector(".node-meta");
    if (meta) {
      const metaHtml = `${active ? '<span class="node-active-label">使用中</span>' : ""}${delayBadge(group.name, node)}${qualityBadge(group.name, node.name)}<button class="node-retest" data-retest-node="${esc(node.name)}" title="重新測試此節點">重測</button>`;
      if (meta._lastHtml !== metaHtml) {
        meta._lastHtml = metaHtml;
        meta.innerHTML = metaHtml;
      }
    }
  });
}

function updateGroupPane() {
  const pane = document.querySelector(".proxy-group-list");
  if (!pane) return false;
  const items = Array.from(pane.querySelectorAll(".proxy-group-item"));
  if (items.length !== groups.length) return false;
  for (let index = 0; index < groups.length; index += 1) {
    const item = items[index];
    const group = groups[index];
    if (!item || item.dataset.selectGroup !== String(index)) return false;
    const now = proxyEffectiveNode(group);
    const activeNode = (group.nodes || []).find((node) => node.name === group.now);
    item.classList.toggle("active", index === proxyGroupIndex);
    const name = item.querySelector(".proxy-group-name");
    const type = item.querySelector(".proxy-type");
    const copy = item.querySelector(".proxy-group-now");
    if (name) name.textContent = group.name;
    if (type) type.textContent = group.type || "";
    if (copy) {
      const copyHtml = `出口：<b data-no-i18n>${esc(now)}</b>${activeNode ? " · " + delayBadge(group.name, activeNode) : ""}`;
      if (copy._lastHtml !== copyHtml) {
        copy._lastHtml = copyHtml;
        copy.innerHTML = copyHtml;
      }
    }
  }
  return true;
}

function renderGroups() {
  const box = $("#groups");
  const empty = $("#proxies-empty");
  if (!groups.length) {
    box.innerHTML = "";
    empty.classList.remove("hidden");
    empty.textContent = state && state.running ? "此配置中沒有策略組（proxy-groups）。" : "核心未啟動。";
    return;
  }
  empty.classList.add("hidden");
  const group = groups[proxyGroupIndex] || groups[0];
  const chain = proxyChainFor(group);
  const effective = proxyEffectiveNode(group);
  const currentType = group.type || "Selector";
  box.innerHTML = `
    <div class="proxy-summary card">
      <div class="proxy-summary-main">
        <div class="eyebrow">目前策略組</div>
        <h2 data-no-i18n>${esc(group.name)}</h2>
        <div class="proxy-chain">${chain.map((part, index) => `<span class="proxy-chain-part${index === chain.length - 1 ? " final" : ""}" data-no-i18n>${esc(part)}</span>`).join('<span class="proxy-arrow">→</span>')}</div>
      </div>
      <div class="proxy-summary-node">
        <span class="proxy-summary-label">實際出口</span>
        <strong data-no-i18n>${esc(effective)}</strong>
        <span class="proxy-summary-type">${esc(currentType)}</span>
      </div>
      <button class="btn primary" data-test="${proxyGroupIndex}" data-test-label="測速目前組">測速目前組</button>
    </div>
    <div class="proxy-workspace">
      <aside class="proxy-group-pane card">
        <div class="proxy-pane-head"><span>策略組</span><span class="proxy-count">${groups.length}</span></div>
        <div class="proxy-group-list">
          ${groups.map((g, index) => {
            const now = proxyEffectiveNode(g);
            const isActive = index === proxyGroupIndex;
            return `<button class="proxy-group-item${isActive ? " active" : ""}" data-select-group="${index}">
              <span class="proxy-group-top"><span class="proxy-group-name" data-no-i18n>${esc(g.name)}</span><span class="proxy-type">${esc(g.type || "Selector")}</span></span>
              <span class="proxy-group-now">出口：<b data-no-i18n>${esc(now)}</b></span>
            </button>`;
          }).join("")}
        </div>
      </aside>
      <section class="proxy-node-pane card">
        <div class="proxy-node-head">
          <div>
            <div class="proxy-node-title" data-no-i18n>${esc(group.name)}</div>
            <div class="proxy-node-subtitle">目前：<b data-no-i18n>${esc(group.now || "—")}</b>${effective !== group.now ? ` · 實際出口：<b data-no-i18n>${esc(effective)}</b>` : ""}</div>
          </div>
          <div class="proxy-node-actions">
            <input id="proxy-node-search" class="proxy-search" type="search" placeholder="搜尋節點…" value="${esc(proxySearch)}">
            <button class="btn ghost small" data-test="${proxyGroupIndex}" data-test-label="測速">測速</button>
          </div>
        </div>
        <div class="proxy-filters">
          <button class="proxy-filter${proxyFilter === "all" ? " active" : ""}" data-node-filter="all">全部</button>
          <button class="proxy-filter${proxyFilter === "nodes" ? " active" : ""}" data-node-filter="nodes">節點</button>
          <button class="proxy-filter${proxyFilter === "groups" ? " active" : ""}" data-node-filter="groups">策略組</button>
        </div>
        <div class="proxy-strategy-row">
          <span>切換策略</span>
          ${[
            ["fixed", "固定節點"],
            ["auto", "自動選擇"],
            ["lowest", "最低延遲"],
          ].map(([key, label]) => `<button class="proxy-filter${proxyStrategy(group.name) === key ? " active" : ""}" data-proxy-strategy="${key}">${label}</button>`).join("")}
        </div>
        <div id="proxy-node-list" class="node-list"></div>
      </section>
    </div>`;
  renderProxyNodeList();
}

/* ---------- VPN ---------- */

function vpnTypeLabel(type) {
  const key = String(type || "").toLowerCase();
  if (key === "pptp") return "PPTP";
  if (key === "l2tp") return "L2TP";
  if (key === "ikev2") return "IKEv2";
  if (key === "sstp") return "SSTP";
  if (key === "automatic") return "自動";
  return String(type || "");
}

function vpnStatusInfo(item) {
  const status = String(item && item.status || "").toLowerCase();
  if (item && item.connected) return { label: "已連線", cls: "on" };
  if (status === "connecting" || status === "authenticating") return { label: "連線中", cls: "warn" };
  if (status === "disconnecting") return { label: "斷線中", cls: "warn" };
  return { label: "未連線", cls: "" };
}

function renderNetworkMode() {
  const mode = (state && state.network_mode) || "coexist";
  $$(".network-mode-btn").forEach((button) => {
    button.classList.toggle("active", button.dataset.networkMode === mode);
  });
}

function renderVpnAdvanced() {
  const available = !!(vpnData && vpnData.ok && vpnData.supported !== false);
  const advanced = vpnData && vpnData.advanced ? vpnData.advanced : {};
  [["metered", "allow_metered"], ["roaming", "allow_roaming"]].forEach(([setting, key]) => {
    const btn = $(`#toggle-vpn-${setting}`);
    if (!btn) return;
    const value = available && !!advanced[key];
    btn.setAttribute("aria-checked", value ? "true" : "false");
    btn.disabled = !available || vpnAdvancedBusy;
  });
  const autoProxy = $("#toggle-vpn-auto-proxy");
  if (autoProxy) {
    const value = available && !!(vpnData.settings && vpnData.settings.disable_system_proxy);
    autoProxy.setAttribute("aria-checked", value ? "true" : "false");
    autoProxy.disabled = !available || vpnAdvancedBusy;
  }
  const restoreProxy = $("#toggle-vpn-restore-proxy");
  if (restoreProxy) {
    const value = available && !!(vpnData.settings && vpnData.settings.restore_system_proxy);
    restoreProxy.setAttribute("aria-checked", value ? "true" : "false");
    restoreProxy.disabled = !available || vpnAdvancedBusy;
  }
}

function vpnPendingLabel(pending) {
  if (pending === "connecting") return "連線中…";
  if (pending === "disconnecting") return "斷線中…";
  if (pending === "deleting" || pending === "forgetting") return "處理中…";
  return "";
}

async function refreshVpn(silent = false) {
  if (vpnRefreshing) {
    vpnRefreshQueued = true;
    return vpnData;
  }
  vpnRefreshing = true;
  const btn = $("#btn-vpn-refresh");
  if (btn && !silent) {
    btn.disabled = true;
    btn.textContent = "讀取中…";
  }
  try {
    const res = demo ? await demoApi("vpn_list") : await api("vpn_list");
    vpnData = res || { ok: false, supported: true, connections: [], error: "無法讀取 Windows VPN" };
    renderVpnPage();
    return vpnData;
  } catch (e) {
    vpnData = { ok: false, supported: true, connections: [], error: String(e) };
    renderVpnPage();
    if (!silent) toast(String(e), "error");
    return vpnData;
  } finally {
    vpnRefreshing = false;
    if (btn && !silent) {
      btn.disabled = false;
      btn.textContent = "重新整理";
    }
    if (vpnRefreshQueued) {
      vpnRefreshQueued = false;
      refreshVpn(true).catch(() => {});
    }
  }
}

function renderVpnWarning(connected = null) {
  const warning = $("#vpn-warning");
  if (!warning) return;
  if (connected === null) {
    const connections = vpnData && Array.isArray(vpnData.connections) ? vpnData.connections : [];
    connected = connections.filter((item) => item.connected);
  }
  const conflict = !!(connected.length && state && state.sys_proxy);
  warning.classList.toggle("hidden", !conflict);
  warning.textContent = conflict
    ? "VPN 與系統代理同時開啟，路由可能衝突。建議只保留其中一種接管方式。"
    : "";
}

function renderVpnPage() {
  const box = $("#vpn-list");
  const summary = $("#vpn-summary");
  const warning = $("#vpn-warning");
  if (!box || !summary || !warning) return;
  renderVpnAdvanced();

  const connections = vpnData && Array.isArray(vpnData.connections) ? vpnData.connections : [];
  const connected = connections.filter((item) => item.connected);
  renderVpnWarning(connected);

  let summaryText;
  let html;
  if (vpnData && vpnData.supported === false) {
    summaryText = "Windows VPN 無法使用。";
    html = '<div class="vpn-empty">此功能僅支援 Windows 內建 VPN。</div>';
  } else if (vpnData && vpnData.ok === false) {
    summaryText = "讀取 VPN 失敗。";
    html = `<div class="vpn-empty">${esc(vpnData.error || "無法讀取 Windows VPN")}</div>`;
  } else {
    summaryText = connected.length
      ? "已連線 VPN：" + connected.length
      : connections.length
        ? "目前沒有 VPN 連線。"
        : "尚未建立 VPN 連線。";
    if (!connections.length) {
      html = '<div class="vpn-empty">尚未建立 VPN 連線。點「新增 VPN」建立設定。</div>';
    } else {
      html = connections.map((item) => {
        const pending = vpnPending.get(item.name) || "";
        const busy = !!pending;
        const status = busy ? { label: vpnPendingLabel(pending), cls: "warn" } : vpnStatusInfo(item);
        const detail = [vpnTypeLabel(item.type), item.credential_saved ? "Windows 已安全儲存登入資訊" : "首次連線需輸入密碼"].filter(Boolean).join(" · ");
        const disabled = busy ? " disabled" : "";
        return `<div class="vpn-row${busy ? " busy" : ""}" data-vpn-name="${esc(item.name)}"${busy ? ' aria-busy="true"' : ""}>
      <div class="vpn-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l7 3v5c0 4.5-2.9 8.2-7 10-4.1-1.8-7-5.5-7-10V6l7-3z"/><path d="M9.5 12.5l1.7 1.7 3.5-3.8"/></svg>
      </div>
      <div class="vpn-copy">
        <div class="vpn-name" data-no-i18n data-no-i18n-attrs title="${esc(item.name)}">${esc(item.name)}</div>
        <div class="vpn-meta"><span data-no-i18n>${esc(item.server || "—")}</span>${detail ? " · " + esc(detail) : ""}</div>
      </div>
      <span class="vpn-status ${status.cls}">${status.label}</span>
      <div class="vpn-actions">
        ${item.credential_saved && !item.connected ? `<button class="btn ghost small" data-vpn-action="forget_credentials" data-vpn-name="${esc(item.name)}"${disabled}>清除憑證</button>` : ""}
        ${!item.connected ? `<button class="btn ghost small" data-vpn-action="edit" data-vpn-name="${esc(item.name)}" data-vpn-server="${esc(item.server)}" data-vpn-type="${esc(item.type)}"${disabled}>編輯</button>` : ""}
        ${!item.connected ? `<button class="btn ghost small" data-vpn-action="delete" data-vpn-name="${esc(item.name)}"${disabled}>刪除</button>` : ""}
        <button class="btn ghost small" data-vpn-action="${item.connected ? "disconnect" : "connect"}" data-vpn-name="${esc(item.name)}"${disabled}>${item.connected ? "斷開" : "連線"}</button>
      </div>
    </div>`;
      }).join("");
    }
  }
  summary.textContent = summaryText;
  // The state poll calls renderAll(); rebuild the VPN list only when it changes
  // or a pending transition starts/finishes.
  const pendingKey = Array.from(vpnPending.entries())
    .map(([name, pendingState]) => `${name}:${pendingState}`)
    .sort()
    .join("|");
  const cacheKey = pendingKey + "\n" + html;
  if (cacheKey !== lastVpnHtml || box.innerHTML !== html) {
    lastVpnHtml = cacheKey;
    box.innerHTML = html;
  }
}
let lastVpnHtml = "";

async function vpnAction(name, action, button = null) {
  if (action === "edit") {
    openVpnProfileModal("edit", {
      name,
      server: button?.dataset.vpnServer || "",
      type: button?.dataset.vpnType || "Pptp",
    });
    return;
  }
  if (!name || vpnPending.has(name)) return;
  const pendingState = action === "connect" ? "connecting"
    : action === "disconnect" ? "disconnecting"
      : action === "delete" ? "deleting"
        : action === "forget_credentials" ? "forgetting"
          : "";
  if (!pendingState) return;
  if (action === "delete" && !confirm(tr("確定刪除 VPN？") + "\n" + name)) return;
  vpnPending.set(name, pendingState);
  renderVpnPage();
  try {
    if (action === "delete") {
      const res = demo ? await demoApi("vpn_delete", name) : await api("vpn_delete", name);
      if (!res || !res.ok) toast((res && res.error) || "刪除 VPN 失敗", "error");
      else toast("VPN 已刪除", "ok");
      return;
    }
    const res = demo ? await demoApi("vpn_" + action, name) : await api("vpn_" + action, name);
    if (res && res.needs_credentials) {
      if (res.stale_credentials) toast("VPN 憑證已失效，請重新輸入密碼", "error");
      openVpnCredentialModal(name, res.username || "");
      return;
    }
    if (!res || !res.ok) {
      toast((res && res.error) || "VPN 操作失敗", "error");
      return;
    }
    if (action === "connect") {
      if (res.warning) toast(res.warning, "error");
      else toast("VPN 已連線並通過網路驗證", "ok");
    } else if (action === "forget_credentials") toast("VPN 憑證已清除", "ok");
    else toast("VPN 已斷開", "ok");
  } catch (e) {
    toast(String(e), "error");
  } finally {
    vpnPending.delete(name);
    renderVpnPage();
    refreshVpn(true).catch(() => {});
  }
}

function openVpnCredentialModal(name, username = "") {
  pendingVpnCredential = { name };
  $("#vpn-credential-name").textContent = name;
  $("#vpn-credential-user").value = username || "";
  $("#vpn-credential-password").value = "";
  $("#vpn-credential-remember").checked = true;
  $("#vpn-credential-error").textContent = "";
  $("#vpn-credential-error").classList.add("hidden");
  $("#vpn-credential-modal").classList.remove("hidden");
  window.setTimeout(() => {
    const target = username ? $("#vpn-credential-password") : $("#vpn-credential-user");
    if (target) target.focus();
  }, 0);
}

function closeVpnCredentialModal() {
  $("#vpn-credential-modal").classList.add("hidden");
  $("#vpn-credential-password").value = "";
  pendingVpnCredential = null;
}

async function submitVpnCredentials(ev) {
  ev.preventDefault();
  if (vpnCredSubmitting || !pendingVpnCredential) return;
  const username = $("#vpn-credential-user").value.trim();
  const password = $("#vpn-credential-password").value;
  const remember = $("#vpn-credential-remember").checked;
  const errorBox = $("#vpn-credential-error");
  const btn = $("#btn-submit-vpn-credential");
  if (!username || !password) {
    errorBox.textContent = "請輸入 VPN 使用者名稱與密碼";
    errorBox.classList.remove("hidden");
    return;
  }
  const name = pendingVpnCredential.name;
  if (vpnPending.has(name)) return;
  vpnCredSubmitting = true;
  vpnPending.set(name, "connecting");
  renderVpnPage();
  btn.disabled = true;
  btn.textContent = "連線中…";
  errorBox.classList.add("hidden");
  try {
    const res = demo
      ? await demoApi("vpn_connect_with_credentials", name, username, password, remember)
      : await api("vpn_connect_with_credentials", name, username, password, remember);
    if (!res || !res.ok) {
      errorBox.textContent = (res && res.error) || "VPN 操作失敗";
      errorBox.classList.remove("hidden");
      return;
    }
    closeVpnCredentialModal();
    if (res.warning) {
      toast(res.warning, "error");
    } else if (res.credentials_saved) {
      toast("VPN 已連線，登入資訊已保存並通過網路驗證", "ok");
    } else {
      toast("VPN 已連線並通過網路驗證", "ok");
    }
  } catch (e) {
    errorBox.textContent = String(e);
    errorBox.classList.remove("hidden");
  } finally {
    vpnCredSubmitting = false;
    vpnPending.delete(name);
    renderVpnPage();
    btn.disabled = false;
    btn.textContent = "連線";
    refreshVpn(true).catch(() => {});
  }
}

function openVpnProfileModal(mode, item = {}) {
  pendingVpnProfile = { mode };
  const editing = mode === "edit";
  $("#vpn-profile-title").textContent = editing ? "編輯 VPN 連線" : "新增 VPN 連線";
  $("#vpn-profile-name").value = item.name || "";
  $("#vpn-profile-name").disabled = editing;
  $("#vpn-profile-server").value = item.server || "";
  const type = String(item.type || "pptp").toLowerCase();
  $("#vpn-profile-type").value = type === "pptp" || type === "l2tp" || type === "ikev2" || type === "sstp" || type === "automatic" ? type : "pptp";
  $("#vpn-profile-error").textContent = "";
  $("#vpn-profile-error").classList.add("hidden");
  $("#vpn-profile-modal").classList.remove("hidden");
  window.setTimeout(() => $(editing ? "#vpn-profile-server" : "#vpn-profile-name")?.focus(), 0);
}

function closeVpnProfileModal() {
  $("#vpn-profile-modal").classList.add("hidden");
  pendingVpnProfile = null;
  $("#vpn-profile-name").disabled = false;
}

async function submitVpnProfile(ev) {
  ev.preventDefault();
  if (!pendingVpnProfile) return;
  const name = $("#vpn-profile-name").value.trim();
  const server = $("#vpn-profile-server").value.trim();
  const type = $("#vpn-profile-type").value;
  const errorBox = $("#vpn-profile-error");
  const btn = $("#btn-submit-vpn-profile");
  if (!name || !server) {
    errorBox.textContent = "請輸入 VPN 名稱與伺服器位址";
    errorBox.classList.remove("hidden");
    return;
  }
  btn.disabled = true;
  errorBox.classList.add("hidden");
  const mode = pendingVpnProfile.mode;
  try {
    const res = mode === "edit"
      ? (demo ? await demoApi("vpn_edit", name, server, type) : await api("vpn_edit", name, server, type))
      : (demo ? await demoApi("vpn_add", name, server, type) : await api("vpn_add", name, server, type));
    if (!res || !res.ok) {
      errorBox.textContent = (res && res.error) || "儲存 VPN 失敗";
      errorBox.classList.remove("hidden");
      return;
    }
    closeVpnProfileModal();
    toast(mode === "edit" ? "VPN 已更新" : "VPN 已新增", "ok");
    await refreshVpn(true);
  } catch (e) {
    errorBox.textContent = String(e);
    errorBox.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

async function setVpnAdvanced(setting, enabled) {
  if (vpnAdvancedBusy || !vpnData || !vpnData.ok || vpnData.supported === false) return;
  const btn = $(`#toggle-vpn-${setting}`);
  const key = setting === "metered" ? "allow_metered" : "allow_roaming";
  vpnAdvancedBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute("aria-checked", enabled ? "true" : "false");
  }
  try {
    const res = setting === "auto_proxy"
      ? (demo ? await demoApi("vpn_set_auto_proxy", enabled) : await api("vpn_set_auto_proxy", enabled))
      : setting === "restore_proxy"
        ? (demo ? await demoApi("vpn_set_restore_proxy", enabled) : await api("vpn_set_restore_proxy", enabled))
        : (demo ? await demoApi("vpn_set_advanced", setting, enabled) : await api("vpn_set_advanced", setting, enabled));
    if (!res || !res.ok) {
      toast((res && res.error) || "VPN 進階設定更新失敗", "error");
      return;
    }
    if (setting === "auto_proxy") {
      if (!vpnData.settings) vpnData.settings = {};
      vpnData.settings.disable_system_proxy = enabled;
      toast("VPN 自動代理設定已更新", "ok");
      return;
    }
    if (setting === "restore_proxy") {
      if (!vpnData.settings) vpnData.settings = {};
      vpnData.settings.restore_system_proxy = enabled;
      toast("VPN 代理恢復設定已更新", "ok");
      return;
    }
    if (res.pending) {
      if (!vpnData.advanced) vpnData.advanced = {};
      vpnData.advanced[key] = enabled;
      toast(res.message || "請在 Windows 的 UAC 提示中允許變更。", "ok");
      window.setTimeout(async () => {
        await refreshVpn(true);
        const actual = !!(vpnData && vpnData.advanced && vpnData.advanced[key]);
        toast(actual === enabled ? "VPN 進階設定已套用" : "VPN 進階設定未變更（可能取消了 UAC）", actual === enabled ? "ok" : "error");
      }, 2600);
      window.setTimeout(() => refreshVpn(true), 5200);
    } else {
      toast("VPN 進階設定已更新", "ok");
      await refreshVpn(true);
    }
  } catch (e) {
    toast(String(e), "error");
  } finally {
    vpnAdvancedBusy = false;
    renderVpnAdvanced();
  }
}

function startVpnPolling() {
  if (vpnRefreshTimer !== null) window.clearInterval(vpnRefreshTimer);
  vpnRefreshTimer = window.setInterval(() => {
    if (page === "vpn" && !document.hidden && !vpnRefreshing) refreshVpn(true);
  }, 30000);
}

function stopVpnPolling() {
  if (vpnRefreshTimer !== null) {
    window.clearInterval(vpnRefreshTimer);
    vpnRefreshTimer = null;
  }
}

/* ---------- logs ---------- */

async function refreshLogs(useCache = false) {
  if (logsBusy) return;
  logsBusy = true;
  try {
    if (!useCache || !cachedLogLines) {
      const res = demo ? await demoApi("get_logs") : await api("get_logs");
      cachedLogLines = (res && res.lines) || [];
    }
    const rawLines = cachedLogLines;
    const query = logSearch.trim().toLowerCase();
    const filtered = rawLines.filter((line) => {
      const problem = LOG_PROBLEM_RE.test(line);
      if (logOnlyProblems && !problem) return false;
      return !query || String(line).toLowerCase().includes(query);
    });
    const lines = [];
    for (const line of filtered) {
      const previous = lines[lines.length - 1];
      if (previous && previous.text === line) previous.count += 1;
      else lines.push({ text: line, count: 1 });
    }
    const box = $("#logbox");
    const html = lines.length
      ? lines.map((item) => {
        const cls = LOG_ERROR_RE.test(item.text) ? "log-error" : LOG_WARN_RE.test(item.text) ? "log-warn" : "";
        return `<span class="${cls}">${esc(item.text)}${item.count > 1 ? esc(`  ×${item.count}`) : ""}</span>`;
      }).join("\n")
      : "（尚無符合條件的日誌）";
    if (html !== lastLogHtml) {
      box.innerHTML = html;
      lastLogHtml = html;
    }
    if ($("#log-autoscroll").checked) box.scrollTop = box.scrollHeight;
  } catch (e) { /* ignore */ }
  finally {
    logsBusy = false;
  }
}

/* ---------- network diagnostics ---------- */

function renderNetworkDiagnostics(data) {
  const box = $("#network-diagnostics-result");
  if (!box) return;
  if (!data || !data.ok) {
    box.textContent = (data && data.error) || "診斷失敗";
    return;
  }
  const status = (ok, good, bad) => `<span class="${ok ? "ok" : "bad"}">${ok ? good : bad}</span>`;
  const issues = Array.isArray(data.issues) && data.issues.length
    ? data.issues.map((item) => `• ${esc(item.message)} ×${Number(item.count || 0)}`).join("\n")
    : "• 未發現重複網路錯誤";
  box.innerHTML = [
    `IPv6 路由：${status(data.ipv6_route, "可用", "不可用")}`,
    `IPv6 實際連線：${status(data.ipv6_connectivity, "成功", "失敗")}`,
    `DNS 查詢：${status(data.dns_ok, "成功", "失敗")}`,
    `系統 DNS：${esc((data.dns_servers || []).join(", ") || "未設定")}`,
    `DNS 解析出口：${esc(data.dns_resolver_ip || "未取得")}`,
    `代理出口：${esc(data.proxy_egress_ip || "未取得")}`,
    `DoH 範本：${Number(data.doh_templates || 0)} 個${data.doh_templates ? "（可能與核心 DNS 衝突）" : ""}`,
    `DoT 範本：${Number(data.dot_templates || 0)} 個`,
    data.dns_encryption_conflict ? '<span class="warn">同時偵測到 DoH 與 DoT，建議只保留一種加密 DNS。</span>' : "",
    data.ipv6_preferred && !data.ipv6_connectivity ? '<span class="warn">DNS 優先回傳 IPv6，但 IPv6 不可用。</span>' : "",
    data.dns_leak_confirmed ? '<span class="bad">DNS 解析出口與代理出口不同，可能存在 DNS 洩漏。</span>' : "",
    data.dns_leak_suspected && !data.dns_leak_confirmed ? '<span class="warn">可能存在 DNS 洩漏：系統代理開啟，但 DNS 伺服器不是本機。</span>' : "",
    "\n重複網路事件：",
    issues,
  ].filter(Boolean).join("\n");
}

async function runNetworkDiagnostics() {
  const btn = $("#btn-network-diagnostics");
  if (btn) { btn.disabled = true; btn.textContent = "診斷中…"; }
  try {
    const data = demo ? await demoApi("network_diagnostics") : await api("network_diagnostics");
    renderNetworkDiagnostics(data);
  } catch (e) {
    if ($("#network-diagnostics-result")) $("#network-diagnostics-result").textContent = String(e);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "執行診斷"; }
  }
}

async function resetNetwork(btn) {
  if (!btn) return;
  if (!confirm(tr("這會斷開所有 VPN 連線、關閉並還原系統代理、把 DNS 與 IPv6 設回系統預設，然後重載核心。要繼續嗎？"))) return;
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = tr("重置中…");
  try {
    const res = demo ? await demoApi("reset_network") : await api("reset_network");
    if (!res || !res.ok) {
      const warnings = (res && res.warnings) || [];
      toast((res && res.error) || warnings.join("；") || "網路重置失敗", "error");
    } else {
      const parts = [];
      const vpnCount = (res.vpn_disconnected || []).length;
      if (vpnCount) parts.push(`${tr("已斷開 VPN 連線")}: ${vpnCount}`);
      if (res.proxy_restored) parts.push(tr("系統代理已還原"));
      if (res.dns_flushed) parts.push(tr("DNS 快取已清除"));
      if (res.core_reloaded) parts.push(tr("核心已重載"));
      toast("網路已重置", "ok", parts.join(" · ") || undefined);
      const warnings = res.warnings || [];
      if (warnings.length) toast("部分步驟未完成", "error", warnings.join("；"));
    }
    await refreshState();
    await runNetworkDiagnostics();
  } catch (e) {
    toast(String(e), "error");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function repairNetwork(action, btn) {
  if (!btn) return;
  btn.disabled = true;
  try {
    const res = demo ? await demoApi("network_repair", action) : await api("network_repair", action);
    if (!res || !res.ok) toast((res && res.error) || "網路修復失敗", "error");
    else {
      toast("網路修復已套用", "ok");
      await refreshState();
      await runNetworkDiagnostics();
    }
  } catch (e) { toast(String(e), "error"); }
  finally { btn.disabled = false; }
}

async function disableVpnsForProxy() {
  try {
    const res = demo ? await demoApi("vpn_list") : await api("vpn_list");
    const connected = (res && res.connections || []).filter((item) => item.connected);
    if (!connected.length) return true;
    if (!confirm(tr("VPN 目前連線中。開啟系統代理前要斷開 VPN 嗎？"))) return false;
    for (const item of connected) {
      const result = demo ? await demoApi("vpn_disconnect", item.name) : await api("vpn_disconnect", item.name);
      if (!result || !result.ok) {
        toast((result && result.error) || "VPN 斷線失敗", "error");
        return false;
      }
    }
    return true;
  } catch (e) {
    toast(String(e), "error");
    return false;
  }
}

/* ---------- page nav ---------- */

function switchPage(name) {
  page = name;
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
  $$(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  if (name === "proxies") refreshGroups();
  if (name === "vpn") {
    if (vpnData) renderVpnPage();
    refreshVpn(true);
    startVpnPolling();
  } else {
    stopVpnPolling();
  }
  if (name === "logs") refreshLogs();
  if (name === "settings") renderAll();
  if (name === "stats") {
    if (state && state.running) refreshGroups();
    renderStatsPage();
    tickLive();
    checkUsageLimits();
  }
}

function bindNav() {
  $$(".nav-item").forEach((b) => b.addEventListener("click", () => switchPage(b.dataset.page)));
}

/* ---------- actions ---------- */

function bindActions() {
  $("#btn-toggle-core").addEventListener("click", async () => {
    const btn = $("#btn-toggle-core");
    btn.disabled = true;
    try {
      const res = state && state.running ? await api("stop_core") : await api("start_core");
      if (res && res.ok === false) toast(res.error || "操作失敗", "error");
      prevTotals = null;
      sparkDown = []; sparkUp = [];
      await refreshState();
      if (page === "proxies") await refreshGroups();
    } catch (e) { toast(String(e), "error"); }
    btn.disabled = false;
  });

  $("#sw-sysproxy").addEventListener("change", async (ev) => {
    const target = ev.currentTarget;
    if (!target) return;
    const on = target.checked;
    target.disabled = true;
    try {
      if (on && !(await disableVpnsForProxy())) {
        target.checked = false;
        return;
      }
      const res = await api("set_system_proxy", on);
      if (res && res.ok === false) toast(res.error || "系統代理設定失敗", "error");
      else if (!on && res && res.needs_relogin) {
        toast("系統代理已關閉，但 Windows 尚未套用", "error");
        showProxyBanner(tr("Windows 仍在保留系統代理設定，需要重新登入（或重開機）才會真正關閉。"));
      } else {
        toast(on ? "系統代理已開啟" : "系統代理已關閉", "ok");
        showProxyBanner("");
      }
      await refreshState();
      await refreshEgress(true);
      target.checked = !!(state && state.sys_proxy);
    } catch (e) {
      toast(String(e), "error");
      target.checked = !!(state && state.sys_proxy);
    }
    finally { target.disabled = false; }
  });

  $("#mode-seg").addEventListener("click", async (ev) => {
    const target = ev.target;
    const b = target.closest("button[data-mode]");
    if (!b) return;
    const mode = b.dataset.mode;
    const res = await api("set_mode", mode);
    if (res && res.ok === false) toast(res.error || "切換失敗", "error");
    await refreshState();
  });

  $("#btn-update-profile").addEventListener("click", async () => {
    if (!state || !state.active_profile) return;
    const btn = $("#btn-update-profile");
    btn.disabled = true; btn.textContent = "更新中…";
    try {
      const res = await api("update_profile", state.active_profile.id);
      if (res && res.ok === false) toast(res.error || "更新失敗", "error");
      else {
        addEvent("subscription", "訂閱已更新", state && state.active_profile ? state.active_profile.name : "");
        toast("訂閱已更新", "ok");
      }
      await refreshState();
    } catch (e) { toast(String(e), "error"); }
    btn.textContent = "更新訂閱";
  });

  $("#groups").addEventListener("click", async (ev) => {
    const target = ev.target;
    const groupButton = target.closest("[data-select-group]");
    if (groupButton) {
      proxyGroupIndex = Number(groupButton.dataset.selectGroup) || 0;
      proxyNodeLimit = 240;
      renderGroups();
      return;
    }
    const filterButton = target.closest("[data-node-filter]");
    if (filterButton) {
      proxyFilter = filterButton.dataset.nodeFilter || "all";
      proxyNodeLimit = 240;
      renderGroups();
      return;
    }
    const strategyButton = target.closest("[data-proxy-strategy]");
    if (strategyButton) {
      const group = groups[proxyGroupIndex];
      if (group) setProxyStrategy(group.name, strategyButton.dataset.proxyStrategy);
      return;
    }
    const t = target.closest("button[data-test]");
    if (t) {
      const g = groups[Number(t.dataset.test)];
      if (!g) return;
      if (groupTestState && groupTestState.groupName === g.name) cancelGroupTest();
      else runGroupTest(g);
      return;
    }
    const more = target.closest("[data-node-more]");
    if (more) {
      proxyNodeLimit += 240;
      more.remove();
      renderProxyNodeList();
      return;
    }
    const retest = target.closest("[data-retest-node]");
    if (retest) {
      retest.disabled = true;
      retest.textContent = "測試中";
      try {
        const res = demo ? await demoApi("test_node_delay", retest.dataset.retestNode) : await api("test_node_delay", retest.dataset.retestNode);
        const group = groups[proxyGroupIndex];
        if (group) {
          const nodeName = (res && res.name) || retest.dataset.retestNode;
          const delay = res && res.ok ? (Number(res.delay) || 0) : 0;
          const reason = res && res.ok ? (delay ? "" : "timeout") : String((res && res.error) || "test failed");
          groupDelays[group.name] = groupDelays[group.name] || {};
          groupDelays[group.name][nodeName] = delay;
          nodeDelayUpdated[group.name] = nodeDelayUpdated[group.name] || {};
          nodeDelayUpdated[group.name][nodeName] = new Date().toISOString();
          recordDelayHistory(group.name, { [nodeName]: delay }, { [nodeName]: reason });
          renderGroups();
          await applyProxyStrategy();
        }
        if (res && res.ok) toast(res.delay > 0 ? "節點延遲：" + res.delay + " ms" : "節點逾時", res.delay > 0 ? "ok" : "error");
        else toast((res && res.error) || "節點測試失敗", "error");
      } catch (e) { toast(String(e), "error"); }
      finally { retest.disabled = false; retest.textContent = "重測"; }
      return;
    }
    if (target.closest("[data-retest-node]")) return;
    const n = target.closest(".node");
    if (n) {
      const res = demo ? await demoApi("select_proxy", n.dataset.group, n.dataset.node) : await api("select_proxy", n.dataset.group, n.dataset.node);
      if (res && res.ok === false) toast(res.error || "切換失敗", "error");
      else {
        const group = groups[proxyGroupIndex];
        if (group && proxyStrategy(group.name) === "fixed") {
          proxyFixedNodes[group.name] = n.dataset.node;
          saveProxyStrategy();
        }
        toast("已切換節點", "ok");
      }
      await refreshGroups();
    }
  });
  $("#groups").addEventListener("input", (ev) => {
    if (ev.target.id !== "proxy-node-search") return;
    proxySearch = ev.target.value;
    proxyNodeLimit = 240;
    renderProxyNodeList();
  });
  $("#groups").addEventListener("keydown", (ev) => {
    const node = ev.target.closest(".node");
    if (!node || ev.target.closest("[data-retest-node]")) return;
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    node.click();
  });

  $("#sub-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const url = $("#sub-url").value.trim();
    const name = $("#sub-name").value.trim();
    const err = $("#sub-error");
    err.classList.add("hidden");
    if (!/^https?:\/\//i.test(url)) {
      err.textContent = "請輸入 http(s):// 開頭的訂閱連結";
      err.classList.remove("hidden");
      return;
    }
    const btn = $("#btn-add-sub");
    btn.disabled = true; btn.textContent = "新增中…";
    try {
      const res = await api("add_subscription", url, name);
      if (res && res.ok === false) {
        err.textContent = res.error || "新增失敗";
        err.classList.remove("hidden");
      } else {
        $("#sub-url").value = ""; $("#sub-name").value = "";
        addEvent("subscription", "訂閱已新增", name || "遠端訂閱");
        toast("訂閱已新增並啟用", "ok");
        await refreshState();
        await refreshGroups();
      }
    } catch (e) { err.textContent = String(e); err.classList.remove("hidden"); }
    btn.disabled = false; btn.textContent = "新增";
  });

  $("#btn-import-file").addEventListener("click", async () => {
    try {
      const res = await api("import_profile");
      if (res && res.ok) {
        addEvent("subscription", "本機配置已匯入", "");
        toast("配置已匯入並啟用", "ok");
        await refreshState();
        await refreshGroups();
      } else if (res && res.error) toast(res.error, "error");
    } catch (e) { toast(String(e), "error"); }
  });

  $("#subscription-update-hours").addEventListener("change", async (ev) => {
    const target = ev.currentTarget;
    if (!target) return;
    try {
      const res = await api("set_subscription_auto_update", Number(target.value));
      if (!res || !res.ok) toast((res && res.error) || "保存自動更新設定失敗", "error");
      else toast("訂閱自動更新設定已保存", "ok");
      await refreshState();
    } catch (e) { toast(String(e), "error"); }
  });
  $("#btn-update-all-subscriptions").addEventListener("click", () => updateSubscriptionsNow(true));
  $("#btn-export-backup").addEventListener("click", async () => {
    try {
      const res = await api("export_backup");
      if (!res || !res.ok) toast((res && res.error) || "匯出備份失敗", "error");
      else toast("備份已匯出：", "ok", res.path);
    } catch (e) { toast(String(e), "error"); }
  });
  $("#btn-import-backup").addEventListener("click", async () => {
    if (!confirm(tr("還原備份會覆蓋目前的設定與訂閱。系統會先建立安全備份，確定繼續嗎？"))) return;
    try {
      const res = await api("import_backup");
      if (!res || !res.ok) {
        if (!(res && res.cancelled)) toast((res && res.error) || "還原備份失敗", "error");
        return;
      }
      toast("備份已還原，安全備份：", "ok", res.safety_backup);
      await refreshState();
      if (page === "proxies") await refreshGroups();
    } catch (e) { toast(String(e), "error"); }
  });

  $("#profile-list").addEventListener("click", async (ev) => {
    const target = ev.target;
    const btn = target.closest("button[data-act]");
    if (!btn) return;
    const row = btn.closest(".profile-row");
    const id = row && row.dataset.id;
    if (!id) return;
    const act = btn.dataset.act;

    if (act === "activate") {
      btn.disabled = true;
      const res = await api("set_active_profile", id);
      if (res && res.ok === false) toast(res.error || "啟用失敗", "error");
      else {
        addEvent("subscription", "已切換配置", row.querySelector(".name")?.textContent?.trim() || "");
        toast("已切換配置", "ok");
      }
      await refreshState();
      if (page === "proxies") await refreshGroups();
    } else if (act === "update") {
      btn.disabled = true; btn.textContent = "更新中…";
      const res = await api("update_profile", id);
      if (res && res.ok === false) toast(res.error || "更新失敗", "error");
      else {
        addEvent("subscription", "訂閱已更新", row.querySelector(".name")?.textContent?.trim() || "");
        toast("訂閱已更新", "ok");
      }
      await refreshState();
    } else if (act === "delete") {
      if (pendingDelete.id !== id) {
        clearTimeout(pendingDelete.timer);
        pendingDelete = { id, timer: setTimeout(() => { pendingDelete = { id: null, timer: null }; renderProfiles(); }, 2600) };
        renderProfiles();
        return;
      }
      clearTimeout(pendingDelete.timer);
      pendingDelete = { id: null, timer: null };
      const res = await api("delete_profile", id);
      if (res && res.ok === false) toast(res.error || "刪除失敗", "error");
      else {
        addEvent("subscription", "配置已刪除", row.querySelector(".name")?.textContent?.trim() || "");
        toast("已刪除", "ok");
      }
      await refreshState();
      if (page === "proxies") await refreshGroups();
    }
  });

  $("#node-health").addEventListener("click", async (ev) => {
    const target = ev.target;
    const btn = target.closest("button[data-use-node]");
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    btn.disabled = true;
    try {
      const res = await api("select_proxy", btn.dataset.group, btn.dataset.node);
      if (res && res.ok === false) toast(res.error || "切換失敗", "error");
      else {
        addEvent("profile", "已套用推薦節點", `${btn.dataset.group} → ${btn.dataset.node}`);
        toast("已套用：", "ok", btn.dataset.node);
      }
      await refreshState();
      await refreshGroups();
      renderNodeHealth();
    } catch (e) { toast(String(e), "error"); }
    btn.disabled = false;
  });

  $("#btn-save-limits").addEventListener("click", () => {
    const gb = 1073741824;
    usageData.limits.daily = Math.max(0, Number($("#limit-daily").value) || 0) * gb;
    usageData.limits.weekly = Math.max(0, Number($("#limit-weekly").value) || 0) * gb;
    usageData.limits.notifiedDay = "";
    usageData.limits.notifiedWeek = "";
    usageData.domainTracking = $("#sw-domain-tracking").checked;
    statsDirty = true;
    if (usageData.limits.daily > 0 || usageData.limits.weekly > 0) maybeRequestNotifications();
    saveUsageData(true);
    checkUsageLimits();
    renderStatsPage();
    toast("統計設定已保存", "ok");
  });

  $("#btn-export-csv").addEventListener("click", () => exportStats("csv"));
  $("#btn-export-json").addEventListener("click", () => exportStats("json"));
  $("#btn-clear-stats").addEventListener("click", () => {
    const btn = $("#btn-clear-stats");
    if (!clearStatsPending) {
      clearStatsPending = true;
      btn.textContent = "再次點擊確認清除";
      clearTimeout(clearStatsTimer);
      clearStatsTimer = setTimeout(() => { clearStatsPending = false; btn.textContent = "清除統計"; }, 3200);
      return;
    }
    clearTimeout(clearStatsTimer);
    clearStatsPending = false;
    btn.textContent = "清除統計";
    clearStatsData();
  });

  $("#btn-save-ports").addEventListener("click", async () => {
    const btn = $("#btn-save-ports");
    btn.disabled = true; btn.textContent = "保存中…";
    try {
      const res = await api("save_settings", Number($("#in-mixed-port").value), Number($("#in-ctl-port").value));
      if (res && res.ok === false) toast(res.error || "保存失敗", "error");
      else toast("已保存，核心已重啟", "ok");
      await refreshState();
    } catch (e) { toast(String(e), "error"); }
    btn.disabled = false; btn.textContent = "保存並重啟核心";
  });

  $("#btn-open-data").addEventListener("click", () => api("open_data_dir"));
  $("#btn-copy-logs").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("#logbox").innerText);
      toast("已複製", "ok");
    } catch (e) { toast("複製失敗", "error"); }
  });
  $("#log-search").addEventListener("input", (ev) => {
    logSearch = ev.target.value;
    refreshLogs(true);
  });
  $("#log-only-problems").addEventListener("change", (ev) => {
    logOnlyProblems = ev.target.checked;
    refreshLogs(true);
  });
  $("#btn-check-update").addEventListener("click", () => checkForUpdates(true));
  $("#sw-auto-update").addEventListener("change", (ev) => {
    prefs.autoUpdateCheck = ev.target.checked;
    savePreferences();
  });
  $("#select-theme").addEventListener("change", (ev) => {
    prefs.theme = ev.target.value;
    savePreferences();
    applyTheme(prefs.theme);
    redrawCharts();
  });
  $("#select-font-size").addEventListener("change", (ev) => {
    prefs.fontSize = ev.target.value;
    savePreferences();
    applyFontSize(prefs.fontSize);
    redrawCharts();
  });
  $("#select-language").addEventListener("change", async (ev) => {
    const target = ev.currentTarget;
    if (!target) return;
    prefs.language = target.value;
    savePreferences();
    applyLanguage(prefs.language);
    renderAll();
    if (page === "proxies") await refreshGroups();
    if (page === "vpn") renderVpnPage();
    if (page === "stats") renderStatsPage();
    if (window.KumoI18n) window.KumoI18n.refresh();
  });
  $("#btn-open-update").addEventListener("click", openUpdatePage);
  $("#btn-install-update").addEventListener("click", downloadAndInstallUpdate);
  $("#btn-close-update").addEventListener("click", closeUpdatePrompt);
  $("#btn-update-later").addEventListener("click", closeUpdatePrompt);
  $("#btn-update-view").addEventListener("click", () => {
    closeUpdatePrompt();
    openUpdatePage();
  });
  $("#btn-update-now").addEventListener("click", downloadAndInstallUpdate);
  $("#btn-cancel-update").addEventListener("click", cancelUpdateDownload);
  $("#btn-cancel-update-prompt").addEventListener("click", cancelUpdateDownload);
  $("#btn-rollback-update").addEventListener("click", async () => {
    if (!updateState?.backup_available) return;
    if (!confirm(tr("確定還原上一版嗎？KumoRoute 會結束目前程式，還原後重新啟動。"))) return;
    const btn = $("#btn-rollback-update");
    btn.disabled = true;
    try {
      const res = await api("rollback_update");
      if (!res || !res.ok) toast((res && res.error) || "還原上一版失敗", "error");
      else toast("正在還原上一版…", "ok");
    } catch (e) { toast(String(e), "error"); }
    finally { btn.disabled = false; }
  });
  $("#update-modal").addEventListener("click", (ev) => {
    if (ev.target === $("#update-modal")) closeUpdatePrompt();
  });
  const closeDiagnostics = () => {
    $("#diagnostics-modal").classList.add("hidden");
    diagnosticsText = "";
  };
  $("#btn-export-diagnostics").addEventListener("click", async () => {
    if (demo) {
      toast("DEMO 模式不產生診斷資料", "error");
      return;
    }
    const btn = $("#btn-export-diagnostics");
    btn.disabled = true; btn.textContent = "產生預覽中…";
    try {
      const res = await api("diagnostics_preview");
      if (!res || !res.ok) {
        toast((res && res.error) || "無法產生診斷預覽", "error");
        return;
      }
      diagnosticsText = res.text || "";
      $("#diagnostics-preview").textContent = diagnosticsText;
      const summary = res.summary || {};
      $("#diagnostics-summary").textContent =
        `已去識別化：URL ${Number(summary.urls || 0)}、IP ${Number(summary.ips || 0)}、` +
        `端點 ${Number(summary.endpoints || 0)}、敏感欄位 ${Number(summary.secrets || 0)}。` +
        "請確認內容後再匯出。";
      $("#diagnostics-modal").classList.remove("hidden");
      $("#btn-confirm-export-diagnostics").focus();
    } catch (e) {
      toast(String(e), "error");
    } finally {
      btn.disabled = false; btn.textContent = "預覽／匯出診斷資料";
    }
  });
  $("#btn-confirm-export-diagnostics").addEventListener("click", async () => {
    const btn = $("#btn-confirm-export-diagnostics");
    btn.disabled = true; btn.textContent = "匯出中…";
    try {
      const res = await api("export_diagnostics");
      if (res && res.ok) {
        toast("診斷資料已匯出：", "ok", res.path);
        closeDiagnostics();
      } else {
        toast((res && res.error) || "匯出失敗", "error");
      }
    } catch (e) {
      toast(String(e), "error");
    } finally {
      btn.disabled = false; btn.textContent = "確認匯出";
    }
  });
  $("#btn-copy-diagnostics").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(diagnosticsText);
      toast("已複製去識別化診斷內容", "ok");
    } catch (e) {
      toast("複製失敗", "error");
    }
  });
  $("#btn-close-diagnostics").addEventListener("click", closeDiagnostics);
  $("#btn-cancel-diagnostics").addEventListener("click", closeDiagnostics);

  /* ---------- in-app issue report: no upload, just a prefilled handoff ---------- */
  const reportModal = $("#report-modal");
  const reportSystem = $("#report-system");
  const reportDescription = $("#report-description");
  let reportSummary = "";

  const reportInfo = () => {
    const version = state ? state.app_version : "—";
    const core = state ? (state.core_version || "—") : "—";
    const mode = (latestUpdate && latestUpdate.install_mode) ||
      (state && state.install_mode) || "—";
    return [
      `KumoRoute: v${version}`,
      `mihomo: ${core}`,
      `模式: ${mode}`,
      `語系: ${currentLocale()}`,
      `平台: ${navigator.userAgent}`,
      reportSummary ? `診斷摘要: ${reportSummary}` : "",
    ].filter(Boolean).join("\n");
  };

  const buildReport = () => {
    const body = [
      "<!-- 請勿張貼訂閱連結、節點網址、IP 或 VPN 憑證 -->",
      "**版本與環境**",
      "```",
      reportInfo(),
      "```",
      "",
      "**發生什麼 / 重現步驟 / 預期結果**",
      reportDescription.value.trim() || "（請在此填寫）",
      "",
      "**診斷資料**",
      "（如需附上，請用「預覽／匯出診斷資料」產生去識別化檔案後手動附加）",
    ].join("\n");
    const title = `[Bug] v${state ? state.app_version : "?"} - `;
    const url = "https://github.com/cypwlp/kumoroute/issues/new?" +
      new URLSearchParams({ title, body, labels: "bug" }).toString();
    return { url, body };
  };

  const closeReport = () => {
    reportModal.classList.add("hidden");
    reportDescription.value = "";
    reportSummary = "";
  };

  $("#btn-report-issue").addEventListener("click", async () => {
    reportSummary = "";
    if (!demo) {
      try {
        const res = await api("diagnostics_preview");
        if (res && res.ok) {
          const s = res.summary || {};
          reportSummary = `URL ${Number(s.urls || 0)}、IP ${Number(s.ips || 0)}、` +
            `端點 ${Number(s.endpoints || 0)}、敏感欄位 ${Number(s.secrets || 0)}（已去識別化）`;
        }
      } catch (_) { /* diagnostics are optional */ }
    }
    reportSystem.textContent = reportInfo();
    $("#report-note").textContent = demo
      ? tr("DEMO 模式：僅預覽，不會開啟外部頁面。")
      : tr("只會開啟瀏覽器並預填 GitHub 表單；不會自動送出或上傳任何資料。");
    reportModal.classList.remove("hidden");
    reportDescription.focus();
  });
  $("#btn-copy-report").addEventListener("click", async () => {
    const { body } = buildReport();
    try {
      await navigator.clipboard.writeText(body);
      toast(tr("回報內容已複製"), "ok");
    } catch (_) {
      reportDescription.value = body;
      reportDescription.focus();
      reportDescription.select();
      toast(tr("已選取內容，請按 Ctrl+C"), "ok");
    }
  });
  $("#btn-open-report").addEventListener("click", () => {
    const { url } = buildReport();
    if (demo) window.open(url, "_blank");
    else api("open_url", url);
    closeReport();
  });
  $("#btn-close-report").addEventListener("click", closeReport);
  $("#btn-cancel-report").addEventListener("click", closeReport);
  reportModal.addEventListener("click", (ev) => {
    if (ev.target === reportModal) closeReport();
  });
  $("#diagnostics-modal").addEventListener("click", (ev) => {
    if (ev.target === $("#diagnostics-modal")) closeDiagnostics();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (!$("#update-modal").classList.contains("hidden")) closeUpdatePrompt();
    else if (!$("#vpn-credential-modal").classList.contains("hidden") && !vpnCredSubmitting) closeVpnCredentialModal();
    else if (!$("#vpn-profile-modal").classList.contains("hidden")) closeVpnProfileModal();
    else if (!$("#diagnostics-modal").classList.contains("hidden")) closeDiagnostics();
  });

  $("#btn-vpn-refresh").addEventListener("click", () => refreshVpn());
  $("#btn-vpn-settings").addEventListener("click", () => openVpnProfileModal("add"));
  $("#vpn-list").addEventListener("click", async (ev) => {
    const target = ev.target;
    const btn = target.closest("[data-vpn-action]");
    if (!btn || btn.disabled) return;
    const name = btn.dataset.vpnName;
    const action = btn.dataset.vpnAction;
    if (vpnPending.has(name)) return;
    await vpnAction(name, action, btn);
  });
  $$(".toggle-switch[data-vpn-setting]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("aria-checked") !== "true";
      setVpnAdvanced(btn.dataset.vpnSetting, next);
    });
  });
  $("#vpn-credential-form").addEventListener("submit", submitVpnCredentials);
  $("#btn-close-vpn-credential").addEventListener("click", () => {
    if (!vpnCredSubmitting) closeVpnCredentialModal();
  });
  $("#btn-cancel-vpn-credential").addEventListener("click", () => {
    if (!vpnCredSubmitting) closeVpnCredentialModal();
  });
  $("#vpn-credential-modal").addEventListener("click", (ev) => {
    if (ev.target === $("#vpn-credential-modal") && !vpnCredSubmitting) closeVpnCredentialModal();
  });
  $("#vpn-profile-form").addEventListener("submit", submitVpnProfile);
  $("#btn-close-vpn-profile").addEventListener("click", closeVpnProfileModal);
  $("#btn-cancel-vpn-profile").addEventListener("click", closeVpnProfileModal);
  $("#vpn-profile-modal").addEventListener("click", (ev) => {
    if (ev.target === $("#vpn-profile-modal")) closeVpnProfileModal();
  });

  $$(".network-mode-btn").forEach((button) => {
    button.addEventListener("click", async () => {
      if (networkModeBusy) return;
      const mode = button.dataset.networkMode;
      networkModeBusy = true;
      const originalLabel = button.textContent;
      const originalBusy = button.getAttribute("aria-busy");
      button.textContent = "套用中…";
      button.setAttribute("aria-busy", "true");
      $$(".network-mode-btn").forEach((item) => { item.disabled = true; });
      try {
        const res = demo ? await demoApi("set_network_mode", mode) : await api("set_network_mode", mode);
        await reconcileNetwork(true);
        if (!res || !res.ok) toast((res && res.error) || "切換網路模式失敗", "error");
        else toast("網路接管模式已更新", "ok");
        await refreshVpn(true);
      } catch (e) { toast(String(e), "error"); }
      finally {
        networkModeBusy = false;
        button.textContent = originalLabel;
        if (originalBusy === null) button.removeAttribute("aria-busy");
        else button.setAttribute("aria-busy", originalBusy);
        $$(".network-mode-btn").forEach((item) => { item.disabled = false; });
        renderNetworkMode();
      }
    });
  });
  $("#btn-network-diagnostics").addEventListener("click", runNetworkDiagnostics);
  $("#btn-repair-ipv6").addEventListener("click", (ev) => repairNetwork("ipv6", ev.currentTarget));
  $("#btn-repair-dns").addEventListener("click", (ev) => repairNetwork("dns", ev.currentTarget));
  $("#btn-repair-dns-system").addEventListener("click", (ev) => repairNetwork("dns-system", ev.currentTarget));
  $("#btn-flush-dns").addEventListener("click", (ev) => repairNetwork("flush", ev.currentTarget));
  $("#btn-reset-network").addEventListener("click", (ev) => resetNetwork(ev.currentTarget));
  $("#btn-reconcile").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    if (!btn) return;
    btn.disabled = true;
    try { await reconcileNetwork(false); }
    finally { btn.disabled = false; }
  });

  $$("[data-open-url]").forEach((b) => b.addEventListener("click", () => {
    const url = b.dataset.openUrl;
    if (demo) window.open(url, "_blank");
    else api("open_url", url);
  }));
}

/* ---------- boot ---------- */

document.addEventListener("DOMContentLoaded", async () => {
  bindNav();
  bindActions();
  installUiCrashHandlers();
  applyTheme(prefs.theme);
  applyFontSize(prefs.fontSize);
  applyLanguage(prefs.language);
  if (window.KumoI18n) window.KumoI18n.observe();
  const systemTheme = window.matchMedia("(prefers-color-scheme: light)");
  const onSystemThemeChange = () => {
    if (document.documentElement.dataset.theme === "system") redrawCharts();
  };
  if (systemTheme.addEventListener) systemTheme.addEventListener("change", onSystemThemeChange);
  else if (systemTheme.addListener) systemTheme.addListener(onSystemThemeChange);
  await waitBridge();
  demo = !((window.pywebview && window.pywebview.api) || (window.__TAURI__ && window.__TAURI__.core));
  if (demo) {
    if (!new URLSearchParams(location.search).has("preview")) {
      $("#demo-banner").classList.remove("hidden");
    }
    sparkDown = Array.from({ length: 60 }, () => Math.random() * 320000);
    sparkUp = Array.from({ length: 60 }, () => Math.random() * 42000);
    if (!Object.keys(usageData.days).length) seedDemoStats();
  }

  await refreshState();
  drawSpark();
  if (page === "stats") renderStatsPage();
  initUpdateChecker();
  if (page === "proxies") await refreshGroups();
  if (page === "vpn") await refreshVpn();
  if (page === "logs") await refreshLogs();

  const wanted = new URLSearchParams(location.search).get("page");
  if (wanted && document.getElementById("page-" + wanted)) switchPage(wanted);

  // Non-critical startup probes run after first paint so the initial render is
  // never competing with reconcile, subscription, and update network calls.
  window.setTimeout(() => { reconcileNetwork(true).catch(() => {}); }, 150);
  window.setTimeout(initSubscriptionAutoUpdate, 4000);

  // UI polling pauses while hidden; tickLive keeps sampling traffic stats at a
  // low rate so domain/rule attribution and usage totals stay accurate.
  setInterval(tickLive, 1000);
  setInterval(() => { if (!document.hidden) refreshState(); }, 5000);
  setInterval(() => { if (!document.hidden) refreshEgress(false); }, 60_000);
  setInterval(() => { if (!document.hidden && page === "logs") refreshLogs(); }, 2000);
  setInterval(() => { if (!document.hidden && page === "proxies" && state && state.running) refreshGroups(); }, 6000);
  setInterval(autoRetestStaleActive, 30_000);
  setInterval(initSubscriptionAutoUpdate, 60 * 60 * 1000);

  window.addEventListener("resize", () => {
    drawSpark();
    if (page === "stats") drawStatsChart();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      saveUsageData(true);
      return;
    }
    refreshState();
    if (page === "vpn") refreshVpn(true);
    else if (page === "logs") refreshLogs();
    else if (page === "proxies" && state && state.running) refreshGroups();
  });
  window.addEventListener("pagehide", () => saveUsageData(true));
  window.addEventListener("beforeunload", () => saveUsageData(true));
});
