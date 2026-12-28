use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::core::{self, Core};
use crate::proxy::{self, ProxyRecovery};
use crate::state::{data_dir, run_command_with_timeout, Entry, Profiles, Store, APP_VERSION, SUB_UA, TEST_URL};

#[cfg(windows)]
use windows::core::{PCWSTR, PWSTR};
#[cfg(windows)]
use windows::Win32::Foundation::FILETIME;
#[cfg(windows)]
use windows::Win32::NetworkManagement::Rras::{
    RasDialW, RasHangUpW, HRASCONN, RASDIALPARAMSW,
};
#[cfg(windows)]
use windows::Win32::Security::Credentials::{
    CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_FLAGS,
    CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
};

#[derive(Clone)]
pub struct UpdateDownloadState {
    cancel: Arc<AtomicBool>,
    status: Arc<Mutex<Value>>,
}

impl Default for UpdateDownloadState {
    fn default() -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            status: Arc::new(Mutex::new(json!({
                "active": false,
                "phase": "idle",
                "received": 0,
                "total": 0,
                "percent": 0,
                "path": null,
                "error": null,
                "resumed": false
            }))),
        }
    }
}

impl UpdateDownloadState {
    fn snapshot(&self) -> Value {
        self.status.lock().map(|v| v.clone()).unwrap_or_else(|_| json!({
            "active": false,
            "phase": "error",
            "received": 0,
            "total": 0,
            "percent": 0,
            "path": null,
            "error": "更新狀態鎖定失敗",
            "resumed": false
        }))
    }

    fn update(&self, value: Value) {
        if let Ok(mut status) = self.status.lock() {
            *status = value;
        }
    }
}

pub struct AppState {
    pub store: Store,
    pub profiles: Profiles,
    pub core: Core,
    pub proxy_recovery: Option<ProxyRecovery>,
    pub update_download: UpdateDownloadState,
    pub vpn_watchdog: VpnWatchdogState,
}

pub type Shared = Mutex<AppState>;

static SUBSCRIPTION_AUTO_UPDATE_RUNNING: AtomicBool = AtomicBool::new(false);

struct SubscriptionAutoUpdateGuard;

impl Drop for SubscriptionAutoUpdateGuard {
    fn drop(&mut self) {
        SUBSCRIPTION_AUTO_UPDATE_RUNNING.store(false, Ordering::SeqCst);
    }
}

type VpnSnapshotResult = Result<(Vec<Value>, Value), String>;

const VPN_SNAPSHOT_TTL: Duration = Duration::from_secs(5);
const EGRESS_TTL: Duration = Duration::from_secs(20);
const EGRESS_FAILURE_TTL: Duration = Duration::from_secs(4);

/// Serializes RAS dial/disconnect/mode-switch operations without touching the
/// shared `AppState` mutex, so reads (`get_state`, `get_live`, ...) never block
/// behind a slow VPN dial or disconnect.
fn vpn_op_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn vpn_snapshot_cache() -> &'static Mutex<Option<(Instant, VpnSnapshotResult)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, VpnSnapshotResult)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn vpn_snapshot_flight() -> &'static Mutex<()> {
    static FLIGHT: OnceLock<Mutex<()>> = OnceLock::new();
    FLIGHT.get_or_init(|| Mutex::new(()))
}

fn invalidate_vpn_cache() {
    if let Ok(mut guard) = vpn_snapshot_cache().lock() {
        *guard = None;
    }
}

fn cached_vpn_snapshot() -> Option<VpnSnapshotResult> {
    let cache = vpn_snapshot_cache();
    let guard = cache.lock().ok()?;
    let (fetched_at, result) = guard.as_ref()?;
    if fetched_at.elapsed() < VPN_SNAPSHOT_TTL {
        Some(result.clone())
    } else {
        None
    }
}

fn egress_cache() -> &'static Mutex<Option<(Instant, Value)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn egress_flight() -> &'static Mutex<()> {
    static FLIGHT: OnceLock<Mutex<()>> = OnceLock::new();
    FLIGHT.get_or_init(|| Mutex::new(()))
}

fn cached_egress() -> Option<Value> {
    let cache = egress_cache();
    let guard = cache.lock().ok()?;
    let (checked_at, value) = guard.as_ref()?;
    let ttl = if value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        EGRESS_TTL
    } else {
        EGRESS_FAILURE_TTL
    };
    if checked_at.elapsed() < ttl {
        Some(value.clone())
    } else {
        None
    }
}

fn invalidate_egress_cache() {
    if let Ok(mut guard) = egress_cache().lock() {
        *guard = None;
    }
}

fn ok() -> Value {
    json!({"ok": true})
}
fn err(msg: impl Into<String>) -> Value {
    json!({"ok": false, "error": msg.into()})
}

const MIRROR_RELEASE_URL: &str = "http://129.204.149.106/downloads/release.json";

fn safe_update_url(value: &str) -> bool {
    let Ok(parsed) = url::Url::parse(value.trim()) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("");
    let trusted = match parsed.scheme() {
        "https" => matches!(host, "github.com" | "objects.githubusercontent.com" | "release-assets.githubusercontent.com"),
        // Mainland fallback is HTTP-only; integrity comes from SHA256SUMS.txt.
        "http" => matches!(host, "kumoroute.cypilu.cloud" | "129.204.149.106"),
        _ => false,
    };
    trusted && parsed.username().is_empty() && parsed.password().is_none()
}

const WINDOWS_UPDATE_INSTALLER_ARGS: &[&str] = &["/P", "/UPDATE", "/R"];

fn install_mode() -> &'static str {
    if std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.join("KumoRoute.portable")))
        .map(|marker| marker.is_file())
        .unwrap_or(false)
    {
        "portable"
    } else {
        "installed"
    }
}

fn update_asset_score(filename: &str, os: &str, prefer_zip: bool) -> Option<u8> {
    let name = filename.to_ascii_lowercase();
    if !name.starts_with("kumoroute-") {
        return None;
    }
    match os {
        "windows" if name.ends_with("-setup.exe") => Some(if prefer_zip { 1 } else { 0 }),
        "windows" if name.ends_with(".zip") => Some(if prefer_zip { 0 } else { 1 }),
        "macos" if name.ends_with(".dmg") => Some(0),
        "linux" if name.ends_with(".appimage") => Some(0),
        "linux" if name.ends_with(".deb") => Some(1),
        _ => None,
    }
}

fn update_asset(release: &Value, prefer_zip: bool) -> Option<Value> {
    let assets = release.get("assets")?.as_array()?;
    let os = std::env::consts::OS;
    let mut checksum_url: Option<String> = None;
    let mut selected: Option<(u8, String, String, u64)> = None;
    for item in assets {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        let url = item.get("browser_download_url").and_then(Value::as_str).unwrap_or("");
        if name == "SHA256SUMS.txt" && safe_update_url(url) {
            checksum_url = Some(url.to_string());
        }
        let Some(score) = update_asset_score(&name, os, prefer_zip) else {
            continue;
        };
        if !safe_update_url(url) {
            continue;
        }
        let size = item.get("size").and_then(Value::as_u64).unwrap_or(0);
        if selected.as_ref().map(|v| score < v.0).unwrap_or(true) {
            selected = Some((score, name, url.to_string(), size));
        }
    }
    let (_, filename, download_url, size) = selected?;
    Some(json!({
        "filename": filename,
        "download_url": download_url,
        "size": size,
        "size_mb": (size as f64 / 1048576.0 * 10.0).round() / 10.0,
        "sha256_url": checksum_url.unwrap_or_default(),
    }))
}

fn parse_sha256sums(text: &str, filename: &str) -> Option<String> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let digest = parts.next()?.trim_start_matches('*');
        let name = parts.next()?.trim_start_matches('*');
        if name == filename && digest.len() == 64 && digest.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(digest.to_ascii_lowercase());
        }
    }
    None
}

fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

const VPN_REGISTRY_KEY: &str =
    r"SYSTEM\CurrentControlSet\Services\RasMan\Parameters\Config\VpnCostedNetworkSettings";

const VPN_POWERSHELL_SCRIPT: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
$items = @()
$items += Get-VpnConnection
$items += Get-VpnConnection -AllUserConnection
$advanced = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Services\RasMan\Parameters\Config\VpnCostedNetworkSettings'
[pscustomobject]@{
  Connections = @($items | Sort-Object Name -Unique | Select-Object Name,ServerAddress,TunnelType,ConnectionStatus,RememberCredential,AllUserConnection)
  AllowMetered = -not [bool]$advanced.NoCostedNetwork
  AllowRoaming = -not [bool]$advanced.NoRoamingNetwork
} | ConvertTo-Json -Depth 5 -Compress
"#;

const VPN_CREDENTIAL_PREFIX: &str = "KumoRoute/VPN/";

#[derive(Clone)]
struct VpnCredential {
    username: String,
    password: String,
}

fn vpn_credential_target(name: &str) -> String {
    format!("{VPN_CREDENTIAL_PREFIX}{}", name.trim())
}

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn vpn_tunnel(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "pptp" => Some("Pptp"),
        "l2tp" => Some("L2tp"),
        "ikev2" => Some("Ikev2"),
        "sstp" => Some("Sstp"),
        "automatic" => Some("Automatic"),
        _ => None,
    }
}

fn vpn_profile_command(script: &str) -> Result<(), String> {
    let full = format!("$ErrorActionPreference='Stop'; {script}");
    let mut command = hidden_command("powershell.exe");
    command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", full.as_str()]);
    let output = run_command_with_timeout(&mut command, Duration::from_secs(12))?;
    if output.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if detail.is_empty() {
        format!("PowerShell 結束代碼 {}", output.status.code().unwrap_or(-1))
    } else {
        detail
    })
}

fn vpn_ras_error(code: u32) -> String {
    match code {
        645 => "Windows VPN 驗證失敗".into(),
        691 => "使用者名稱或密碼錯誤".into(),
        720 => "PPP 連線協商失敗".into(),
        809 => "VPN 連線逾時或伺服器無回應".into(),
        868 => "找不到 VPN 伺服器".into(),
        _ => format!("VPN 連線失敗（錯誤 {code}）"),
    }
}

#[cfg(windows)]
fn wide_string(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn copy_wide(dst: &mut [u16], value: &str) {
    let limit = dst.len().saturating_sub(1);
    for (slot, ch) in dst.iter_mut().zip(value.encode_utf16().take(limit)) {
        *slot = ch;
    }
    if let Some(last) = dst.last_mut() {
        *last = 0;
    }
}

#[cfg(windows)]
unsafe fn pwstr_string(value: PWSTR) -> String {
    if value.0.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    while *value.0.add(len) != 0 {
        len += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(value.0, len))
}

#[cfg(windows)]
fn vpn_credential_read(name: &str) -> Result<Option<VpnCredential>, String> {
    let target = wide_string(&vpn_credential_target(name));
    let mut raw: *mut CREDENTIALW = std::ptr::null_mut();
    if unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut raw) }.is_err()
        || raw.is_null()
    {
        return Ok(None);
    }
    let item = unsafe { &*raw };
    let username = unsafe { pwstr_string(item.UserName) };
    let password = if item.CredentialBlob.is_null() || item.CredentialBlobSize == 0 {
        String::new()
    } else {
        let bytes = unsafe {
            std::slice::from_raw_parts(item.CredentialBlob, item.CredentialBlobSize as usize)
        };
        let words: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        String::from_utf16_lossy(&words)
    };
    unsafe { CredFree(raw.cast()) };
    Ok(Some(VpnCredential { username, password }))
}

#[cfg(not(windows))]
fn vpn_credential_read(_name: &str) -> Result<Option<VpnCredential>, String> {
    Ok(None)
}

#[cfg(windows)]
fn vpn_credential_write(name: &str, username: &str, password: &str) -> Result<(), String> {
    let mut target = wide_string(&vpn_credential_target(name));
    let mut user = wide_string(username);
    let mut blob: Vec<u8> = password
        .encode_utf16()
        .flat_map(|value| value.to_le_bytes())
        .collect();
    let item = CREDENTIALW {
        Flags: CRED_FLAGS(0),
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(target.as_mut_ptr()),
        Comment: PWSTR::null(),
        LastWritten: FILETIME::default(),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount: 0,
        Attributes: std::ptr::null_mut(),
        TargetAlias: PWSTR::null(),
        UserName: PWSTR(user.as_mut_ptr()),
    };
    unsafe { CredWriteW(&item, 0) }.map_err(|e| format!("保存 Windows VPN 憑證失敗：{e}"))
}

#[cfg(not(windows))]
fn vpn_credential_write(_name: &str, _username: &str, _password: &str) -> Result<(), String> {
    Err("Windows VPN 僅支援 Windows".into())
}

#[cfg(windows)]
fn vpn_credential_delete(name: &str) {
    let target = wide_string(&vpn_credential_target(name));
    let _ = unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0) };
}

#[cfg(not(windows))]
fn vpn_credential_delete(_name: &str) {}

fn prepare_vpn_proxy(s: &mut AppState) -> Result<bool, String> {
    if !s.store.data.vpn_disable_system_proxy || !proxy::is_on(&s.store) {
        return Ok(false);
    }
    let port = s.store.data.controller_port;
    proxy::set_system_proxy(&mut s.store, false, core::is_up(port))?;
    s.store.data.vpn_proxy_pending = true;
    let _ = s.store.save();
    Ok(true)
}

fn restore_vpn_proxy(s: &mut AppState) -> bool {
    if !s.store.data.vpn_proxy_pending {
        return false;
    }
    if !s.store.data.vpn_restore_system_proxy {
        s.store.data.vpn_proxy_pending = false;
        let _ = s.store.save();
        return false;
    }
    let port = s.store.data.controller_port;
    if !proxy::set_system_proxy(&mut s.store, true, core::is_up(port)).unwrap_or(false) {
        return false;
    }
    s.store.data.vpn_proxy_pending = false;
    let _ = s.store.save();
    true
}

#[derive(Clone)]
struct VpnSession {
    name: String,
    username: String,
    password: String,
}

#[derive(Default)]
pub struct VpnWatchdogState {
    session: Option<VpnSession>,
    failures: u32,
    next_attempt: Option<Instant>,
    last_keepalive: Option<Instant>,
    last_connected: bool,
    keepalive_failed: bool,
}

const VPN_WATCHDOG_KEEPALIVE: Duration = Duration::from_secs(25);

fn vpn_reconnect_delay(failures: u32) -> Duration {
    match failures {
        0 | 1 => Duration::from_secs(3),
        2 => Duration::from_secs(8),
        3 => Duration::from_secs(15),
        4 => Duration::from_secs(30),
        _ => Duration::from_secs(60),
    }
}

fn remember_vpn_session(s: &mut AppState, name: &str, username: &str, password: &str) {
    s.vpn_watchdog = VpnWatchdogState {
        session: Some(VpnSession {
            name: name.trim().to_string(),
            username: username.to_string(),
            password: password.to_string(),
        }),
        failures: 0,
        next_attempt: None,
        last_keepalive: Some(Instant::now()),
        last_connected: true,
        keepalive_failed: false,
    };
}

fn clear_vpn_session(s: &mut AppState) {
    s.vpn_watchdog = VpnWatchdogState::default();
}

fn clear_vpn_session_for(s: &mut AppState, name: &str) {
    let matches = s
        .vpn_watchdog
        .session
        .as_ref()
        .map(|session| session.name.eq_ignore_ascii_case(name.trim()))
        .unwrap_or(false);
    if matches {
        clear_vpn_session(s);
    }
}

/// Background watchdog for Windows VPN connections dialed by KumoRoute.
///
/// Windows RAS reports reason 829 when the peer or an intermediate NAT drops a
/// PPTP/L2TP tunnel. That is an external drop, not a user disconnect, so keep
/// the session intent, re-dial with backoff, send a tiny keepalive probe while
/// connected, and restore the paused system proxy if reconnection keeps failing.
pub fn vpn_watchdog_tick(shared: &Shared) {
    if std::env::consts::OS != "windows" {
        return;
    }
    let mut notices: Vec<String> = Vec::new();
    let (session, active, should_keepalive) = {
        let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = s.vpn_watchdog.session.clone() else {
            return;
        };
        let active = proxy::is_ras_connection_active(&session.name);
        let mut should_keepalive = false;
        if active {
            if !s.vpn_watchdog.last_connected {
                notices.push(format!("vpn watchdog: {} is connected again", session.name));
            }
            s.vpn_watchdog.failures = 0;
            s.vpn_watchdog.next_attempt = None;
            s.vpn_watchdog.last_connected = true;
            let due = s
                .vpn_watchdog
                .last_keepalive
                .map(|at| at.elapsed() >= VPN_WATCHDOG_KEEPALIVE)
                .unwrap_or(true);
            if due {
                s.vpn_watchdog.last_keepalive = Some(Instant::now());
                should_keepalive = true;
            }
        } else {
            if s.vpn_watchdog.last_connected {
                notices.push(format!("vpn watchdog: {} dropped unexpectedly; auto-reconnect armed", session.name));
            }
            s.vpn_watchdog.last_connected = false;
            s.vpn_watchdog.keepalive_failed = false;
        }
        (session, active, should_keepalive)
    };

    if !active {
        let due = {
            let s = shared.lock().unwrap_or_else(|e| e.into_inner());
            let Some(current) = s.vpn_watchdog.session.as_ref() else {
                for line in notices { crate::state::app_log(&line); }
                return;
            };
            if !current.name.eq_ignore_ascii_case(&session.name) {
                for line in notices { crate::state::app_log(&line); }
                return;
            }
            s.vpn_watchdog
                .next_attempt
                .map(|at| Instant::now() >= at)
                .unwrap_or(true)
        };
        if !due {
            for line in notices { crate::state::app_log(&line); }
            return;
        }
        let op_lock = vpn_op_lock();
        let _op_guard = op_lock.lock().unwrap_or_else(|e| e.into_inner());
        let still_wanted = {
            let s = shared.lock().unwrap_or_else(|e| e.into_inner());
            let wanted = s
                .vpn_watchdog
                .session
                .as_ref()
                .map(|current| current.name.eq_ignore_ascii_case(&session.name))
                .unwrap_or(false);
            wanted && !proxy::is_ras_connection_active(&session.name)
        };
        if !still_wanted {
            for line in notices { crate::state::app_log(&line); }
            return;
        }
        let result = vpn_ras_dial(&session.name, &session.username, &session.password);
        invalidate_vpn_cache();
        invalidate_egress_cache();
        let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
        let still_wanted = s
            .vpn_watchdog
            .session
            .as_ref()
            .map(|current| current.name.eq_ignore_ascii_case(&session.name))
            .unwrap_or(false);
        if !still_wanted {
            drop(s);
            if result.is_ok() {
                let _ = vpn_ras_disconnect(&session.name);
            }
            for line in notices { crate::state::app_log(&line); }
            return;
        }
        match result {
            Ok(()) => {
                s.vpn_watchdog.failures = 0;
                s.vpn_watchdog.next_attempt = None;
                s.vpn_watchdog.last_connected = true;
                s.vpn_watchdog.last_keepalive = Some(Instant::now());
                if s.store.data.vpn_disable_system_proxy && proxy::is_on(&s.store) {
                    if let Err(e) = prepare_vpn_proxy(&mut s) {
                        notices.push(format!("vpn watchdog: reconnected but disabling system proxy failed: {e}"));
                    }
                }
                notices.push(format!("vpn watchdog: automatically reconnected {}", session.name));
            }
            Err((code, message)) => {
                let failures = s.vpn_watchdog.failures.saturating_add(1);
                s.vpn_watchdog.failures = failures;
                let delay = vpn_reconnect_delay(failures);
                s.vpn_watchdog.next_attempt = Some(Instant::now() + delay);
                notices.push(format!(
                    "vpn watchdog: reconnect {} failed (attempt {}, code {}): {}",
                    session.name, failures, code, message
                ));
                if code == 645 || code == 691 {
                    s.vpn_watchdog.session = None;
                    restore_vpn_proxy(&mut s);
                    notices.push("vpn watchdog: credentials rejected; auto-reconnect stopped".into());
                } else if failures >= 2 {
                    restore_vpn_proxy(&mut s);
                }
            }
        }
        drop(s);
        for line in notices {
            crate::state::app_log(&line);
        }
        return;
    }

    if should_keepalive {
        let ok = probe_http(None, 4).get("ok").and_then(Value::as_bool).unwrap_or(false);
        let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
        let still = s
            .vpn_watchdog
            .session
            .as_ref()
            .map(|current| current.name.eq_ignore_ascii_case(&session.name))
            .unwrap_or(false);
        if still {
            if ok {
                if s.vpn_watchdog.keepalive_failed {
                    s.vpn_watchdog.keepalive_failed = false;
                    notices.push("vpn watchdog: keepalive probe recovered".into());
                }
            } else if !s.vpn_watchdog.keepalive_failed {
                s.vpn_watchdog.keepalive_failed = true;
                notices.push("vpn watchdog: keepalive probe failed; waiting for RAS state".into());
            }
        }
    }
    for line in notices {
        crate::state::app_log(&line);
    }
}

fn test_ipv6_connectivity() -> bool {
    let addr = SocketAddr::new(Ipv6Addr::new(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111).into(), 443);
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

fn system_dns_servers() -> Vec<String> {
    let mut command = hidden_command("powershell.exe");
    command.args([
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        "Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ServerAddresses -Unique",
    ]);
    let output = run_command_with_timeout(&mut command, Duration::from_secs(8));
    let mut values: Vec<String> = output
        .ok()
        .map(|out| String::from_utf8_lossy(&out.stdout).lines().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect())
        .unwrap_or_default();
    values.sort();
    values.dedup();
    values
}

fn probe_http(proxy_url: Option<&str>, timeout_secs: u64) -> Value {
    let started = Instant::now();
    let result = (|| -> Result<u16, String> {
        let mut builder = ureq::AgentBuilder::new().timeout(Duration::from_secs(timeout_secs));
        if let Some(proxy) = proxy_url {
            builder = builder.proxy(ureq::Proxy::new(proxy).map_err(|e| e.to_string())?);
        }
        let response = builder.build().get(TEST_URL).call().map_err(|e| e.to_string())?;
        Ok(response.status())
    })();
    let latency = started.elapsed().as_millis() as u64;
    match result {
        Ok(status) => json!({"ok": (200..400).contains(&status), "status": status, "latency_ms": latency, "error": if (200..400).contains(&status) { "" } else { "HTTP status" }}),
        Err(error) => json!({"ok": false, "status": 0, "latency_ms": latency, "error": error}),
    }
}

/// Which outbound path is actually in use right now.
///
/// Browsers follow the WinINET proxy, so when it is still enabled we measure the
/// egress through mihomo (that is the path users see); otherwise we measure the
/// plain system route and label it VPN or direct.
#[tauri::command(async)]
pub fn detect_egress(state: State<'_, Shared>) -> Value {
    if let Some(cached) = cached_egress() {
        return cached;
    }
    let flight = egress_flight();
    let _flight_guard = flight.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = cached_egress() {
        return cached;
    }
    let port = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        s.store.data.mixed_port
    };
    let proxy_on = proxy::any_proxy_on();
    let started = Instant::now();
    let proxy_url = format!("http://127.0.0.1:{port}");
    let (proxy_trace, direct_trace) = if proxy_on {
        // Measure the proxy and direct paths at the same time so a blocked
        // proxy cannot double the worst-case wait.
        std::thread::scope(|scope| {
            let proxy_handle = scope.spawn(|| fetch_trace(Some(proxy_url.as_str()), 4));
            let direct_handle = scope.spawn(|| fetch_trace(None, 4));
            (
                proxy_handle.join().ok().flatten(),
                direct_handle.join().ok().flatten(),
            )
        })
    } else {
        (None, fetch_trace(None, 4))
    };
    let outcome = if let Some(trace) = proxy_trace {
        Some(("proxy", trace))
    } else {
        direct_trace.map(|trace| ("direct", trace))
    };
    let value = match outcome {
        Some((kind, trace)) => {
            let via = if kind == "proxy" {
                "proxy"
            } else if vpn_is_connected() {
                "vpn"
            } else {
                "direct"
            };
            json!({
                "ok": true,
                "ip": trace.0,
                "country": trace.1,
                "via": via,
                "latency_ms": started.elapsed().as_millis() as u64,
            })
        }
        None => json!({"ok": false, "error": "無法取得出口資訊", "via": "unknown"}),
    };
    if let Ok(mut guard) = egress_cache().lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
    value
}

fn fetch_trace(proxy_url: Option<&str>, timeout_secs: u64) -> Option<(String, String)> {
    let mut builder = ureq::AgentBuilder::new().timeout(Duration::from_secs(timeout_secs));
    if let Some(proxy) = proxy_url {
        builder = builder.proxy(ureq::Proxy::new(proxy).ok()?);
    }
    let body = builder.build().get("https://1.1.1.1/cdn-cgi/trace").call().ok()?.into_string().ok()?;
    let mut ip = String::new();
    let mut loc = String::new();
    for line in body.lines() {
        if let Some(value) = line.strip_prefix("ip=") {
            ip = value.trim().to_string();
        } else if let Some(value) = line.strip_prefix("loc=") {
            loc = value.trim().to_string();
        }
    }
    if ip.is_empty() {
        return None;
    }
    Some((ip, loc))
}

#[cfg(windows)]
fn vpn_is_connected() -> bool {
    proxy::has_active_ras_connection()
}

#[cfg(not(windows))]
fn vpn_is_connected() -> bool {
    false
}

/// Make the OS match the selected takeover mode and report what really happened.
fn apply_network_mode(s: &mut AppState) -> Value {
    let mode = s.store.data.network_mode.clone();
    let port = s.store.data.controller_port;
    let core_up = core::is_up(port);
    let mut needs_relogin = false;
    let mut changed = false;
    let mut error = String::new();

    match mode.as_str() {
        "vpn" => {
            if proxy::is_on(&s.store) || proxy::any_proxy_on() {
                match proxy::disable_verified(&mut s.store, core_up) {
                    Ok(off) => {
                        changed = true;
                        needs_relogin = !off;
                        if !off {
                            error = "Windows 仍在保留系統代理設定，需要重新登入才會生效".into();
                        }
                    }
                    Err(e) => error = e,
                }
            }
        }
        // Proxy mode is not forced on purpose: a user who switched the proxy off
        // by hand should not have it re-enabled behind their back on next launch.
        _ => {}
    }

    let sys_proxy = proxy::any_proxy_on();
    if changed {
        invalidate_egress_cache();
    }
    json!({
        "ok": error.is_empty(),
        "mode": mode,
        "changed": changed,
        "needs_relogin": needs_relogin,
        "sys_proxy": sys_proxy,
        "proxy_matches_mode": !(mode == "vpn" && sys_proxy) && !(mode == "proxy" && !sys_proxy),
        "error": error,
    })
}

/// Reconcile helper shared by the command and the Tauri startup path.
pub fn reconcile_now(s: &mut AppState) -> Value {
    apply_network_mode(s)
}

#[tauri::command(async)]
pub fn reconcile_network(state: State<'_, Shared>) -> Value {
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    apply_network_mode(&mut s)
}

fn vpn_validation_should_rollback(validation: &Value, baseline: &Value, proxy_disabled: bool) -> bool {
    let validation_ok = validation.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let baseline_ok = baseline.get("ok").and_then(Value::as_bool).unwrap_or(false);
    !validation_ok && (proxy_disabled || baseline_ok)
}

fn first_ip(value: &str) -> String {
    value
        .split_whitespace()
        .map(|part| part.trim_matches(|ch: char| ch == '"' || ch == '\'' || ch == ',' || ch == '.'))
        .find_map(|part| part.parse::<IpAddr>().ok())
        .map(|ip| ip.to_string())
        .unwrap_or_default()
}

fn dns_query_txt(name: &str, server: &str, timeout: Duration) -> String {
    let id = ((chrono::Local::now().timestamp_nanos_opt().unwrap_or(1) as u16) << 1) ^ 0x4b4d;
    let mut packet = Vec::new();
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in name.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 { return String::new(); }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.extend_from_slice(&[0x00, 0x00, 0x10, 0x00, 0x01]);
    let address = if server.contains(':') { format!("[{server}]:53") } else { format!("{server}:53") };
    let Ok(addresses) = address.to_socket_addrs() else { return String::new(); };
    let Some(target) = addresses.into_iter().next() else { return String::new(); };
    let Ok(socket) = UdpSocket::bind(if target.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" }) else { return String::new(); };
    let _ = socket.set_read_timeout(Some(timeout));
    if socket.send_to(&packet, target).is_err() { return String::new(); }
    let mut data = [0u8; 4096];
    let Ok((size, _)) = socket.recv_from(&mut data) else { return String::new(); };
    let data = &data[..size];
    if data.len() < 12 { return String::new(); }
    let qd = u16::from_be_bytes([data[4], data[5]]) as usize;
    let an = u16::from_be_bytes([data[6], data[7]]) as usize;
    let mut pos = 12usize;
    for _ in 0..qd {
        while pos < data.len() {
            let len = data[pos] as usize;
            pos += 1;
            if len == 0 { break; }
            pos = pos.saturating_add(len);
        }
        pos = pos.saturating_add(4);
    }
    for _ in 0..an {
        if pos >= data.len() { break; }
        if data[pos] & 0xc0 == 0xc0 {
            pos += 2;
        } else {
            while pos < data.len() {
                let len = data[pos] as usize;
                pos += 1;
                if len == 0 { break; }
                pos = pos.saturating_add(len);
            }
        }
        if pos + 10 > data.len() { break; }
        let rtype = u16::from_be_bytes([data[pos], data[pos + 1]]);
        let rdlength = u16::from_be_bytes([data[pos + 8], data[pos + 9]]) as usize;
        pos += 10;
        if pos + rdlength > data.len() { break; }
        let rdata = &data[pos..pos + rdlength];
        pos += rdlength;
        if rtype == 16 && !rdata.is_empty() {
            let mut chunks = Vec::new();
            let mut p = 0usize;
            while p < rdata.len() {
                let len = rdata[p] as usize;
                p += 1;
                if p + len > rdata.len() { break; }
                chunks.extend_from_slice(&rdata[p..p + len]);
                p += len;
            }
            return String::from_utf8_lossy(&chunks).trim_matches('"').to_string();
        }
    }
    String::new()
}

fn fetch_egress_ip(proxy_url: Option<&str>) -> String {
    let result = (|| -> Result<String, String> {
        let mut builder = ureq::AgentBuilder::new().timeout(Duration::from_secs(8));
        if let Some(proxy) = proxy_url {
            builder = builder.proxy(ureq::Proxy::new(proxy).map_err(|e| e.to_string())?);
        }
        let body = builder.build().get("https://1.1.1.1/cdn-cgi/trace").call().map_err(|e| e.to_string())?.into_string().map_err(|e| e.to_string())?;
        Ok(body.lines().find_map(|line| line.strip_prefix("ip=")).unwrap_or("").trim().to_string())
    })();
    result.unwrap_or_default()
}

fn doh_template_count() -> u64 {
    let mut command = hidden_command("powershell.exe");
    command.args([
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        "(Get-DnsClientDohServerAddress -ErrorAction SilentlyContinue | Measure-Object).Count",
    ]);
    run_command_with_timeout(&mut command, Duration::from_secs(8))
        .ok()
        .and_then(|out| String::from_utf8_lossy(&out.stdout).trim().parse().ok())
        .unwrap_or(0)
}

fn collect_dns_protocols(value: &serde_yaml::Value, doh: &mut u64, dot: &mut u64) {
    match value {
        serde_yaml::Value::String(text) => {
            let text = text.trim().to_ascii_lowercase();
            if text.starts_with("https://") || text.starts_with("quic://") {
                *doh += 1;
            } else if text.starts_with("tls://") {
                *dot += 1;
            }
        }
        serde_yaml::Value::Sequence(items) => {
            for item in items {
                collect_dns_protocols(item, doh, dot);
            }
        }
        serde_yaml::Value::Mapping(map) => {
            for item in map.values() {
                collect_dns_protocols(item, doh, dot);
            }
        }
        _ => {}
    }
}

fn configured_dns_protocols() -> (u64, u64) {
    let Ok(text) = fs::read_to_string(data_dir().join("runtime.yaml")) else {
        return (0, 0);
    };
    let Ok(cfg) = serde_yaml::from_str::<serde_yaml::Value>(&text) else {
        return (0, 0);
    };
    let Some(dns) = cfg
        .as_mapping()
        .and_then(|map| map.get(serde_yaml::Value::String("dns".into())))
    else {
        return (0, 0);
    };
    let mut doh = 0;
    let mut dot = 0;
    collect_dns_protocols(dns, &mut doh, &mut dot);
    (doh, dot)
}

fn merge_network_issue(issues: &mut Vec<Value>, kind: &str, count: u64, message: &str) {
    if let Some(existing) = issues.iter_mut().find(|item| item.get("type").and_then(Value::as_str) == Some(kind)) {
        let previous = existing.get("count").and_then(Value::as_u64).unwrap_or(0);
        existing["count"] = json!(previous.saturating_add(count.max(1)));
        existing["message"] = json!(message);
    } else {
        issues.push(json!({"type": kind, "count": count.max(1), "message": message}));
    }
}

fn grouped_network_issues(lines: &[String]) -> Vec<Value> {
    let mut ipv6 = 0u64;
    let mut dns = 0u64;
    let mut timeout = 0u64;
    for line in lines {
        let low = line.to_lowercase();
        let ipv6_text = low.contains("ipv6") || low.contains("unreachable network");
        let network_error = ["error", "fail", "unreachable", "timeout", "deadline exceeded", "refused"]
            .iter()
            .any(|word| low.contains(word));
        if ipv6_text && network_error { ipv6 += 1; }
        if low.contains("dns") && network_error { dns += 1; }
        if low.contains("timeout") || low.contains("deadline exceeded") { timeout += 1; }
    }
    let mut out = Vec::new();
    if ipv6 > 0 { out.push(json!({"type": "ipv6", "count": ipv6, "message": "IPv6 連線不可達"})); }
    if dns > 0 { out.push(json!({"type": "dns", "count": dns, "message": "DNS 解析失敗"})); }
    if timeout > 0 { out.push(json!({"type": "timeout", "count": timeout, "message": "連線逾時"})); }
    out
}

fn vpn_ras_disconnect(name: &str) -> bool {
    let mut command = hidden_command("rasdial.exe");
    command.args([name, "/disconnect"]);
    let ok = run_command_with_timeout(&mut command, Duration::from_secs(10))
        .map(|output| output.status.success())
        .unwrap_or(false);
    invalidate_vpn_cache();
    invalidate_egress_cache();
    ok
}

#[cfg(windows)]
fn vpn_ras_dial(name: &str, username: &str, password: &str) -> Result<(), (u32, String)> {
    let mut params = RASDIALPARAMSW::default();
    params.dwSize = std::mem::size_of::<RASDIALPARAMSW>() as u32;
    copy_wide(&mut params.szEntryName, name);
    copy_wide(&mut params.szUserName, username);
    copy_wide(&mut params.szPassword, password);
    let mut connection = HRASCONN::default();
    let code = unsafe { RasDialW(None, PCWSTR::null(), &params, 0, None, &mut connection) };
    if code == 0 {
        return Ok(());
    }
    if !connection.is_invalid() {
        let _ = unsafe { RasHangUpW(connection) };
    }
    Err((code, vpn_ras_error(code)))
}

#[cfg(not(windows))]
fn vpn_ras_dial(_name: &str, _username: &str, _password: &str) -> Result<(), (u32, String)> {
    Err((0, "Windows VPN 僅支援 Windows".into()))
}

fn vpn_snapshot() -> VpnSnapshotResult {
    if let Some(cached) = cached_vpn_snapshot() {
        return cached;
    }
    let flight = vpn_snapshot_flight();
    let _flight_guard = flight.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = cached_vpn_snapshot() {
        return cached;
    }
    let result = vpn_snapshot_uncached();
    if let Ok(mut guard) = vpn_snapshot_cache().lock() {
        *guard = Some((Instant::now(), result.clone()));
    }
    result
}

fn vpn_snapshot_uncached() -> VpnSnapshotResult {
    if std::env::consts::OS != "windows" {
        return Ok((Vec::new(), json!({"allow_metered": true, "allow_roaming": true})));
    }
    let mut command = hidden_command("powershell.exe");
    command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", VPN_POWERSHELL_SCRIPT]);
    let output = run_command_with_timeout(&mut command, Duration::from_secs(10))
        .map_err(|e| format!("讀取 Windows VPN 失敗：{e}"))?;
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw.is_empty() {
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if detail.is_empty() {
                format!("讀取 Windows VPN 失敗（代碼 {}）", output.status.code().unwrap_or(-1))
            } else {
                format!("讀取 Windows VPN 失敗：{detail}")
            });
        }
        return Ok((Vec::new(), json!({"allow_metered": true, "allow_roaming": true})));
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| format!("解析 Windows VPN 失敗：{e}"))?;
    let allow_metered = parsed.get("AllowMetered").and_then(Value::as_bool).unwrap_or(true);
    let allow_roaming = parsed.get("AllowRoaming").and_then(Value::as_bool).unwrap_or(true);
    let raw_connections = parsed
        .get("Connections")
        .cloned()
        .or_else(|| if parsed.is_array() { Some(parsed.clone()) } else { None })
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let items = raw_connections.as_array().cloned().unwrap_or_else(|| {
        if raw_connections.is_object() { vec![raw_connections] } else { Vec::new() }
    });

    let mut connections = Vec::new();
    for item in items {
        let name = item.get("Name").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if name.is_empty() {
            continue;
        }
        let status = item.get("ConnectionStatus").and_then(Value::as_str).unwrap_or("Disconnected").to_string();
        let credential = vpn_credential_read(&name).ok().flatten();
        let credential_saved = credential.is_some();
        let saved_username = credential.map(|value| value.username).unwrap_or_default();
        connections.push(json!({
            "name": name,
            "server": item.get("ServerAddress").and_then(Value::as_str).unwrap_or(""),
            "type": item.get("TunnelType").and_then(Value::as_str).unwrap_or(""),
            "status": status,
            "connected": status.eq_ignore_ascii_case("connected"),
            "remember_credential": item.get("RememberCredential").and_then(Value::as_bool).unwrap_or(false),
            "all_user": item.get("AllUserConnection").and_then(Value::as_bool).unwrap_or(false),
            "credential_saved": credential_saved,
            "saved_username": saved_username,
        }));
    }
    connections.sort_by(|a, b| {
        let ac = a.get("connected").and_then(Value::as_bool).unwrap_or(false);
        let bc = b.get("connected").and_then(Value::as_bool).unwrap_or(false);
        bc.cmp(&ac).then_with(|| {
            let an = a.get("name").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
            let bn = b.get("name").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
            an.cmp(&bn)
        })
    });
    Ok((connections, json!({
        "allow_metered": allow_metered,
        "allow_roaming": allow_roaming,
    })))
}

fn vpn_profile(name: &str) -> Result<Option<Value>, String> {
    let wanted = name.trim().to_ascii_lowercase();
    Ok(vpn_snapshot()?.0.into_iter().find(|item| {
        item.get("name")
            .and_then(Value::as_str)
            .map(|value| value.to_ascii_lowercase() == wanted)
            .unwrap_or(false)
    }))
}

fn public_entry(e: &Entry) -> Value {
    json!({"id": e.id, "name": e.name, "kind": e.kind, "updated_at": e.updated_at})
}

fn do_start(s: &mut AppState) -> Result<(), String> {
    let port = s.store.data.controller_port;
    let rt = s.profiles.build_runtime(&s.store)?;
    s.core.start(port, rt)
}

fn do_reload(s: &mut AppState) -> Result<(), String> {
    let port = s.store.data.controller_port;
    let rt = s.profiles.build_runtime(&s.store)?;
    s.core.reload(port, rt)
}

pub fn cleanup(state: &Shared) {
    let mut s = state.lock().unwrap();
    clear_vpn_session(&mut s);
    let port = s.store.data.controller_port;
    if proxy::is_on(&s.store) || s.store.data.original_proxy.is_some() {
        let _ = proxy::set_system_proxy(&mut s.store, false, core::is_up(port));
    }
    s.core.stop();
}

#[tauri::command(async)]
pub fn get_state(state: State<'_, Shared>) -> Value {
    // Snapshot everything under the lock, then talk to the core without holding
    // the global AppState mutex (which blocks UI actions while the core is slow).
    let (
        proxy_recovery,
        port,
        mut mode,
        sys_proxy,
        network_mode,
        subscription_update_hours,
        last_subscription_update,
        mixed_port,
        active,
        profiles,
    ) = {
        let mut s = state.lock().unwrap();
        let proxy_recovery = s.proxy_recovery.take();
        let port = s.store.data.controller_port;
        let mode = s.store.data.mode.clone();
        let sys_proxy = proxy::is_on(&s.store);
        let network_mode = s.store.data.network_mode.clone();
        let subscription_update_hours = s.store.data.subscription_update_hours;
        let last_subscription_update = s.store.data.last_subscription_update.clone();
        let mixed_port = s.store.data.mixed_port;
        let active = s.profiles.active_entry(&s.store);
        let profiles = s.profiles.entries.clone();
        (
            proxy_recovery,
            port,
            mode,
            sys_proxy,
            network_mode,
            subscription_update_hours,
            last_subscription_update,
            mixed_port,
            active,
            profiles,
        )
    };
    let core_version = core::version(port);
    let running = core_version.is_some();
    if running {
        if let Ok(cfg) = core::api("GET", port, "/configs", None, 4) {
            if let Some(m) = cfg.get("mode").and_then(|v| v.as_str()) {
                mode = m.to_string();
            }
        }
    }
    json!({
        "app_version": APP_VERSION,
        "core_version": core_version,
        "running": running,
        "sys_proxy": sys_proxy,
        "network_mode": network_mode,
        "subscription_update_hours": subscription_update_hours,
        "last_subscription_update": last_subscription_update,
        "mode": mode,
        "mixed_port": mixed_port,
        "controller_port": port,
        "active_profile": public_entry(&active),
        "profiles": profiles.iter().map(public_entry).collect::<Vec<_>>(),
        "data_dir": data_dir().to_string_lossy(),
        "core_found": crate::state::core_binary().is_some(),
        "test_url": TEST_URL,
        "proxy_recovery": proxy_recovery,
    })
}

#[tauri::command(async)]
pub fn start_core(state: State<'_, Shared>) -> Value {
    let mut s = state.lock().unwrap();
    match do_start(&mut *s) {
        Ok(_) => ok(),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn stop_core(state: State<'_, Shared>) -> Value {
    let mut s = state.lock().unwrap();
    let port = s.store.data.controller_port;
    if proxy::is_on(&s.store) {
        let _ = proxy::set_system_proxy(&mut s.store, false, core::is_up(port));
    }
    s.core.stop();
    ok()
}

#[tauri::command(async)]
pub fn set_mode(state: State<'_, Shared>, mode: String) -> Value {
    if !["rule", "global", "direct"].contains(&mode.as_str()) {
        return err("無效的模式");
    }
    let port = {
        let mut s = state.lock().unwrap();
        s.store.data.mode = mode.clone();
        let _ = s.store.save();
        s.store.data.controller_port
    };
    if core::is_up(port) {
        if let Err(e) = core::api("PATCH", port, "/configs", Some(json!({"mode": mode})), 6) {
            return err(e);
        }
    }
    ok()
}

#[tauri::command(async)]
pub fn set_system_proxy(state: State<'_, Shared>, enabled: bool) -> Value {
    let port = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        s.store.data.controller_port
    };
    let mut up = core::is_up(port);
    if enabled && !up {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = do_start(&mut *s) {
            return err(format!("核心啟動失敗：{e}"));
        }
        up = true;
    }
    let (result, mixed_port) = {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        let result = proxy::set_system_proxy(&mut s.store, enabled, up);
        let mixed_port = s.store.data.mixed_port;
        (result, mixed_port)
    };
    invalidate_egress_cache();
    match result {
        Ok(on) => {
            if enabled {
                let validation = probe_http(Some(&format!("http://127.0.0.1:{mixed_port}")), 8);
                if !validation.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    let port = {
                        let s = state.lock().unwrap_or_else(|e| e.into_inner());
                        s.store.data.controller_port
                    };
                    let rollback_up = core::is_up(port);
                    let rollback = {
                        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
                        proxy::set_system_proxy(&mut s.store, false, rollback_up)
                    };
                    let restored = rollback.is_ok();
                    let sys_proxy = {
                        let s = state.lock().unwrap_or_else(|e| e.into_inner());
                        proxy::is_on(&s.store)
                    };
                    return json!({
                        "ok": false,
                        "error": if restored {
                            "系統代理已開啟，但實際連線驗證失敗，已自動恢復原本狀態。"
                        } else {
                            "系統代理已開啟，但實際連線驗證失敗，且自動恢復失敗，請檢查系統代理設定。"
                        },
                        "sys_proxy": sys_proxy,
                        "validation": validation,
                        "rolled_back": restored,
                        "rollback_error": rollback.err().unwrap_or_default()
                    });
                }
                return json!({"ok": true, "sys_proxy": on, "validation": validation});
            }
            if on {
                // Windows kept the WinINET copy of the proxy: be explicit about it.
                let still_on = proxy::any_proxy_on();
                return json!({
                    "ok": true,
                    "sys_proxy": still_on,
                    "needs_relogin": false,
                });
            }
            let needs_relogin = proxy::any_proxy_on();
            json!({
                "ok": true,
                "sys_proxy": needs_relogin,
                "needs_relogin": needs_relogin,
                "warning": if needs_relogin {
                    "Windows 仍在保留系統代理設定，需要重新登入（或重開機）才會生效。"
                } else { "" },
            })
        }
        Err(e) => json!({"ok": false, "error": e, "sys_proxy": false}),
    }
}

fn proxy_history_delay(proxy: &Value) -> Option<(String, u64)> {
    let item = proxy.get("history")?.as_array()?.last()?;
    let delay = item.get("delay")?.as_u64()?;
    let time = item.get("time").and_then(Value::as_str).unwrap_or("").to_string();
    Some((time, delay))
}

fn proxy_last_delay_info(proxy: &Value) -> Option<(String, u64)> {
    let mut candidates = Vec::new();
    if let Some(item) = proxy_history_delay(proxy) {
        candidates.push(item);
    }
    if let Some(extra) = proxy.get("extra").and_then(Value::as_object) {
        for value in extra.values() {
            if let Some(item) = proxy_history_delay(value) {
                candidates.push(item);
            }
        }
    }
    candidates.into_iter().max_by(|a, b| a.0.cmp(&b.0))
}

#[tauri::command(async)]
pub fn get_proxy_groups(state: State<'_, Shared>) -> Value {
    let port = { state.lock().unwrap().store.data.controller_port };
    if !core::is_up(port) {
        return json!({"ok": true, "groups": []});
    }
    let data = match core::api("GET", port, "/proxies", None, 8) {
        Ok(d) => d,
        Err(e) => return json!({"ok": false, "error": e, "groups": []}),
    };
    let Some(proxies) = data.get("proxies").and_then(|v| v.as_object()) else {
        return json!({"ok": true, "groups": []});
    };
    let mut groups: Vec<Value> = Vec::new();
    for (name, p) in proxies {
        let t = p.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if !["Selector", "URLTest", "Fallback", "LoadBalance", "Relay"].contains(&t) {
            continue;
        }
        let nodes: Vec<Value> = p
            .get("all")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|n| n.as_str())
                    .map(|n| {
                        let proxy = proxies.get(n);
                        let nt = proxy.and_then(|x| x.get("type")).and_then(|v| v.as_str()).unwrap_or("");
                        let delay_info = proxy.and_then(proxy_last_delay_info);
                        json!({
                            "name": n,
                            "type": nt,
                            "delay": delay_info.as_ref().map(|item| item.1),
                            "delay_updated_at": delay_info.map(|item| item.0).unwrap_or_default(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        groups.push(json!({
            "name": name,
            "type": t,
            "now": p.get("now").and_then(|v| v.as_str()).unwrap_or(""),
            "nodes": nodes,
        }));
    }
    groups.sort_by(|a, b| {
        let an = a["name"].as_str().unwrap_or("");
        let bn = b["name"].as_str().unwrap_or("");
        (an == "GLOBAL", an.to_lowercase()).cmp(&(bn == "GLOBAL", bn.to_lowercase()))
    });
    json!({"ok": true, "groups": groups})
}

#[tauri::command(async)]
pub fn test_node_delay(state: State<'_, Shared>, name: String) -> Value {
    let name = name.trim().to_string();
    if name.is_empty() {
        return err("找不到該節點");
    }
    let port = { state.lock().unwrap().store.data.controller_port };
    let path = format!(
        "/proxies/{}/delay?timeout=5000&url={}",
        urlencoding::encode(&name),
        urlencoding::encode(TEST_URL)
    );
    match core::api("GET", port, &path, None, 12) {
        Ok(d) => json!({"ok": true, "name": name, "delay": d.get("delay").and_then(Value::as_u64).unwrap_or(0)}),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn select_proxy(state: State<'_, Shared>, group: String, name: String) -> Value {
    let port = { state.lock().unwrap().store.data.controller_port };
    let path = format!("/proxies/{}", urlencoding::encode(&group));
    match core::api("PUT", port, &path, Some(json!({"name": name})), 6) {
        Ok(_) => ok(),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn test_group_delay(state: State<'_, Shared>, group: String) -> Value {
    let port = { state.lock().unwrap().store.data.controller_port };
    let path = format!(
        "/group/{}/delay?timeout=5000&url={}",
        urlencoding::encode(&group),
        urlencoding::encode(TEST_URL)
    );
    match core::api("GET", port, &path, None, 14) {
        Ok(d) => json!({"ok": true, "delays": d}),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn add_subscription(state: State<'_, Shared>, url: String, name: String) -> Value {
    let text = match Profiles::fetch_remote(&url) {
        Ok(text) => text,
        Err(e) => return err(e),
    };
    let mut s = state.lock().unwrap();
    match s.profiles.register_remote(&url, &name, &text) {
        Ok(entry) => {
            s.store.data.active_profile = entry.id.clone();
            let _ = s.store.save();
            if let Err(e) = do_reload(&mut *s) {
                return err(e);
            }
            json!({"ok": true, "entry": public_entry(&entry)})
        }
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn set_subscription_auto_update(state: State<'_, Shared>, hours: u64) -> Value {
    if ![0, 6, 12, 24].contains(&hours) {
        return err("無效的自動更新間隔");
    }
    let mut s = state.lock().unwrap();
    s.store.data.subscription_update_hours = hours;
    match s.store.save() {
        Ok(_) => json!({"ok": true, "hours": hours}),
        Err(e) => err(format!("保存自動更新設定失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn subscription_auto_update(state: State<'_, Shared>, force: bool) -> Value {
    if SUBSCRIPTION_AUTO_UPDATE_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return json!({"ok": true, "skipped": true, "reason": "busy", "updated": 0, "failed": []});
    }
    let _guard = SubscriptionAutoUpdateGuard;
    let (remotes, had_remotes) = {
        let s = state.lock().unwrap();
        let hours = s.store.data.subscription_update_hours;
        if hours == 0 {
            return json!({"ok": true, "skipped": true, "reason": "disabled", "updated": 0, "failed": []});
        }
        if !force && !s.store.data.last_subscription_update.is_empty() {
            if let Ok(last) = chrono::DateTime::parse_from_rfc3339(&s.store.data.last_subscription_update) {
                if chrono::Local::now().signed_duration_since(last).num_seconds() < (hours as i64 * 3600) {
                    return json!({"ok": true, "skipped": true, "reason": "not_due", "updated": 0, "failed": []});
                }
            }
        }
        let remotes = s
            .profiles
            .entries
            .iter()
            .filter(|e| e.kind == "remote")
            .map(|e| (e.id.clone(), e.name.clone(), s.profiles.update_url(&e.id)))
            .collect::<Vec<_>>();
        let had_remotes = !remotes.is_empty();
        (remotes, had_remotes)
    };
    let mut fetched = Vec::with_capacity(remotes.len());
    for (id, name, url) in remotes {
        let result = match url {
            Ok(url) => Profiles::fetch_remote(&url),
            Err(e) => Err(e),
        };
        fetched.push((id, name, result));
    }
    let mut names = Vec::new();
    let mut failed = Vec::new();
    let mut previous_entries = Vec::new();
    let mut s = state.lock().unwrap();
    for (id, name, result) in fetched {
        let text = match result {
            Ok(text) => text,
            Err(e) => {
                failed.push(json!({"name": name, "error": e}));
                continue;
            }
        };
        let Some(previous) = s.profiles.get(&id).cloned() else {
            failed.push(json!({"name": name, "error": "找不到該訂閱"}));
            continue;
        };
        match s.profiles.apply_remote_validated_text(&id, &text) {
            Ok(_) => {
                previous_entries.push((id, previous));
                names.push(name);
            }
            Err(e) => failed.push(json!({"name": name, "error": e})),
        }
    }
    let mut rolled_back = Vec::new();
    let mut reload_failed = false;
    if !names.is_empty() {
        if let Err(e) = do_reload(&mut *s) {
            reload_failed = true;
            failed.push(json!({"name": "核心重新載入", "error": e}));
            for (id, previous) in previous_entries.iter().rev() {
                match s.profiles.rollback_to(id, previous) {
                    Ok(()) => rolled_back.push(previous.name.clone()),
                    Err(rollback_error) => failed.push(json!({"name": format!("回滾 {}", previous.name), "error": rollback_error})),
                }
            }
            if !rolled_back.is_empty() {
                let _ = do_reload(&mut *s);
            }
        }
    }
    if !names.is_empty() || !had_remotes {
        s.store.data.last_subscription_update = chrono::Local::now().to_rfc3339();
    }
    let _ = s.store.save();
    json!({
        "ok": true,
        "skipped": false,
        "updated": names.len(),
        "names": names,
        "failed": failed,
        "rolled_back": rolled_back,
        "reload_failed": reload_failed,
        "checked_at": s.store.data.last_subscription_update
    })
}

#[tauri::command(async)]
pub fn import_profile(state: State<'_, Shared>) -> Value {
    let picked = rfd::FileDialog::new()
        .add_filter("Clash 配置", &["yaml", "yml"])
        .add_filter("所有檔案", &["*"])
        .pick_file();
    let Some(path) = picked else {
        return json!({"ok": false, "cancelled": true});
    };
    let mut s = state.lock().unwrap();
    match s.profiles.add_local(&path.to_string_lossy()) {
        Ok(entry) => {
            s.store.data.active_profile = entry.id.clone();
            let _ = s.store.save();
            if let Err(e) = do_reload(&mut *s) {
                return err(e);
            }
            json!({"ok": true, "entry": public_entry(&entry)})
        }
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn update_profile(state: State<'_, Shared>, pid: String) -> Value {
    let (previous, url) = {
        let s = state.lock().unwrap();
        let previous = s.profiles.get(&pid).cloned();
        let url = match s.profiles.update_url(&pid) {
            Ok(url) => url,
            Err(e) => return err(e),
        };
        (previous, url)
    };
    let text = match Profiles::fetch_remote(&url) {
        Ok(text) => text,
        Err(e) => return err(e),
    };
    let mut s = state.lock().unwrap();
    if s.profiles.get(&pid).is_none() {
        return err("找不到該訂閱");
    }
    if let Err(e) = s.profiles.apply_remote_validated_text(&pid, &text) {
        return err(e);
    }
    if s.store.data.active_profile == pid {
        if let Err(e) = do_reload(&mut *s) {
            if let Some(previous) = previous {
                return match s.profiles.rollback_to(&pid, &previous) {
                    Ok(()) => {
                        let _ = do_reload(&mut *s);
                        err(format!("更新失敗，已自動回滾：{e}"))
                    }
                    Err(rollback_error) => err(format!(
                        "更新失敗：{e}；自動回滾也失敗：{rollback_error}"
                    )),
                };
            }
            return err(e);
        }
    }
    ok()
}

#[tauri::command(async)]
pub fn delete_profile(state: State<'_, Shared>, pid: String) -> Value {
    let mut s = state.lock().unwrap();
    let was_active = s.store.data.active_profile == pid;
    {
        let a = &mut *s;
        if let Err(e) = a.profiles.delete(&pid, &mut a.store) {
            return err(e);
        }
    }
    if was_active {
        if let Err(e) = do_reload(&mut *s) {
            return err(e);
        }
    }
    ok()
}

#[tauri::command(async)]
pub fn set_active_profile(state: State<'_, Shared>, pid: String) -> Value {
    let mut s = state.lock().unwrap();
    if s.profiles.get(&pid).is_none() {
        return err("找不到該配置");
    }
    s.store.data.active_profile = pid;
    let _ = s.store.save();
    match do_reload(&mut *s) {
        Ok(_) => ok(),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn get_live(state: State<'_, Shared>) -> Value {
    let port = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        s.store.data.controller_port
    };
    // Ask the core directly: an unreachable core already maps to
    // `{"running": false}`, so a separate /version probe on every one-second
    // poll only adds another HTTP round trip.
    match core::api("GET", port, "/connections", None, 5) {
        Ok(d) => {
            // Borrow the connections array instead of cloning the whole response
            // on every one-second live poll.
            let empty: Vec<Value> = Vec::new();
            let raw = d.get("connections").and_then(|v| v.as_array()).unwrap_or(&empty);
            let connections: Vec<Value> = raw
                .iter()
                .map(|c| {
                    let host = c
                        .get("metadata")
                        .and_then(|meta| {
                            meta.get("host")
                                .and_then(|v| v.as_str())
                                .or_else(|| meta.get("destinationIP").and_then(|v| v.as_str()))
                        })
                        .unwrap_or("");
                    json!({
                        "id": c.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "upload": c.get("upload").and_then(|v| v.as_u64()).unwrap_or(0),
                        "download": c.get("download").and_then(|v| v.as_u64()).unwrap_or(0),
                        "host": host,
                        "rule": c.get("rule").and_then(|v| v.as_str()).unwrap_or(""),
                        "rulePayload": c.get("rulePayload").and_then(|v| v.as_str()).unwrap_or(""),
                        "chains": c.get("chains").cloned().unwrap_or_else(|| json!([])),
                    })
                })
                .collect();
            json!({
                "running": true,
                "up_total": d.get("uploadTotal").and_then(|v| v.as_u64()).unwrap_or(0),
                "down_total": d.get("downloadTotal").and_then(|v| v.as_u64()).unwrap_or(0),
                "count": raw.len(),
                "connections": connections,
            })
        }
        Err(_) => json!({"running": false}),
    }
}

#[tauri::command(async)]
pub fn save_stats_export(format: String, content: String) -> Value {
    let ext = if format.eq_ignore_ascii_case("csv") { "csv" } else { "json" };
    let folder = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|p| p.join("Downloads")))
        .unwrap_or_else(data_dir);
    if let Err(e) = fs::create_dir_all(&folder) {
        return err(format!("無法建立下載資料夾：{e}"));
    }
    let name = format!(
        "KumoRoute-stats-{}.{}",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        ext
    );
    let path = folder.join(name);
    let bytes = if ext == "csv" {
        format!("\u{feff}{content}").into_bytes()
    } else {
        content.into_bytes()
    };
    match fs::write(&path, bytes) {
        Ok(_) => json!({"ok": true, "path": path.to_string_lossy()}),
        Err(e) => err(format!("匯出失敗：{e}")),
    }
}

fn backup_payload(s: &AppState) -> Result<Value, String> {
    let profiles = s
        .profiles
        .entries
        .iter()
        .filter(|e| e.kind != "builtin")
        .map(|e| {
            let content = fs::read_to_string(s.profiles.path_of(&e.id))
                .map_err(|error| format!("讀取配置 {} 失敗：{error}", e.name))?;
            Ok(json!({
                "id": e.id,
                "name": e.name,
                "kind": e.kind,
                "url": e.url,
                "updated_at": e.updated_at,
                "content": content
            }))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(json!({
        "schema": 1,
        "app_version": APP_VERSION,
        "created_at": chrono::Local::now().to_rfc3339(),
        "settings": {
            "mixed_port": s.store.data.mixed_port,
            "controller_port": s.store.data.controller_port,
            "mode": s.store.data.mode,
            "vpn_disable_system_proxy": s.store.data.vpn_disable_system_proxy,
            "vpn_restore_system_proxy": s.store.data.vpn_restore_system_proxy,
            "network_mode": s.store.data.network_mode,
            "force_disable_ipv6": s.store.data.force_disable_ipv6,
            "dns_mode": s.store.data.dns_mode,
            "subscription_update_hours": s.store.data.subscription_update_hours,
            "last_subscription_update": s.store.data.last_subscription_update
        },
        "active_profile": s.store.data.active_profile,
        "profiles": profiles,
        "notice": "VPN credentials are stored separately in Windows Credential Manager and are not included."
    }))
}

fn apply_backup_payload(s: &mut AppState, payload: &Value) -> Result<(), String> {
    if payload.get("schema").and_then(Value::as_u64) != Some(1) {
        return Err("不支援的備份格式".into());
    }
    let settings = match payload.get("settings") {
        None => None,
        Some(Value::Object(value)) => Some(value),
        Some(_) => return Err("備份中的設定格式錯誤".into()),
    };

    let mut mixed_port = s.store.data.mixed_port;
    let mut controller_port = s.store.data.controller_port;
    for (key, target) in [("mixed_port", &mut mixed_port), ("controller_port", &mut controller_port)] {
        if let Some(value) = settings.and_then(|items| items.get(key)) {
            let port = value.as_u64().ok_or_else(|| format!("備份中的 {key} 格式錯誤"))?;
            if !(1024..=65535).contains(&port) {
                return Err("備份中的連接埠必須介於 1024 與 65535".into());
            }
            *target = port as u16;
        }
    }
    if mixed_port == controller_port {
        return Err("備份中的混合代理與控制埠不可相同".into());
    }

    let mut update_hours = s.store.data.subscription_update_hours;
    if let Some(value) = settings.and_then(|items| items.get("subscription_update_hours")) {
        update_hours = value.as_u64().ok_or("備份中的訂閱更新間隔格式錯誤")?;
        if ![0, 6, 12, 24].contains(&update_hours) {
            return Err("備份中的訂閱更新間隔無效".into());
        }
    }
    let bool_setting = |key: &str, current: bool| -> Result<bool, String> {
        match settings.and_then(|items| items.get(key)) {
            None => Ok(current),
            Some(Value::Bool(value)) => Ok(*value),
            Some(_) => Err(format!("備份中的 {key} 必須是布林值")),
        }
    };
    let vpn_disable = bool_setting("vpn_disable_system_proxy", s.store.data.vpn_disable_system_proxy)?;
    let vpn_restore = bool_setting("vpn_restore_system_proxy", s.store.data.vpn_restore_system_proxy)?;
    let force_ipv6_off = bool_setting("force_disable_ipv6", s.store.data.force_disable_ipv6)?;

    let string_setting = |key: &str, current: &str, allowed: &[&str]| -> Result<String, String> {
        match settings.and_then(|items| items.get(key)) {
            None => Ok(current.to_string()),
            Some(Value::String(value)) if allowed.contains(&value.as_str()) => Ok(value.clone()),
            Some(_) => Err(format!("備份中的 {key} 無效")),
        }
    };
    let mode = string_setting("mode", &s.store.data.mode, &["rule", "global", "direct"])?;
    let network_mode = string_setting("network_mode", &s.store.data.network_mode, &["proxy", "vpn", "coexist"])?;
    let dns_mode = string_setting("dns_mode", &s.store.data.dns_mode, &["auto", "backup"])?;
    let last_update = match settings.and_then(|items| items.get("last_subscription_update")) {
        None => s.store.data.last_subscription_update.clone(),
        Some(Value::String(value)) => {
            if !value.is_empty() && chrono::DateTime::parse_from_rfc3339(value).is_err() {
                return Err("備份中的訂閱更新時間格式錯誤".into());
            }
            value.clone()
        }
        Some(_) => return Err("備份中的訂閱更新時間格式錯誤".into()),
    };

    let items = match payload.get("profiles") {
        None => &[][..],
        Some(Value::Array(values)) => values.as_slice(),
        Some(_) => return Err("備份中的訂閱資料格式錯誤".into()),
    };
    let builtin = s.profiles.entries.iter().filter(|e| e.kind == "builtin").cloned().collect::<Vec<_>>();
    let mut staged = Vec::new();
    let mut used = builtin.iter().map(|e| e.id.clone()).collect::<std::collections::HashSet<_>>();
    for item in items {
        let Some(object) = item.as_object() else {
            return Err("備份中的訂閱項目格式錯誤".into());
        };
        let content = object.get("content").and_then(Value::as_str).unwrap_or("");
        if content.is_empty() {
            continue;
        }
        let parsed: serde_yaml::Value = serde_yaml::from_str(content)
            .map_err(|e| format!("備份中的 YAML 無法解析：{e}"))?;
        if !parsed.is_mapping() {
            return Err("備份中的 YAML 不是 Clash 配置".into());
        }
        let mut id = object.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if !regex::Regex::new(r"^[A-Za-z0-9_-]{1,64}$").unwrap().is_match(&id) || used.contains(&id) {
            id = uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect();
        }
        used.insert(id.clone());
        let kind = if object.get("kind").and_then(Value::as_str) == Some("remote") { "remote" } else { "local" };
        let url = object.get("url").and_then(Value::as_str).unwrap_or("").to_string();
        if kind == "remote" {
            let parsed_url = url::Url::parse(&url).map_err(|_| "備份中的遠端訂閱網址無效")?;
            if !matches!(parsed_url.scheme(), "http" | "https")
                || parsed_url.host_str().is_none()
                || !parsed_url.username().is_empty()
                || parsed_url.password().is_some()
            {
                return Err("備份中的遠端訂閱網址不安全".into());
            }
        }
        let name = object.get("name").and_then(Value::as_str).unwrap_or(&id).chars().take(128).collect::<String>();
        let updated_at = object
            .get("updated_at")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| chrono::Local::now().to_rfc3339());
        staged.push((Entry {
            id: id.clone(),
            name,
            kind: kind.into(),
            url,
            updated_at,
        }, content.to_string()));
    }

    let mut entries = builtin;
    entries.extend(staged.iter().map(|(entry, _)| entry.clone()));
    let requested_active = payload.get("active_profile").and_then(Value::as_str).unwrap_or("");
    let active = if entries.iter().any(|e| e.id == requested_active) {
        requested_active.to_string()
    } else {
        entries.first().map(|e| e.id.clone()).unwrap_or_default()
    };

    s.store.data.mixed_port = mixed_port;
    s.store.data.controller_port = controller_port;
    s.store.data.subscription_update_hours = update_hours;
    s.store.data.vpn_disable_system_proxy = vpn_disable;
    s.store.data.vpn_restore_system_proxy = vpn_restore;
    s.store.data.force_disable_ipv6 = force_ipv6_off;
    s.store.data.mode = mode;
    s.store.data.network_mode = network_mode;
    s.store.data.dns_mode = dns_mode;
    s.store.data.last_subscription_update = last_update;
    for (entry, content) in staged {
        crate::state::atomic_write(&s.profiles.path_of(&entry.id), &content)
            .map_err(|e| format!("寫入配置失敗：{e}"))?;
    }
    s.profiles.entries = entries;
    s.store.data.active_profile = active;
    let index = serde_json::to_string_pretty(&s.profiles.entries).map_err(|e| e.to_string())?;
    crate::state::atomic_write(&s.profiles.root.join("index.json"), &index)
        .map_err(|e| format!("寫入配置索引失敗：{e}"))?;
    s.store.save()
}

#[tauri::command(async)]
pub fn export_backup(state: State<'_, Shared>) -> Value {
    let s = state.lock().unwrap();
    let folder = dirs::download_dir().or_else(|| dirs::home_dir().map(|p| p.join("Downloads"))).unwrap_or_else(data_dir);
    if let Err(e) = fs::create_dir_all(&folder) {
        return err(format!("無法建立下載資料夾：{e}"));
    }
    let path = folder.join(format!("KumoRoute-backup-{}.json", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")));
    let payload = match backup_payload(&s) {
        Ok(value) => value,
        Err(e) => return err(format!("建立備份失敗：{e}")),
    };
    let text = match serde_json::to_string_pretty(&payload) {
        Ok(value) => value,
        Err(e) => return err(format!("建立備份失敗：{e}")),
    };
    match crate::state::atomic_write(&path, &text) {
        Ok(_) => json!({"ok": true, "path": path.to_string_lossy()}),
        Err(e) => err(format!("建立備份失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn import_backup(state: State<'_, Shared>) -> Value {
    let Some(path) = rfd::FileDialog::new().add_filter("KumoRoute 備份", &["json"]).pick_file() else {
        return json!({"ok": false, "cancelled": true});
    };
    let payload = match fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
        Some(value) => value,
        None => return err("無法讀取備份檔"),
    };
    let mut s = state.lock().unwrap();
    let safety = match backup_payload(&s) {
        Ok(value) => value,
        Err(e) => return err(format!("無法建立還原前安全備份：{e}")),
    };
    let safety_path = data_dir().join("backups").join(format!("pre-restore-{}.json", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")));
    if let Err(e) = fs::create_dir_all(safety_path.parent().unwrap_or(&data_dir())) {
        return err(format!("無法建立安全備份資料夾：{e}"));
    }
    let safety_text = match serde_json::to_string_pretty(&safety) {
        Ok(value) => value,
        Err(e) => return err(format!("無法建立還原前安全備份：{e}")),
    };
    if let Err(e) = crate::state::atomic_write(&safety_path, &safety_text) {
        return err(format!("無法建立還原前安全備份：{e}"));
    }
    if let Err(e) = apply_backup_payload(&mut s, &payload) {
        let _ = apply_backup_payload(&mut s, &safety);
        return err(format!("還原備份失敗：{e}"));
    }
    if let Err(e) = do_reload(&mut *s) {
        let _ = apply_backup_payload(&mut s, &safety);
        let _ = do_reload(&mut *s);
        return err(format!("還原備份失敗：{e}"));
    }
    json!({"ok": true, "path": path.to_string_lossy(), "safety_backup": safety_path.to_string_lossy()})
}

#[tauri::command(async)]
pub fn check_update() -> Value {
    let github = ureq::get("https://api.github.com/repos/cypwlp/kumoroute/releases/latest")
        .set("User-Agent", SUB_UA)
        .set("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(5))
        .call()
        .ok()
        .and_then(|r| r.into_json::<Value>().ok());
    let release: Value = match github {
        Some(v) => v,
        None => match ureq::get(MIRROR_RELEASE_URL)
            .set("User-Agent", SUB_UA)
            .timeout(std::time::Duration::from_secs(4))
            .call()
        {
            Ok(response) => match response.into_json::<Value>() {
                Ok(v) if v.get("tag_name").and_then(Value::as_str).is_some() => v,
                _ => return err("檢查更新失敗：鏡像回應格式不正確"),
            },
            Err(_) => return err("檢查更新失敗：GitHub 與大陸鏡像皆無法連線"),
        },
    };
    let latest = release
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start_matches('v');
    let current = APP_VERSION.trim_start_matches('v');
    let number_key = |value: &str| -> Vec<u64> {
        regex::Regex::new(r"\d+")
            .unwrap()
            .find_iter(value)
            .map(|m| m.as_str().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let mut latest_key = number_key(latest);
    let mut current_key = number_key(current);
    latest_key.resize(4, 0);
    current_key.resize(4, 0);
    json!({
        "ok": true,
        "current": current,
        "latest": latest,
        "update_available": latest_key > current_key,
        "url": release.get("html_url").and_then(|v| v.as_str()).unwrap_or("https://github.com/cypwlp/kumoroute/releases/latest"),
        "published_at": release.get("published_at").and_then(|v| v.as_str()).unwrap_or(""),
        "notes": release.get("body").and_then(|v| v.as_str()).unwrap_or("").chars().take(4000).collect::<String>(),
        "asset": update_asset(&release, install_mode() == "portable"),
        "install_mode": install_mode(),
    })
}

fn set_update_download_progress_state(
    progress: Option<&UpdateDownloadState>,
    phase: &str,
    received: u64,
    total: u64,
    path: Option<&Path>,
    error: Option<&str>,
    resumed: bool,
) {
    let Some(progress) = progress else {
        return;
    };
    let active = matches!(phase, "downloading" | "verifying");
    let percent = if total > 0 {
        ((received.min(total) as f64 / total as f64) * 100.0).round() as u64
    } else {
        0
    };
    progress.update(json!({
        "active": active,
        "phase": phase,
        "received": received,
        "total": total,
        "percent": percent,
        "path": path.map(|v| v.to_string_lossy().to_string()),
        "error": error,
        "resumed": resumed
    }));
}

fn set_update_download_progress(
    progress: Option<&UpdateDownloadState>,
    phase: &str,
    received: u64,
    total: u64,
    path: Option<&Path>,
    error: Option<&str>,
) {
    set_update_download_progress_state(progress, phase, received, total, path, error, false);
}

const UPDATE_MAX_BYTES: u64 = 700 * 1024 * 1024;

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct UpdatePartialMeta {
    sha256: String,
    url: String,
    #[serde(default)]
    etag: String,
    #[serde(default)]
    last_modified: String,
}

fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, _end) = range.split_once('-')?;
    let start = start.trim().parse::<u64>().ok()?;
    let total = match total.trim() {
        "*" => None,
        other => Some(other.parse::<u64>().ok()?),
    };
    Some((start, total))
}

fn parse_unsatisfied_range_total(value: &str) -> Option<u64> {
    let rest = value.trim().strip_prefix("bytes ")?;
    rest.strip_prefix("*/")?.trim().parse::<u64>().ok()
}

fn clear_update_partial(partial: &Path, meta: &Path) {
    let _ = fs::remove_file(partial);
    let _ = fs::remove_file(meta);
}

fn write_update_partial_meta(meta_path: &Path, meta: &UpdatePartialMeta) -> Result<(), String> {
    let text = serde_json::to_string(meta).map_err(|e| format!("寫入續傳資訊失敗：{e}"))?;
    fs::write(meta_path, text).map_err(|e| format!("寫入續傳資訊失敗：{e}"))
}

fn read_update_partial_meta(meta_path: &Path) -> Option<UpdatePartialMeta> {
    serde_json::from_str(&fs::read_to_string(meta_path).ok()?).ok()
}

fn update_download_agent() -> ureq::Agent {
    // `.timeout()` is an overall deadline: 120 seconds killed slow but progressing
    // downloads and forced a restart from zero. Use connect + per-read/write stall
    // timeouts instead; a stalled transfer fails and resumes via HTTP Range.
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(30))
        .build()
}

fn verify_partial_sha256(path: &Path, expected: &str) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 262144];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => hasher.update(&buffer[..read]),
            Err(_) => return false,
        }
    }
    format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(expected)
}

fn stream_update_body(
    response: ureq::Response,
    partial: &Path,
    offset: u64,
    total: u64,
    resumed: bool,
    progress: Option<&UpdateDownloadState>,
) -> Result<(String, u64), String> {
    let mut hasher = Sha256::new();
    if offset > 0 {
        let mut existing = File::open(partial).map_err(|e| format!("讀取續傳檔失敗：{e}"))?;
        let mut buffer = [0u8; 262144];
        let mut read_total = 0u64;
        loop {
            let read = existing.read(&mut buffer).map_err(|e| format!("讀取續傳檔失敗：{e}"))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            read_total += read as u64;
        }
        if read_total != offset {
            return Err("續傳檔大小不一致".to_string());
        }
        drop(existing);
    }
    let mut file = if offset > 0 {
        OpenOptions::new()
            .append(true)
            .open(partial)
            .map_err(|e| format!("開啟續傳檔失敗：{e}"))?
    } else {
        File::create(partial).map_err(|e| format!("建立更新檔失敗：{e}"))?
    };
    let mut reader = response.into_reader();
    let mut buffer = [0u8; 262144];
    let mut written = offset;
    let mut last_progress = Instant::now();
    set_update_download_progress_state(progress, "downloading", written, total, None, None, resumed);
    loop {
        if progress.map(|state| state.cancel.load(Ordering::SeqCst)).unwrap_or(false) {
            return Err("更新下載已取消".to_string());
        }
        let read = match reader.read(&mut buffer) {
            Ok(read) => read,
            Err(e) => {
                set_update_download_progress_state(progress, "downloading", written, total, None, None, resumed);
                return Err(format!("讀取更新失敗：{e}"));
            }
        };
        if read == 0 {
            break;
        }
        written += read as u64;
        if written > total {
            return Err("更新檔大小超出宣告值".to_string());
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read]).map_err(|e| format!("寫入更新失敗：{e}"))?;        if written == total || last_progress.elapsed() >= Duration::from_millis(120) {
            set_update_download_progress_state(progress, "downloading", written, total, None, None, resumed);
            last_progress = Instant::now();
        }
    }
    file.sync_all().map_err(|e| format!("同步更新檔失敗：{e}"))?;
    if written != total {
        // Keep the `.part` file so the next attempt resumes with Range.
        set_update_download_progress_state(progress, "downloading", written, total, None, None, resumed);
        return Err("更新檔下載不完整".to_string());
    }
    set_update_download_progress_state(progress, "verifying", written, total, None, None, resumed);
    Ok((format!("{:x}", hasher.finalize()), written))
}

fn download_update_into(
    url: &str,
    safe_name: &str,
    expected: &str,
    folder: &Path,
    progress: Option<&UpdateDownloadState>,
) -> Result<PathBuf, String> {
    fs::create_dir_all(folder).map_err(|e| format!("無法建立下載資料夾：{e}"))?;
    let destination = folder.join(safe_name);
    let partial = folder.join(format!("{safe_name}.part"));
    let meta_path = folder.join(format!("{safe_name}.part.json"));

    let meta_valid = read_update_partial_meta(&meta_path)
        .map(|meta| meta.sha256.eq_ignore_ascii_case(expected) && meta.url == url)
        .unwrap_or(false);
    if !partial.is_file() || !meta_valid {
        clear_update_partial(&partial, &meta_path);
    }

    let agent = update_download_agent();
    let mut full_retry_available = true;
    loop {
        let mut offset = fs::metadata(&partial).map(|meta| meta.len()).unwrap_or(0);
        if offset > UPDATE_MAX_BYTES {
            clear_update_partial(&partial, &meta_path);
            offset = 0;
        }
        let meta = read_update_partial_meta(&meta_path);
        let mut request = agent.get(url).set("User-Agent", SUB_UA);
        if offset > 0 {
            request = request.set("Range", &format!("bytes={offset}-"));
            if let Some(meta) = meta.as_ref() {
                let validator = if !meta.etag.is_empty() {
                    meta.etag.as_str()
                } else {
                    meta.last_modified.as_str()
                };
                if !validator.is_empty() {
                    request = request.set("If-Range", validator);
                }
            }
        }
        let response = match request.call() {
            Ok(response) => response,
            Err(ureq::Error::Status(416, response)) => {
                let existing_total = response
                    .header("Content-Range")
                    .and_then(parse_unsatisfied_range_total);
                if let Some(total) = existing_total {
                    if offset > 0 && offset == total && verify_partial_sha256(&partial, expected) {
                        if destination.exists() {
                            fs::remove_file(&destination).map_err(|e| format!("覆寫更新檔失敗：{e}"))?;
                        }
                        fs::rename(&partial, &destination).map_err(|e| format!("儲存更新檔失敗：{e}"))?;
                        let _ = fs::remove_file(&meta_path);
                        set_update_download_progress(progress, "complete", total, total, Some(&destination), None);
                        return Ok(destination);
                    }
                }
                if full_retry_available {
                    full_retry_available = false;
                    clear_update_partial(&partial, &meta_path);
                    continue;
                }
                return Err("更新檔續傳失敗（HTTP 416）".to_string());
            }
            Err(error) => return Err(format!("下載更新失敗：{error}")),
        };

        let status = response.status();
        let (start_offset, total, resumed, etag, last_modified) = match status {
            206 => {
                let Some((start, total_opt)) = response.header("Content-Range").and_then(parse_content_range) else {
                    if full_retry_available {
                        full_retry_available = false;
                        clear_update_partial(&partial, &meta_path);
                        continue;
                    }
                    return Err("更新伺服器回傳無效的 Content-Range".to_string());
                };
                if start != offset {
                    if full_retry_available {
                        full_retry_available = false;
                        clear_update_partial(&partial, &meta_path);
                        continue;
                    }
                    return Err("更新伺服器回傳的續傳位置不一致".to_string());
                }
                let Some(total) = total_opt else {
                    if full_retry_available {
                        full_retry_available = false;
                        clear_update_partial(&partial, &meta_path);
                        continue;
                    }
                    return Err("更新伺服器未提供完整檔案大小".to_string());
                };
                (
                    offset,
                    total,
                    offset > 0,
                    response.header("ETag").unwrap_or("").to_string(),
                    response.header("Last-Modified").unwrap_or("").to_string(),
                )
            }
            200 => {
                if offset > 0 {
                    clear_update_partial(&partial, &meta_path);
                }
                let Some(total) = response.header("Content-Length").and_then(|value| value.parse::<u64>().ok()) else {
                    return Err("更新檔缺少有效的 Content-Length".to_string());
                };
                (
                    0,
                    total,
                    false,
                    response.header("ETag").unwrap_or("").to_string(),
                    response.header("Last-Modified").unwrap_or("").to_string(),
                )
            }
            other => return Err(format!("更新伺服器回應 HTTP {other}")),
        };
        if total == 0 || total > UPDATE_MAX_BYTES {
            clear_update_partial(&partial, &meta_path);
            return Err("更新檔大小無效或超過安全上限".to_string());
        }
        if start_offset > 0 {
            let length = fs::metadata(&partial).map(|meta| meta.len()).unwrap_or(0);
            if length != start_offset {
                if full_retry_available {
                    full_retry_available = false;
                    clear_update_partial(&partial, &meta_path);
                    continue;
                }
                return Err("續傳檔狀態不一致".to_string());
            }
        }
        write_update_partial_meta(
            &meta_path,
            &UpdatePartialMeta {
                sha256: expected.to_string(),
                url: url.to_string(),
                etag,
                last_modified,
            },
        )?;
        let (actual, written) = stream_update_body(response, &partial, start_offset, total, resumed, progress)?;
        if !actual.eq_ignore_ascii_case(expected) {
            clear_update_partial(&partial, &meta_path);
            if full_retry_available {
                full_retry_available = false;
                continue;
            }
            return Err("更新檔 SHA256 校驗失敗".to_string());
        }
        if destination.exists() {
            fs::remove_file(&destination).map_err(|e| format!("覆寫更新檔失敗：{e}"))?;
        }
        fs::rename(&partial, &destination).map_err(|e| format!("儲存更新檔失敗：{e}"))?;
        let _ = fs::remove_file(&meta_path);
        set_update_download_progress(progress, "complete", written, total, Some(&destination), None);
        return Ok(destination);
    }
}

fn download_update(
    url: &str,
    filename: &str,
    checksum_url: &str,
    progress: Option<&UpdateDownloadState>,
) -> Result<PathBuf, String> {
    let safe_name = Path::new(filename)
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or_else(|| "更新檔名無效".to_string())?;
    if safe_name != filename || update_asset_score(safe_name, std::env::consts::OS, false).is_none() {
        return Err("更新檔名或平台不相符".to_string());
    }
    if !safe_update_url(url) || !safe_update_url(checksum_url) {
        return Err("不安全的更新下載網址".to_string());
    }
    let folder = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|p| p.join("Downloads")))
        .unwrap_or_else(data_dir);
    set_update_download_progress(progress, "verifying", 0, 0, None, None);

    let sums = ureq::get(checksum_url)
        .set("User-Agent", SUB_UA)
        .timeout(Duration::from_secs(30))
        .call()
        .map_err(|e| format!("下載校驗檔失敗：{e}"))?
        .into_string()
        .map_err(|e| format!("讀取校驗檔失敗：{e}"))?;
    let expected = parse_sha256sums(&sums, safe_name).ok_or_else(|| "找不到更新檔的 SHA256 校驗值".to_string())?;
    download_update_into(url, safe_name, &expected, &folder, progress)
}

fn open_update_installer(path: &str) -> Result<(), String> {
    let target = fs::canonicalize(path).map_err(|e| format!("找不到更新安裝檔：{e}"))?;
    let downloads = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|p| p.join("Downloads")))
        .unwrap_or_else(data_dir);
    let downloads = fs::canonicalize(downloads).map_err(|e| format!("找不到下載資料夾：{e}"))?;
    if target.parent() != Some(downloads.as_path()) || !target.is_file() {
        return Err("更新安裝檔位置不安全或不存在".to_string());
    }
    let extension = target.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
    let valid = match std::env::consts::OS {
        "windows" => extension == "exe",
        "macos" => extension == "dmg",
        "linux" => extension == "appimage" || extension == "deb",
        _ => false,
    };
    if !valid {
        return Err("不支援的更新安裝檔格式".to_string());
    }
    #[cfg(windows)]
    {
        Command::new(&target)
            .args(WINDOWS_UPDATE_INSTALLER_ARGS)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("啟動原地更新安裝程式失敗：{e}"))
    }
    #[cfg(not(windows))]
    {
        open::that(&target).map_err(|e| format!("啟動更新安裝檔失敗：{e}"))
    }
}

#[tauri::command(async)]
pub fn install_update(url: String, filename: String, sha256_url: String) -> Value {
    match download_update(&url, &filename, &sha256_url, None) {
        Ok(path) => json!({"ok": true, "path": path.to_string_lossy()}),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn start_update_download(
    state: State<'_, Shared>,
    url: String,
    filename: String,
    sha256_url: String,
) -> Value {
    let download = {
        let s = state.lock().unwrap();
        s.update_download.clone()
    };
    let current = download.snapshot();
    if current.get("active").and_then(Value::as_bool).unwrap_or(false) {
        return err("已有更新正在下載");
    }
    download.cancel.store(false, Ordering::SeqCst);
    set_update_download_progress(Some(&download), "verifying", 0, 0, None, None);    let initial_status = download.snapshot();
    let worker = download.clone();
    std::thread::spawn(move || {
        match download_update(&url, &filename, &sha256_url, Some(&worker)) {
            Ok(_) => {}
            Err(e) => {
                let phase = if worker.cancel.load(Ordering::SeqCst) {
                    "cancelled"
                } else {
                    "error"
                };
                let latest = worker.snapshot();
                let received = latest.get("received").and_then(Value::as_u64).unwrap_or(0);
                let total = latest.get("total").and_then(Value::as_u64).unwrap_or(0);
                let resumed = latest.get("resumed").and_then(Value::as_bool).unwrap_or(false);
                set_update_download_progress_state(Some(&worker), phase, received, total, None, Some(&e), resumed);
            }
        }
    });
    json!({"ok": true, "started": true, "status": initial_status})
}

#[tauri::command(async)]
pub fn update_download_status(state: State<'_, Shared>) -> Value {
    let download = {
        let s = state.lock().unwrap();
        s.update_download.clone()
    };
    json!({"ok": true, "status": download.snapshot()})
}

#[tauri::command(async)]
pub fn cancel_update_download(state: State<'_, Shared>) -> Value {
    let download = {
        let s = state.lock().unwrap();
        s.update_download.clone()
    };
    let current = download.snapshot();
    if !current.get("active").and_then(Value::as_bool).unwrap_or(false) {
        return json!({"ok": true, "cancelled": false});
    }
    download.cancel.store(true, Ordering::SeqCst);
    json!({"ok": true, "cancelled": true})
}

fn version_key(value: &str) -> Vec<u64> {
    static DIGITS: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let digits = DIGITS.get_or_init(|| regex::Regex::new(r"\d+").expect("valid version regex"));
    let mut key = digits
        .find_iter(value)
        .map(|m| m.as_str().parse::<u64>().unwrap_or(0))
        .collect::<Vec<_>>();
    key.resize(4, 0);
    key
}

fn version_at_least(current: &str, target: &str) -> bool {
    if target.trim().is_empty() {
        return false;
    }
    version_key(current) >= version_key(target)
}

fn updates_dir() -> PathBuf {
    data_dir().join("updates")
}

fn update_state_path() -> PathBuf {
    updates_dir().join("state.json")
}

fn previous_backup_dir() -> PathBuf {
    updates_dir().join("previous")
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("建立更新備份資料夾失敗：{e}"))?;
    for entry in fs::read_dir(src).map_err(|e| format!("讀取目前安裝資料夾失敗：{e}"))? {
        let entry = entry.map_err(|e| format!("讀取安裝檔案失敗：{e}"))?;
        let file_type = entry.file_type().map_err(|e| format!("讀取檔案類型失敗：{e}"))?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), target).map_err(|e| format!("複製安裝檔案失敗：{e}"))?;
        }
    }
    Ok(())
}

fn create_update_backup(target_version: &str) -> Result<Value, String> {
    let exe = std::env::current_exe().map_err(|e| format!("找不到目前程式路徑：{e}"))?;
    let app_dir = exe
        .parent()
        .ok_or_else(|| "找不到目前安裝資料夾".to_string())?;
    let backup = previous_backup_dir();
    if backup.exists() {
        fs::remove_dir_all(&backup).map_err(|e| format!("清理舊版備份失敗：{e}"))?;
    }
    fs::create_dir_all(updates_dir()).map_err(|e| format!("建立更新資料夾失敗：{e}"))?;
    copy_dir_recursive(app_dir, &backup)?;
    let state = json!({
        "pending": true,
        "completed": false,
        "failed": false,
        "from_version": APP_VERSION,
        "target_version": target_version,
        "backup_dir": backup.to_string_lossy(),
        "install_dir": app_dir.to_string_lossy(),
        "executable": exe.to_string_lossy(),
        "install_mode": install_mode(),
        "created_at": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
    });
    fs::write(update_state_path(), serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?)
        .map_err(|e| format!("寫入更新狀態失敗：{e}"))?;
    Ok(state)
}

fn read_update_state() -> Value {
    fs::read_to_string(update_state_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}))
}

#[tauri::command(async)]
pub fn get_update_state() -> Value {
    let mut state = read_update_state();
    let target = state.get("target_version").and_then(Value::as_str).unwrap_or("").to_string();
    let pending = state.get("pending").and_then(Value::as_bool).unwrap_or(false);
    if pending && version_at_least(APP_VERSION, &target) {
        state["pending"] = json!(false);
        state["completed"] = json!(true);
        let _ = fs::write(update_state_path(), serde_json::to_string_pretty(&state).unwrap_or_default());
    }
    let pending_now = state.get("pending").and_then(Value::as_bool).unwrap_or(false);
    let backup = previous_backup_dir();
    json!({
        "ok": true,
        "current_version": APP_VERSION,
        "install_mode": install_mode(),
        "backup_available": backup.is_dir(),
        "previous_version": state.get("from_version").and_then(Value::as_str).unwrap_or(""),
        "target_version": target,
        "pending": pending_now,
        "failed": pending_now && !version_at_least(APP_VERSION, &target),
        "completed": state.get("completed").and_then(Value::as_bool).unwrap_or(false),
        "created_at": state.get("created_at").and_then(Value::as_str).unwrap_or(""),
        "backup_dir": backup.to_string_lossy()
    })
}

const UPDATE_HELPER_SCRIPT: &str = r#"param(
  [Parameter(Mandatory=$true)][ValidateSet('portable','rollback')][string]$Action,
  [string]$Archive = '',
  [Parameter(Mandatory=$true)][string]$AppDir,
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$Backup
)
$ErrorActionPreference = 'Stop'
$updateRoot = Split-Path -Parent $Backup
$logPath = Join-Path $updateRoot 'apply-update.log'
Start-Transcript -Path $logPath -Append | Out-Null
function Wait-KumoRouteExit {
  for ($i = 0; $i -lt 80; $i++) {
    try {
      $stream = [System.IO.File]::Open($Exe, 'Open', 'ReadWrite', 'None')
      $stream.Close()
      return
    } catch { Start-Sleep -Milliseconds 500 }
  }
  throw 'KumoRoute 程式檔仍在執行，無法完成更新。'
}
function Restore-Backup {
  if (Test-Path -LiteralPath $Backup) {
    Copy-Item -Path (Join-Path $Backup '*') -Destination $AppDir -Recurse -Force
    Start-Process -FilePath $Exe -WorkingDirectory $AppDir
  }
}
try {
  Start-Sleep -Milliseconds 1200
  Wait-KumoRouteExit
  if ($Action -eq 'portable') {
    $temp = Join-Path $env:TEMP ('KumoRoute-update-' + [guid]::NewGuid().ToString('N'))
    try {
      Expand-Archive -LiteralPath $Archive -DestinationPath $temp -Force
      $source = Join-Path $temp 'KumoRoute'
      if (-not (Test-Path -LiteralPath (Join-Path $source 'KumoRoute.exe'))) { throw '更新 ZIP 內容不完整。' }
      Copy-Item -Path (Join-Path $source '*') -Destination $AppDir -Recurse -Force
    } finally {
      if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    }
  } else {
    Copy-Item -Path (Join-Path $Backup '*') -Destination $AppDir -Recurse -Force
  }
  Start-Process -FilePath $Exe -WorkingDirectory $AppDir
} catch {
  ($_ | Out-String) | Add-Content -LiteralPath $logPath
  Restore-Backup
  exit 1
} finally {
  Stop-Transcript | Out-Null
}
"#;

fn write_update_helper() -> Result<PathBuf, String> {
    let path = updates_dir().join("apply-update.ps1");
    fs::create_dir_all(updates_dir()).map_err(|e| format!("建立更新資料夾失敗：{e}"))?;
    fs::write(&path, UPDATE_HELPER_SCRIPT).map_err(|e| format!("寫入更新輔助程式失敗：{e}"))?;
    Ok(path)
}

#[cfg(windows)]
fn launch_update_helper(action: &str, archive: &str, app_dir: &str, exe: &str, backup: &str) -> Result<(), String> {
    let script = write_update_helper()?;
    hidden_command("powershell.exe")
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script.to_string_lossy().as_ref(),
            "-Action",
            action,
            "-Archive",
            archive,
            "-AppDir",
            app_dir,
            "-Exe",
            exe,
            "-Backup",
            backup,
        ])
        .spawn()
        .map_err(|e| format!("啟動更新輔助程式失敗：{e}"))?;
    Ok(())
}

#[cfg(not(windows))]
fn launch_update_helper(_action: &str, _archive: &str, _app_dir: &str, _exe: &str, _backup: &str) -> Result<(), String> {
    Err("此平台不支援背景更新輔助程式".to_string())
}

#[tauri::command(async)]
pub fn rollback_update(app: tauri::AppHandle) -> Value {
    let state = read_update_state();
    let backup = previous_backup_dir();
    if !backup.is_dir() {
        return err("找不到上一版備份");
    }
    let app_dir = state.get("install_dir").and_then(Value::as_str).unwrap_or("");
    let exe = state.get("executable").and_then(Value::as_str).unwrap_or("");
    if app_dir.is_empty() || exe.is_empty() {
        return err("更新備份資訊不完整");
    }
    if let Err(e) = launch_update_helper("rollback", "", app_dir, exe, &backup.to_string_lossy().to_string()) {
        return err(e);
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        app.exit(0);
    });
    json!({"ok": true, "rollback_started": true})
}

#[tauri::command(async)]
pub fn run_update_installer(app: tauri::AppHandle, path: String, target_version: String) -> Value {
    let target = match fs::canonicalize(&path) {
        Ok(path) => path,
        Err(e) => return err(format!("找不到更新安裝檔：{e}")),
    };
    let extension = target.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
    if extension == "zip" {
        if install_mode() != "portable" {
            return err("ZIP 更新只適用於免安裝版");
        }
        let backup = match create_update_backup(&target_version) {
            Ok(value) => value,
            Err(e) => return err(e),
        };
        let backup_path = backup.get("backup_dir").and_then(Value::as_str).unwrap_or("");
        let app_dir = backup.get("install_dir").and_then(Value::as_str).unwrap_or("");
        let exe = backup.get("executable").and_then(Value::as_str).unwrap_or("");
        if let Err(e) = launch_update_helper("portable", &target.to_string_lossy(), app_dir, exe, backup_path) {
            return err(e);
        }
    } else {
        if let Err(e) = create_update_backup(&target_version) {
            return err(e);
        }
        if let Err(e) = open_update_installer(&path) {
            return err(e);
        }
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        app.exit(0);
    });
    ok()
}

#[tauri::command(async)]
pub fn vpn_list(state: State<'_, Shared>) -> Value {
    let (disable_system_proxy, restore_system_proxy, network_mode) = {
        let s = state.lock().unwrap();
        (s.store.data.vpn_disable_system_proxy, s.store.data.vpn_restore_system_proxy, s.store.data.network_mode.clone())
    };
    if std::env::consts::OS != "windows" {
        return json!({
            "ok": true,
            "supported": false,
            "connections": [],
            "advanced": {"allow_metered": true, "allow_roaming": true},
            "settings": {
                "disable_system_proxy": disable_system_proxy,
                "restore_system_proxy": restore_system_proxy,
                "network_mode": network_mode
            }
        });
    }
    match vpn_snapshot() {
        Ok((connections, advanced)) => json!({
            "ok": true,
            "supported": true,
            "connections": connections,
            "advanced": advanced,
            "settings": {
                "disable_system_proxy": disable_system_proxy,
                "restore_system_proxy": restore_system_proxy,
                "network_mode": network_mode
            }
        }),
        Err(e) => json!({
            "ok": false,
            "supported": true,
            "connections": [],
            "advanced": {"allow_metered": true, "allow_roaming": true},
            "settings": {
                "disable_system_proxy": disable_system_proxy,
                "restore_system_proxy": restore_system_proxy,
                "network_mode": network_mode
            },
            "error": e
        }),
    }
}

#[tauri::command(async)]
pub fn vpn_connect(state: State<'_, Shared>, name: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let op_lock = vpn_op_lock();
    let _vpn_op = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let profile = match vpn_profile(&name) {
        Ok(Some(profile)) => profile,
        Ok(None) => return err("找不到該 VPN 連線"),
        Err(e) => return err(e),
    };
    let Some(profile_name) = profile.get("name").and_then(Value::as_str) else {
        return err("VPN 連線名稱無效");
    };
    let credential = match vpn_credential_read(profile_name) {
        Ok(Some(value)) => value,
        Ok(None) => {
            return json!({
                "ok": false,
                "needs_credentials": true,
                "username": profile.get("saved_username").and_then(Value::as_str).unwrap_or("")
            });
        }
        Err(e) => return err(e),
    };
    let proxy_disabled = match prepare_vpn_proxy(&mut state.lock().unwrap()) {
        Ok(value) => value,
        Err(e) => return err(format!("關閉系統代理失敗：{e}")),
    };
    let baseline = probe_http(None, 6);
    let dial_result = vpn_ras_dial(profile_name, &credential.username, &credential.password);
    invalidate_vpn_cache();
    invalidate_egress_cache();
    match dial_result {
        Ok(()) => {
            std::thread::sleep(Duration::from_millis(1200));
            let validation = probe_http(None, 8);
            if vpn_validation_should_rollback(&validation, &baseline, proxy_disabled) {
                let disconnected = vpn_ras_disconnect(profile_name);
                let proxy_restored = restore_vpn_proxy(&mut state.lock().unwrap());
                let restore_expected = state.lock().unwrap().store.data.vpn_restore_system_proxy;
                let proxy_ok = !proxy_disabled || !restore_expected || proxy_restored;
                let rolled_back = disconnected && proxy_ok;
                let error = if disconnected && proxy_ok {
                    "VPN 已建立，但實際連線驗證失敗，已自動斷線並恢復原本代理狀態。"
                } else if disconnected {
                    "VPN 實際連線驗證失敗，已自動斷線，但系統代理恢復失敗，請手動檢查。"
                } else {
                    "VPN 實際連線驗證失敗，且自動斷線失敗，請手動斷開 VPN。"
                };
                return json!({
                    "ok": false,
                    "connected": !disconnected,
                    "error": error,
                    "rolled_back": rolled_back,
                    "disconnected": disconnected,
                    "proxy_restored": proxy_restored,
                    "validation": validation,
                    "baseline": baseline
                });
            }
            let warning = if validation.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                ""
            } else {
                "VPN 已建立，但目前無法完成網路驗證；連線前的網路也不可用，因此未自動斷線。"
            };
            {
                let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
                remember_vpn_session(&mut s, profile_name, &credential.username, &credential.password);
            }
            json!({
                "ok": true,
                "connected": true,
                "validated": validation.get("ok").and_then(Value::as_bool).unwrap_or(false),
                "warning": warning,
                "proxy_disabled": proxy_disabled,
                "validation": validation
            })
        }
        Err((code, _)) if code == 645 || code == 691 => {
            restore_vpn_proxy(&mut state.lock().unwrap());
            vpn_credential_delete(profile_name);
            json!({
                "ok": false,
                "needs_credentials": true,
                "stale_credentials": true,
                "username": credential.username
            })
        }
        Err((code, message)) => {
            restore_vpn_proxy(&mut state.lock().unwrap());
            json!({"ok": false, "error": message, "code": code})
        }
    }
}

#[tauri::command(async)]
pub fn vpn_connect_with_credentials(
    state: State<'_, Shared>,
    name: String,
    username: String,
    password: String,
    remember: bool,
) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let op_lock = vpn_op_lock();
    let _vpn_op = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let profile = match vpn_profile(&name) {
        Ok(Some(profile)) => profile,
        Ok(None) => return err("找不到該 VPN 連線"),
        Err(e) => return err(e),
    };
    let Some(profile_name) = profile.get("name").and_then(Value::as_str) else {
        return err("VPN 連線名稱無效");
    };
    let username = username.trim().to_string();
    if username.is_empty() || password.is_empty() {
        return err("請輸入 VPN 使用者名稱與密碼");
    }
    let proxy_disabled = match prepare_vpn_proxy(&mut state.lock().unwrap()) {
        Ok(value) => value,
        Err(e) => return err(format!("關閉系統代理失敗：{e}")),
    };
    let baseline = probe_http(None, 6);
    let dial_result = vpn_ras_dial(profile_name, &username, &password);
    invalidate_vpn_cache();
    invalidate_egress_cache();
    match dial_result {
        Ok(()) => {
            let mut warning = String::new();
            let mut credentials_saved = false;
            if remember {
                match vpn_credential_write(profile_name, &username, &password) {
                    Ok(()) => credentials_saved = true,
                    Err(e) => warning = format!("已連線，但{e}"),
                }
            } else {
                vpn_credential_delete(profile_name);
            }
            std::thread::sleep(Duration::from_millis(1200));
            let validation = probe_http(None, 8);
            if vpn_validation_should_rollback(&validation, &baseline, proxy_disabled) {
                let disconnected = vpn_ras_disconnect(profile_name);
                let proxy_restored = restore_vpn_proxy(&mut state.lock().unwrap());
                let restore_expected = state.lock().unwrap().store.data.vpn_restore_system_proxy;
                let proxy_ok = !proxy_disabled || !restore_expected || proxy_restored;
                let rolled_back = disconnected && proxy_ok;
                let error = if disconnected && proxy_ok {
                    "VPN 已建立，但實際連線驗證失敗，已自動斷線並恢復原本代理狀態。"
                } else if disconnected {
                    "VPN 實際連線驗證失敗，已自動斷線，但系統代理恢復失敗，請手動檢查。"
                } else {
                    "VPN 實際連線驗證失敗，且自動斷線失敗，請手動斷開 VPN。"
                };
                return json!({
                    "ok": false,
                    "connected": !disconnected,
                    "error": error,
                    "rolled_back": rolled_back,
                    "disconnected": disconnected,
                    "proxy_restored": proxy_restored,
                    "validation": validation,
                    "baseline": baseline
                });
            }
            if !validation.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                let validation_warning = "VPN 已建立，但目前無法完成網路驗證；連線前的網路也不可用，因此未自動斷線。";
                warning = format!("{warning} {validation_warning}").trim().to_string();
            }
            {
                let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
                remember_vpn_session(&mut s, profile_name, &username, &password);
            }
            json!({
                "ok": true,
                "connected": true,
                "credentials_saved": credentials_saved,
                "validated": validation.get("ok").and_then(Value::as_bool).unwrap_or(false),
                "warning": warning,
                "proxy_disabled": proxy_disabled,
                "validation": validation
            })
        }
        Err((code, _)) if code == 645 || code == 691 => {
            restore_vpn_proxy(&mut state.lock().unwrap());
            vpn_credential_delete(profile_name);
            json!({
                "ok": false,
                "needs_credentials": true,
                "stale_credentials": true,
                "username": username
            })
        }
        Err((code, message)) => {
            restore_vpn_proxy(&mut state.lock().unwrap());
            json!({"ok": false, "error": message, "code": code})
        }
    }
}

#[tauri::command(async)]
pub fn vpn_disconnect(state: State<'_, Shared>, name: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        clear_vpn_session_for(&mut s, &name);
    }
    let op_lock = vpn_op_lock();
    let _vpn_op = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let profile = match vpn_profile(&name) {
        Ok(Some(profile)) => profile,
        Ok(None) => return err("找不到該 VPN 連線"),
        Err(e) => return err(e),
    };
    let Some(profile_name) = profile.get("name").and_then(Value::as_str) else {
        return err("VPN 連線名稱無效");
    };
    let mut command = hidden_command("rasdial.exe");
    command.args([profile_name, "/disconnect"]);
    let result = run_command_with_timeout(&mut command, Duration::from_secs(10));
    invalidate_vpn_cache();
    invalidate_egress_cache();
    match result {
        Ok(output) if output.status.success() => {
            let restored = restore_vpn_proxy(&mut state.lock().unwrap_or_else(|e| e.into_inner()));
            json!({"ok": true, "disconnected": true, "proxy_restored": restored})
        }
        Ok(output) => err(format!("VPN 斷線失敗（代碼 {}）", output.status.code().unwrap_or(-1))),
        Err(e) => err(format!("VPN 斷線失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_set_auto_proxy(state: State<'_, Shared>, enabled: bool) -> Value {
    let mut s = state.lock().unwrap();
    s.store.data.vpn_disable_system_proxy = enabled;
    match s.store.save() {
        Ok(_) => json!({"ok": true, "disable_system_proxy": enabled}),
        Err(e) => err(format!("保存 VPN 設定失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_add(name: String, server: String, tunnel_type: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let name = name.trim().to_string();
    let server = server.trim().to_string();
    let Some(tunnel) = vpn_tunnel(&tunnel_type) else {
        return err("請輸入 VPN 名稱、伺服器與類型");
    };
    if name.is_empty() || server.is_empty() {
        return err("請輸入 VPN 名稱、伺服器與類型");
    }
    if matches!(vpn_profile(&name), Ok(Some(_))) {
        return err("已存在同名 VPN 連線");
    }
    let auth = if tunnel == "Pptp" || tunnel == "L2tp" { "MsChapv2" } else { "Eap" };
    let script = format!(
        "Add-VpnConnection -Name {} -ServerAddress {} -TunnelType {} -EncryptionLevel Required -AuthenticationMethod {} -RememberCredential -Force",
        ps_quote(&name), ps_quote(&server), ps_quote(tunnel), ps_quote(auth)
    );
    let result = vpn_profile_command(&script);
    invalidate_vpn_cache();
    match result {
        Ok(()) => json!({"ok": true, "name": name}),
        Err(e) => err(format!("新增 VPN 失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_edit(name: String, server: String, tunnel_type: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let name = name.trim().to_string();
    let server = server.trim().to_string();
    let Some(tunnel) = vpn_tunnel(&tunnel_type) else {
        return err("請輸入 VPN 名稱、伺服器與類型");
    };
    if name.is_empty() || server.is_empty() {
        return err("請輸入 VPN 名稱、伺服器與類型");
    }
    let script = format!(
        "Set-VpnConnection -Name {} -ServerAddress {} -TunnelType {} -RememberCredential $true",
        ps_quote(&name), ps_quote(&server), ps_quote(tunnel)
    );
    let result = vpn_profile_command(&script);
    invalidate_vpn_cache();
    match result {
        Ok(()) => ok(),
        Err(e) => err(format!("修改 VPN 失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_delete(state: State<'_, Shared>, name: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let name = name.trim().to_string();
    if name.is_empty() {
        return err("找不到該 VPN 連線");
    }
    {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        clear_vpn_session_for(&mut s, &name);
    }
    let script = format!("Remove-VpnConnection -Name {} -Force", ps_quote(&name));
    let result = vpn_profile_command(&script);
    invalidate_vpn_cache();
    match result {
        Ok(()) => {
            vpn_credential_delete(&name);
            ok()
        }
        Err(e) => err(format!("刪除 VPN 失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_set_restore_proxy(state: State<'_, Shared>, enabled: bool) -> Value {
    let mut s = state.lock().unwrap();
    s.store.data.vpn_restore_system_proxy = enabled;
    match s.store.save() {
        Ok(_) => json!({"ok": true, "restore_system_proxy": enabled}),
        Err(e) => err(format!("保存 VPN 設定失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn set_network_mode(state: State<'_, Shared>, mode: String) -> Value {
    if !["proxy", "vpn", "coexist"].contains(&mode.as_str()) {
        return err("無效的網路接管模式");
    }
    if mode == "proxy" {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        clear_vpn_session(&mut s);
    }
    let op_lock = vpn_op_lock();
    let _vpn_op = op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let connected = if mode == "proxy" && std::env::consts::OS == "windows" {
        match vpn_snapshot() {
            Ok((connections, _)) => connections
                .into_iter()
                .filter(|item| item.get("connected").and_then(Value::as_bool).unwrap_or(false))
                .collect::<Vec<_>>(),
            Err(e) => return err(format!("無法讀取 VPN 連線：{e}")),
        }
    } else {
        Vec::new()
    };
    let port = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        s.store.data.controller_port
    };
    if mode == "proxy" {
        // Disconnecting VPN profiles spawns rasdial.exe for each connection; do
        // it without holding the shared state mutex so the UI keeps loading.
        let mut failures = Vec::new();
        for item in connected {
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            let mut command = hidden_command("rasdial.exe");
            command.args([name, "/disconnect"]);
            match run_command_with_timeout(&mut command, Duration::from_secs(10)) {
                Ok(output) if output.status.success() => {}
                Ok(output) => failures.push(format!("{name}：代碼 {}", output.status.code().unwrap_or(-1))),
                Err(e) => failures.push(format!("{name}：{e}")),
            }
        }
        if !failures.is_empty() {
            return err(format!("無法切換到只用代理：{}", failures.join("；")));
        }
        let proxy_off = {
            let s = state.lock().unwrap_or_else(|e| e.into_inner());
            !proxy::is_on(&s.store)
        };
        if proxy_off {
            let up = core::is_up(port);
            let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = proxy::set_system_proxy(&mut s.store, true, up) {
                return err(e);
            }
        }
    } else if mode == "vpn" {
        let proxy_on = {
            let s = state.lock().unwrap_or_else(|e| e.into_inner());
            proxy::is_on(&s.store)
        };
        if proxy_on {
            let up = core::is_up(port);
            let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = proxy::set_system_proxy(&mut s.store, false, up) {
                return err(e);
            }
        }
    }
    let port = {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        s.store.data.network_mode = mode.clone();
        if let Err(e) = s.store.save() {
            return err(format!("保存網路模式失敗：{e}"));
        }
        s.store.data.controller_port
    };
    // Rebuild the core config so "VPN only" also pins the core to direct egress.
    if core::is_up(port) {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        let _ = do_reload(&mut *s);
    }
    invalidate_egress_cache();
    json!({"ok": true, "network_mode": mode})
}

#[tauri::command(async)]
pub fn network_diagnostics(state: State<'_, Shared>) -> Value {
    let (proxy_on, network_mode, mixed_port) = {
        let s = state.lock().unwrap();
        (proxy::is_on(&s.store), s.store.data.network_mode.clone(), s.store.data.mixed_port)
    };
    let (config_doh, dot_templates) = configured_dns_protocols();
    // The independent probes below each wait on PowerShell, DNS or the network;
    // run them concurrently so a diagnostic pass is bounded by the slowest one.
    let (addresses, dns_servers, system_doh, ipv6_route, ipv6_connectivity) = std::thread::scope(|scope| {
        let addr_handle = scope.spawn(|| {
            "cp.cloudflare.com:443"
                .to_socket_addrs()
                .map(|v| v.collect::<Vec<_>>())
                .unwrap_or_default()
        });
        let dns_handle = scope.spawn(system_dns_servers);
        let doh_handle = scope.spawn(doh_template_count);
        let ipv6_route_handle = scope.spawn(Profiles::ipv6_route_available);
        let ipv6_conn_handle = scope.spawn(test_ipv6_connectivity);
        (
            addr_handle.join().unwrap_or_default(),
            dns_handle.join().unwrap_or_default(),
            doh_handle.join().unwrap_or(0),
            ipv6_route_handle.join().unwrap_or(true),
            ipv6_conn_handle.join().unwrap_or(false),
        )
    });
    let doh_templates = system_doh.saturating_add(config_doh);
    let ipv6_preferred = addresses.first().map(|a| a.is_ipv6()).unwrap_or(false);
    let dns_ok = !addresses.is_empty();
    let dns_leak_suspected = proxy_on && !dns_servers.is_empty() && !dns_servers.iter().any(|v| v.starts_with("127.") || v == "::1");
    let proxy_url = if proxy_on { Some(format!("http://127.0.0.1:{mixed_port}")) } else { None };
    let (dns_resolver_ip, proxy_egress_ip) = std::thread::scope(|scope| {
        let dns_handle = scope.spawn(|| {
            dns_servers
                .first()
                .map(|server| first_ip(&dns_query_txt("o-o.myaddr.l.google.com", server, Duration::from_secs(4))))
                .unwrap_or_default()
        });
        let egress_handle = scope.spawn(|| {
            proxy_url
                .as_deref()
                .map(|proxy| first_ip(&fetch_egress_ip(Some(proxy))))
                .unwrap_or_default()
        });
        (dns_handle.join().unwrap_or_default(), egress_handle.join().unwrap_or_default())
    });
    let dns_leak_confirmed = proxy_on && !dns_resolver_ip.is_empty() && !proxy_egress_ip.is_empty() && dns_resolver_ip != proxy_egress_ip;
    let dns_encryption_conflict = (system_doh > 0 || config_doh > 0) && dot_templates > 0;
    let mut issues = grouped_network_issues(&core::log_lines(300));
    if ipv6_route && !ipv6_connectivity {
        merge_network_issue(&mut issues, "ipv6", 1, "IPv6 已有路由，但實際連線失敗");
    }
    if !dns_ok {
        merge_network_issue(&mut issues, "dns", 1, "DNS 查詢失敗");
    }
    if dns_leak_confirmed {
        merge_network_issue(&mut issues, "dns-leak", 1, "DNS 解析出口與代理出口不同，可能存在 DNS 洩漏");
    } else if dns_leak_suspected {
        merge_network_issue(&mut issues, "dns-leak", 1, "系統代理開啟，但系統 DNS 不是本機位址");
    }
    if ipv6_preferred && !ipv6_connectivity {
        merge_network_issue(&mut issues, "ipv6-preference", 1, "DNS 優先回傳 IPv6，但 IPv6 無法連線");
    }
    if dns_encryption_conflict {
        merge_network_issue(&mut issues, "dns-encrypted", 1, "同時偵測到 DoH 與 DoT 設定，可能造成解析衝突");
    }
    json!({
        "ok": true,
        "ipv6_route": ipv6_route,
        "ipv6_connectivity": ipv6_connectivity,
        "ipv6_preferred": ipv6_preferred,
        "dns_ok": dns_ok,
        "dns_servers": dns_servers,
        "system_doh_templates": system_doh,
        "config_doh_templates": config_doh,
        "doh_templates": doh_templates,
        "dot_templates": dot_templates,
        "dns_encryption_conflict": dns_encryption_conflict,
        "dns_leak_suspected": dns_leak_suspected,
        "dns_resolver_ip": dns_resolver_ip,
        "proxy_egress_ip": proxy_egress_ip,
        "dns_leak_confirmed": dns_leak_confirmed,
        "proxy_on": proxy_on,
        "network_mode": network_mode,
        "issues": issues,
    })
}

#[tauri::command(async)]
pub fn network_repair(state: State<'_, Shared>, action: String) -> Value {
    let action = action.trim().to_ascii_lowercase();
    if action == "flush" {
        let mut command = hidden_command("ipconfig.exe");
        command.arg("/flushdns");
        let _ = run_command_with_timeout(&mut command, Duration::from_secs(8));
        return json!({"ok": true, "action": action});
    }
    if !matches!(action.as_str(), "ipv6" | "dns" | "dns-system") {
        return err("無效的網路修復動作");
    }
    let mut s = state.lock().unwrap();
    let previous_ipv6 = s.store.data.force_disable_ipv6;
    let previous_dns = s.store.data.dns_mode.clone();
    match action.as_str() {
        "ipv6" => s.store.data.force_disable_ipv6 = true,
        "dns" => s.store.data.dns_mode = "backup".into(),
        "dns-system" => s.store.data.dns_mode = "auto".into(),
        _ => return err("無效的網路修復動作"),
    }
    if let Err(e) = s.store.save() {
        s.store.data.force_disable_ipv6 = previous_ipv6;
        s.store.data.dns_mode = previous_dns;
        return err(format!("保存網路修復設定失敗：{e}"));
    }
    if let Err(e) = do_reload(&mut *s) {
        s.store.data.force_disable_ipv6 = previous_ipv6;
        s.store.data.dns_mode = previous_dns;
        let _ = s.store.save();
        return err(e);
    }
    json!({"ok": true, "action": action})
}

/// Flush the OS DNS cache. Returns false when no supported command succeeded.
fn flush_dns_cache() -> bool {
    #[cfg(windows)]
    {
        let mut command = hidden_command("ipconfig.exe");
        command.arg("/flushdns");
        matches!(run_command_with_timeout(&mut command, Duration::from_secs(8)), Ok(o) if o.status.success())
    }
    #[cfg(target_os = "macos")]
    {
        let mut flush_cmd = hidden_command("dscacheutil");
        flush_cmd.arg("-flushcache");
        let a = matches!(run_command_with_timeout(&mut flush_cmd, Duration::from_secs(8)), Ok(o) if o.status.success());
        let mut hup_cmd = hidden_command("killall");
        hup_cmd.args(["-HUP", "mDNSResponder"]);
        let b = matches!(run_command_with_timeout(&mut hup_cmd, Duration::from_secs(8)), Ok(o) if o.status.success());
        a || b
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = hidden_command("resolvectl");
        command.arg("flush-caches");
        matches!(run_command_with_timeout(&mut command, Duration::from_secs(8)), Ok(o) if o.status.success())
    }
    #[cfg(not(any(windows, unix)))]
    {
        false
    }
}

/// Disconnect every currently connected VPN profile (Windows only).
fn disconnect_all_vpns() -> (Vec<String>, Vec<String>) {
    #[cfg(windows)]
    {
        let connections = match vpn_snapshot() {
            Ok((items, _)) => items,
            Err(e) => return (Vec::new(), vec![format!("讀取 VPN 連線失敗：{e}")]),
        };
        let mut done = Vec::new();
        let mut failures = Vec::new();
        for item in connections {
            if !item.get("connected").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            let mut command = hidden_command("rasdial.exe");
            command.args([name, "/disconnect"]);
            match run_command_with_timeout(&mut command, Duration::from_secs(10)) {
                Ok(output) if output.status.success() => done.push(name.to_string()),
                Ok(output) => failures.push(format!(
                    "{name}：代碼 {}",
                    output.status.code().unwrap_or(-1)
                )),
                Err(e) => failures.push(format!("{name}：{e}")),
            }
        }
        invalidate_vpn_cache();
        invalidate_egress_cache();
        (done, failures)
    }
    #[cfg(not(windows))]
    {
        (Vec::new(), Vec::new())
    }
}

/// Settings a network reset must restore to their system-friendly defaults.
fn reset_settings_defaults(data: &mut crate::state::Settings) {
    data.dns_mode = "auto".into();
    data.force_disable_ipv6 = false;
    data.vpn_proxy_pending = false;
    data.network_mode = "coexist".into();
}

/// One-click network reset: give the machine back a clean, working network.
///
/// Only touches what KumoRoute itself changed: it restores the proxy snapshot it
/// captured, disconnects the VPN profiles that are currently up, returns DNS and
/// IPv6 handling to the system defaults, flushes the resolver cache and reloads
/// the core with the cleaned-up config. An external proxy that is not ours is
/// left alone.
#[tauri::command(async)]
pub fn reset_network(state: State<'_, Shared>) -> Value {
    {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        clear_vpn_session(&mut s);
    }
    let (vpn_done, mut warnings) = disconnect_all_vpns();

    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    let port = s.store.data.controller_port;
    let core_up = core::is_up(port);

    // 1) System proxy: restore what we captured, or clear a stale snapshot.
    let mut proxy_note = "未變更";
    let mut proxy_restored = false;
    let mut proxy_ok = true;
    if proxy::is_on(&s.store) {
        match proxy::set_system_proxy(&mut s.store, false, core_up) {
            Ok(_) => {
                proxy_note = "已還原為接管前的設定";
                proxy_restored = true;
            }
            Err(e) => {
                proxy_ok = false;
                warnings.push(format!("系統代理：{e}"));
                proxy_note = "還原失敗";
            }
        }
    } else if s.store.data.original_proxy.is_some() {
        let recovery = proxy::recover_stale_proxy(&mut s.store);
        if recovery.restored {
            proxy_note = "已還原為接管前的設定";
            proxy_restored = true;
        } else if recovery.cleared_stale {
            proxy_note = "已清除過期快照（目前代理非 KumoRoute 設定）";
        } else if let Some(e) = recovery.error {
            proxy_ok = false;
            warnings.push(e);
            proxy_note = "清理失敗";
        }
    }

    // 2) DNS / IPv6 / mode back to system defaults, then reload the core.
    reset_settings_defaults(&mut s.store.data);
    let saved = s.store.save();
    if let Err(e) = &saved {
        warnings.push(format!("保存設定失敗：{e}"));
    }
    let mut reloaded = false;
    if core_up {
        match do_reload(&mut *s) {
            Ok(()) => reloaded = true,
            Err(e) => warnings.push(format!("核心重載失敗：{e}")),
        }
    }
    drop(s);

    let flushed = flush_dns_cache();
    invalidate_vpn_cache();
    invalidate_egress_cache();

    json!({
        "ok": proxy_ok,
        "error": if proxy_ok { Value::Null } else { Value::String(warnings.join("；")) },
        "proxy": proxy_note,
        "proxy_restored": proxy_restored,
        "vpn_disconnected": vpn_done,
        "dns_flushed": flushed,
        "core_reloaded": reloaded,
        "dns_mode": "auto",
        "ipv6_forced_off": false,
        "warnings": warnings,
    })
}

#[tauri::command(async)]
pub fn vpn_forget_credentials(state: State<'_, Shared>, name: String) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    {
        let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
        clear_vpn_session_for(&mut s, &name);
    }
    vpn_credential_delete(name.trim());
    invalidate_vpn_cache();
    ok()
}

#[tauri::command(async)]
pub fn vpn_open_settings() -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    match open::that("ms-settings:network-vpn") {
        Ok(_) => ok(),
        Err(e) => err(format!("無法開啟 Windows VPN 設定：{e}")),
    }
}

#[tauri::command(async)]
pub fn vpn_set_advanced(setting: String, enabled: bool) -> Value {
    if std::env::consts::OS != "windows" {
        return err("Windows VPN 僅支援 Windows");
    }
    let value_name = match setting.trim().to_ascii_lowercase().as_str() {
        "metered" => "NoCostedNetwork",
        "roaming" => "NoRoamingNetwork",
        _ => return err("無效的 VPN 進階設定"),
    };
    let data = if enabled { "0" } else { "1" };
    let mut command = hidden_command("reg.exe");
    command.args([
        "add", VPN_REGISTRY_KEY,
        "/v", value_name, "/t", "REG_DWORD", "/d", data, "/f",
    ]);
    let direct = run_command_with_timeout(&mut command, Duration::from_secs(10));
    if matches!(&direct, Ok(output) if output.status.success()) {
        invalidate_vpn_cache();
        return json!({"ok": true, "pending": false});
    }
    let script = format!(
        "Start-Process -FilePath 'reg.exe' -Verb RunAs -WindowStyle Hidden -Wait \
         -ArgumentList @('add','{}','/v','{}','/t','REG_DWORD','/d','{}','/f')",
        VPN_REGISTRY_KEY, value_name, data
    );
    match hidden_command("powershell.exe")
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script.as_str()])
        .spawn()
    {
        Ok(_) => {
            invalidate_vpn_cache();
            json!({
                "ok": true,
                "pending": true,
                "message": "請在 Windows 的 UAC 提示中允許變更。"
            })
        }
        Err(e) => err(format!("更新 VPN 進階設定失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn record_ui_error(message: String, stack: String) -> Value {
    crate::state::write_crash("ui", &format!("{message}\n{stack}"));
    ok()
}

fn read_tail(path: &std::path::Path, limit: usize) -> String {
    let data = fs::read(path).unwrap_or_default();
    let start = data.len().saturating_sub(limit);
    String::from_utf8_lossy(&data[start..]).to_string()
}

struct DiagnosticsSnapshot {
    port: u16,
    mode: String,
    mixed_port: u16,
    profile_count: usize,
    active_kind: String,
    sys_proxy: bool,
}

fn diagnostics_snapshot(s: &AppState) -> DiagnosticsSnapshot {
    DiagnosticsSnapshot {
        port: s.store.data.controller_port,
        mode: s.store.data.mode.clone(),
        mixed_port: s.store.data.mixed_port,
        profile_count: s.profiles.entries.len(),
        active_kind: s.profiles.active_entry(&s.store).kind,
        sys_proxy: proxy::is_on(&s.store),
    }
}

fn diagnostics_text(snap: &DiagnosticsSnapshot) -> Result<(String, crate::state::RedactionSummary), String> {
    let port = snap.port;
    let running = core::is_up(port);
    let logs_dir = data_dir().join("logs");
    let mut text = format!(
        "KumoRoute Diagnostics\ngenerated_at: {}\napp_version: {}\nplatform: {} {}\ncore_running: {}\ncore_version: {}\nsystem_proxy: {}\nmode: {}\nmixed_port: {}\ncontroller_port: {}\nprofiles: {}\nactive_profile_kind: {}\n",
        crate::state::now(),
        APP_VERSION,
        std::env::consts::OS,
        std::env::consts::ARCH,
        running,
        if running { core::version(port).unwrap_or_default() } else { "-".into() },
        snap.sys_proxy,
        snap.mode,
        snap.mixed_port,
        port,
        snap.profile_count,
        snap.active_kind,
    );
    for (label, file) in [
        ("APP LOG", logs_dir.join("app.log")),
        ("CORE LOG", logs_dir.join("core.log")),
        ("CRASH LOG", logs_dir.join("crash.log")),
    ] {
        let body = read_tail(&file, 131072);
        text.push_str(&format!("\n===== {label} =====\n{body}\n"));
    }
    let report = crate::state::sanitize_diagnostics_report(&text);
    Ok((report.text, report.summary))
}

#[tauri::command(async)]
pub fn diagnostics_preview(state: State<'_, Shared>) -> Value {
    let snapshot = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        diagnostics_snapshot(&s)
    };
    match diagnostics_text(&snapshot) {
        Ok((text, summary)) => json!({
            "ok": true,
            "text": text,
            "summary": summary,
        }),
        Err(e) => err(e),
    }
}

#[tauri::command(async)]
pub fn export_diagnostics(state: State<'_, Shared>) -> Value {
    let snapshot = {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        diagnostics_snapshot(&s)
    };
    let (text, _) = match diagnostics_text(&snapshot) {
        Ok(value) => value,
        Err(e) => return err(e),
    };
    let folder = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|p| p.join("Downloads")))
        .unwrap_or_else(data_dir);
    if let Err(e) = fs::create_dir_all(&folder) {
        return err(format!("無法建立下載資料夾：{e}"));
    }
    let path = folder.join(format!(
        "KumoRoute-diagnostics-{}.txt",
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    ));
    match fs::write(&path, text) {
        Ok(_) => json!({"ok": true, "path": path.to_string_lossy()}),
        Err(e) => err(format!("匯出診斷資料失敗：{e}")),
    }
}

#[tauri::command(async)]
pub fn get_logs() -> Value {
    json!({"ok": true, "lines": core::log_lines(300)})
}

#[tauri::command(async)]
pub fn save_settings(state: State<'_, Shared>, mixed_port: u16, controller_port: u16) -> Value {
    let mut s = state.lock().unwrap();
    if !(1024..=65535).contains(&mixed_port) || !(1024..=65535).contains(&controller_port) {
        return err("連接埠必須在 1024–65535 之間");
    }
    if mixed_port == controller_port {
        return err("兩個連接埠不能相同");
    }
    let old_ctl = s.store.data.controller_port;
    let was_running = core::is_up(old_ctl);
    let changed_mixed = mixed_port != s.store.data.mixed_port;
    let changed_ctl = controller_port != old_ctl;
    s.store.data.mixed_port = mixed_port;
    s.store.data.controller_port = controller_port;
    let _ = s.store.save();
    if was_running && (changed_mixed || changed_ctl) {
        s.core.stop();
        if let Err(e) = do_start(&mut *s) {
            return err(e);
        }
    }
    if changed_mixed && proxy::is_on(&s.store) {
        let _ = proxy::apply(1, &format!("127.0.0.1:{mixed_port}"), proxy::PROXY_OVERRIDE);
    }
    ok()
}

#[tauri::command(async)]
pub fn open_data_dir() -> Value {
    match open::that(data_dir()) {
        Ok(_) => ok(),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn open_url(url: String) -> Value {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return err("無效的網址");
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return err("只允許不含帳密的 HTTP(S) 網址");
    }
    match open::that(parsed.as_str()) {
        Ok(()) => ok(),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn quit_app(app: tauri::AppHandle, state: State<'_, Shared>) -> Value {
    cleanup(&state);
    app.exit(0);
    ok()
}


#[cfg(all(test, windows))]
mod vpn_credential_tests {
    use super::*;

    #[test]
    fn credential_manager_roundtrip() {
        let name = format!("__test_{}", uuid::Uuid::new_v4());
        vpn_credential_write(&name, "test-user", "test-password").unwrap();
        let credential = vpn_credential_read(&name).unwrap().expect("credential");
        assert_eq!(credential.username, "test-user");
        assert_eq!(credential.password, "test-password");
        vpn_credential_delete(&name);
        assert!(vpn_credential_read(&name).unwrap().is_none());
    }
}


#[cfg(test)]
mod network_diagnostics_tests {
    use super::*;

    #[test]
    fn grouped_network_issues_are_merged_by_type() {
        let lines = vec![
            "IPv6 unreachable network".to_string(),
            "DNS lookup failed".to_string(),
            "DNS timeout".to_string(),
            "request timeout".to_string(),
        ];
        let mut issues = grouped_network_issues(&lines);
        merge_network_issue(&mut issues, "ipv6", 1, "IPv6 已有路由，但實際連線失敗");
        let ipv6 = issues.iter().find(|item| item["type"] == "ipv6").unwrap();
        assert_eq!(ipv6["count"], 2);
        assert_eq!(ipv6["message"], "IPv6 已有路由，但實際連線失敗");
        let dns = issues.iter().find(|item| item["type"] == "dns").unwrap();
        assert_eq!(dns["count"], 2);
    }

    #[test]
    fn extracts_first_ip_from_dns_txt_values() {
        assert_eq!(first_ip("\"203.0.113.9\""), "203.0.113.9");
        assert_eq!(first_ip("2001:db8::1"), "2001:db8::1");
        assert_eq!(first_ip("not-an-ip"), "");
    }

    #[test]
    fn vpn_rollback_requires_a_failed_validation_and_a_working_baseline() {
        let failed = json!({"ok": false});
        let passed = json!({"ok": true});
        assert!(vpn_validation_should_rollback(&failed, &passed, false));
        assert!(vpn_validation_should_rollback(&failed, &failed, true));
        assert!(!vpn_validation_should_rollback(&failed, &failed, false));
        assert!(!vpn_validation_should_rollback(&passed, &passed, true));
    }

    #[test]
    fn vpn_watchdog_backoff_grows_and_is_capped() {
        assert_eq!(vpn_reconnect_delay(0), Duration::from_secs(3));
        assert_eq!(vpn_reconnect_delay(1), Duration::from_secs(3));
        assert_eq!(vpn_reconnect_delay(2), Duration::from_secs(8));
        assert_eq!(vpn_reconnect_delay(3), Duration::from_secs(15));
        assert_eq!(vpn_reconnect_delay(4), Duration::from_secs(30));
        assert_eq!(vpn_reconnect_delay(10), Duration::from_secs(60));
    }

    #[test]
    fn backup_restore_validates_and_applies_profiles() {
        let root = std::env::temp_dir().join(format!("kumoroute-backup-test-{}", uuid::Uuid::new_v4().simple()));
        let profiles_root = root.join("profiles");
        fs::create_dir_all(&profiles_root).unwrap();
        fs::write(profiles_root.join("direct.yaml"), "proxies: []\nrules:\n  - MATCH,DIRECT\n").unwrap();
        let mut state = AppState {
            store: Store {
                path: root.join("settings.json"),
                data: crate::state::Settings::default(),
            },
            profiles: Profiles {
                root: profiles_root.clone(),
                entries: vec![Entry {
                    id: "direct".into(),
                    name: "Direct".into(),
                    kind: "builtin".into(),
                    url: String::new(),
                    updated_at: String::new(),
                }],
            },
            core: Core::new(),
            proxy_recovery: None,
            update_download: UpdateDownloadState::default(),
            vpn_watchdog: VpnWatchdogState::default(),
        };
        let payload = json!({
            "schema": 1,
            "settings": {
                "mixed_port": 7897,
                "controller_port": 9097,
                "mode": "direct",
                "network_mode": "coexist",
                "dns_mode": "auto",
                "subscription_update_hours": 12
            },
            "active_profile": "restored",
            "profiles": [{
                "id": "restored",
                "name": "Restored",
                "kind": "local",
                "url": "",
                "updated_at": "2026-02-01T00:00:00Z",
                "content": "proxies: []\nrules:\n  - MATCH,DIRECT\n"
            }]
        });
        apply_backup_payload(&mut state, &payload).unwrap();
        assert_eq!(state.store.data.mixed_port, 7897);
        assert_eq!(state.store.data.controller_port, 9097);
        assert_eq!(state.store.data.mode, "direct");
        assert_eq!(state.store.data.subscription_update_hours, 12);
        assert_eq!(state.store.data.active_profile, "restored");
        assert!(profiles_root.join("restored.yaml").is_file());
        let have_payload = backup_payload(&state).unwrap();
        assert_eq!(have_payload["profiles"].as_array().unwrap().len(), 1);

        state.profiles.entries.push(Entry {
            id: "missing".into(),
            name: "Missing".into(),
            kind: "local".into(),
            url: String::new(),
            updated_at: String::new(),
        });
        assert!(backup_payload(&state).is_err());
        state.profiles.entries.pop();

        let before = state.store.data.mixed_port;
        let invalid = json!({"schema": 1, "settings": {"mixed_port": 80}, "profiles": []});
        assert!(apply_backup_payload(&mut state, &invalid).is_err());
        assert_eq!(state.store.data.mixed_port, before);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn encrypted_dns_protocols_are_counted() {
        let dns: serde_yaml::Value = serde_yaml::from_str(
            "nameserver: ['https://dns.example/query', 'tls://dot.example']\nfallback: ['quic://dns.example']",
        )
        .unwrap();
        let mut doh = 0;
        let mut dot = 0;
        collect_dns_protocols(&dns, &mut doh, &mut dot);
        assert_eq!(doh, 2);
        assert_eq!(dot, 1);
    }
}

#[cfg(test)]
mod update_tests {
    use super::*;

    fn release() -> Value {
        json!({
            "assets": [
                {"name": "KumoRoute-win-x64-setup.exe", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/KumoRoute-win-x64-setup.exe", "size": 23000000},
                {"name": "KumoRoute-win-x64.zip", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/KumoRoute-win-x64.zip", "size": 30000000},
                {"name": "KumoRoute-macos-universal.dmg", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/KumoRoute-macos-universal.dmg", "size": 54000000},
                {"name": "KumoRoute-linux-x86_64.AppImage", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/KumoRoute-linux-x86_64.AppImage", "size": 108000000},
                {"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/SHA256SUMS.txt", "size": 600}
            ]
        })
    }

    #[test]
    fn selects_asset_for_current_platform() {
        let asset = update_asset(&release(), false).expect("asset");
        let name = asset.get("filename").and_then(Value::as_str).unwrap_or("");
        match std::env::consts::OS {
            "windows" => assert_eq!(name, "KumoRoute-win-x64-setup.exe"),
            "macos" => assert_eq!(name, "KumoRoute-macos-universal.dmg"),
            "linux" => assert_eq!(name, "KumoRoute-linux-x86_64.AppImage"),
            _ => panic!("unexpected platform"),
        }
        assert!(asset.get("sha256_url").and_then(Value::as_str).unwrap_or("").ends_with("SHA256SUMS.txt"));
    }

    #[test]
    fn portable_build_prefers_zip() {
        if std::env::consts::OS != "windows" {
            return;
        }
        let asset = update_asset(&release(), true).expect("asset");
        assert_eq!(asset.get("filename").and_then(Value::as_str), Some("KumoRoute-win-x64.zip"));
    }

    #[test]
    fn windows_updater_uses_in_place_passive_restart_mode() {
        assert_eq!(WINDOWS_UPDATE_INSTALLER_ARGS, &["/P", "/UPDATE", "/R"]);
    }

    #[test]
    fn parses_checksum_and_rejects_unsafe_urls() {
        let digest = "a".repeat(64);
        let sums = format!("{digest}  KumoRoute-win-x64-setup.exe\n");
        assert_eq!(parse_sha256sums(&sums, "KumoRoute-win-x64-setup.exe"), Some(digest));
        assert!(safe_update_url("https://github.com/cypwlp/kumoroute/releases/download/v0.8.14/file.exe"));
        assert!(safe_update_url("http://129.204.149.106/downloads/KumoRoute-win-x64-setup.exe"));
        assert!(!safe_update_url("https://evil.example/file.exe"));
        assert!(!safe_update_url("http://github.com/file.exe"));
        assert!(!safe_update_url("http://evil.example/file.exe"));
    }

    #[test]
    fn reset_defaults_clear_dns_ipv6_and_vpn_state() {
        let mut data = crate::state::Settings::default();
        data.dns_mode = "backup".into();
        data.force_disable_ipv6 = true;
        data.vpn_proxy_pending = true;
        data.network_mode = "vpn".into();
        reset_settings_defaults(&mut data);
        assert_eq!(data.dns_mode, "auto");
        assert!(!data.force_disable_ipv6);
        assert!(!data.vpn_proxy_pending);
        assert_eq!(data.network_mode, "coexist");
    }

    use std::net::{Shutdown, TcpListener, TcpStream};

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{:x}", hasher.finalize())
    }

    fn temp_update_dir(tag: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "kumoroute-update-test-{tag}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn read_request_head(stream: &mut TcpStream) -> String {
        let mut data = Vec::new();
        let mut buffer = [0u8; 2048];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    data.extend_from_slice(&buffer[..read]);
                    if data.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&data).to_string()
    }

    fn raw_response(status: &str, headers: &[(&str, String)], body: &[u8]) -> Vec<u8> {
        let mut text = format!("HTTP/1.1 {status}\r\nConnection: close\r\n");
        for (name, value) in headers {
            text.push_str(&format!("{name}: {value}\r\n"));
        }
        text.push_str("\r\n");
        let mut out = text.into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn spawn_test_server<F>(expected_requests: usize, mut handler: F) -> (String, std::thread::JoinHandle<Vec<String>>)
    where
        F: FnMut(&str, usize) -> Vec<u8> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        listener.set_nonblocking(true).expect("nonblocking listener");
        let addr = listener.local_addr().expect("local addr");
        let handle = std::thread::spawn(move || {
            let mut heads = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(15);
            while heads.len() < expected_requests && Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                        let head = read_request_head(&mut stream);
                        heads.push(head.clone());
                        let response = handler(&head, heads.len() - 1);
                        let _ = stream.write_all(&response);
                        let _ = stream.flush();
                        let _ = stream.shutdown(Shutdown::Write);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            heads
        });
        (format!("http://{addr}"), handle)
    }

    fn partial_meta(digest: &str, url: &str, etag: &str) -> String {
        serde_json::to_string(&UpdatePartialMeta {
            sha256: digest.to_string(),
            url: url.to_string(),
            etag: etag.to_string(),
            last_modified: String::new(),
        })
        .expect("meta json")
    }

    #[test]
    fn parses_content_range_headers() {
        assert_eq!(parse_content_range("bytes 5-99/100"), Some((5, Some(100))));
        assert_eq!(parse_content_range("bytes 0-9/*"), Some((0, None)));
        assert_eq!(parse_content_range("items 0-9/10"), None);
        assert_eq!(parse_content_range("bytes bad"), None);
        assert_eq!(parse_unsatisfied_range_total("bytes */100"), Some(100));
        assert_eq!(parse_unsatisfied_range_total("bytes 0-1/100"), None);
    }

    #[test]
    fn resumes_partial_download_with_range_request() {
        let content: Vec<u8> = (0..64u8).map(|i| i.wrapping_mul(3)).collect();
        let digest = sha256_hex(&content);
        let dir = temp_update_dir("resume");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let expected_content = content.clone();
        let (base, server) = spawn_test_server(1, move |head, _| {
            let lower = head.to_ascii_lowercase();
            assert!(lower.contains("range: bytes=10-"), "missing range header: {head}");
            assert!(lower.contains("if-range: \"v1\""), "missing if-range header: {head}");
            let body = &expected_content[10..];
            raw_response(
                "206 Partial Content",
                &[
                    (
                        "Content-Range",
                        format!("bytes 10-{}/{}", expected_content.len() - 1, expected_content.len()),
                    ),
                    ("Content-Length", body.len().to_string()),
                    ("ETag", "\"v1\"".to_string()),
                ],
                body,
            )
        });
        fs::create_dir_all(&folder).unwrap();
        let url = format!("{base}/{name}");
        fs::write(folder.join(format!("{name}.part")), &content[..10]).unwrap();
        fs::write(folder.join(format!("{name}.part.json")), partial_meta(&digest, &url, "\"v1\"")).unwrap();
        let state = UpdateDownloadState::default();
        let destination = download_update_into(&url, name, &digest, &folder, Some(&state)).expect("resumed download");
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 1);
        assert_eq!(fs::read(&destination).unwrap(), content);
        assert!(!folder.join(format!("{name}.part")).exists());
        assert!(!folder.join(format!("{name}.part.json")).exists());
        let snapshot = state.snapshot();
        assert_eq!(snapshot.get("phase").and_then(Value::as_str), Some("complete"));
        assert_eq!(snapshot.get("percent").and_then(Value::as_u64), Some(100));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn keeps_partial_after_interrupted_stream_and_resumes() {
        let content: Vec<u8> = (0..96u8).map(|i| i.wrapping_mul(7).wrapping_add(1)).collect();
        let digest = sha256_hex(&content);
        let dir = temp_update_dir("interrupt");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let expected_content = content.clone();
        let (base, server) = spawn_test_server(2, move |head, index| {
            let lower = head.to_ascii_lowercase();
            if index == 0 {
                assert!(!lower.contains("range:"), "first attempt must not send range: {head}");
                raw_response(
                    "200 OK",
                    &[
                        ("Content-Length", expected_content.len().to_string()),
                        ("ETag", "\"v2\"".to_string()),
                    ],
                    &expected_content[..20],
                )
            } else {
                assert!(lower.contains("range: bytes=20-"), "missing resume range: {head}");
                assert!(lower.contains("if-range: \"v2\""), "missing if-range: {head}");
                let body = &expected_content[20..];
                raw_response(
                    "206 Partial Content",
                    &[
                        (
                            "Content-Range",
                            format!("bytes 20-{}/{}", expected_content.len() - 1, expected_content.len()),
                        ),
                        ("Content-Length", body.len().to_string()),
                        ("ETag", "\"v2\"".to_string()),
                    ],
                    body,
                )
            }
        });
        let url = format!("{base}/{name}");
        let state = UpdateDownloadState::default();
        let first = download_update_into(&url, name, &digest, &folder, Some(&state));
        assert!(first.is_err());
        assert_eq!(fs::metadata(folder.join(format!("{name}.part"))).unwrap().len(), 20);
        assert!(folder.join(format!("{name}.part.json")).is_file());
        let snapshot = state.snapshot();
        assert_eq!(snapshot.get("received").and_then(Value::as_u64), Some(20));
        assert_eq!(snapshot.get("total").and_then(Value::as_u64), Some(96));

        let destination = download_update_into(&url, name, &digest, &folder, Some(&state)).expect("resumed download");
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 2);
        assert_eq!(fs::read(&destination).unwrap(), content);
        assert!(!folder.join(format!("{name}.part")).exists());
        assert!(!folder.join(format!("{name}.part.json")).exists());
        let snapshot = state.snapshot();
        assert_eq!(snapshot.get("phase").and_then(Value::as_str), Some("complete"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn discards_partial_for_other_version_and_restarts_without_range() {
        let content: Vec<u8> = (0..72u8).map(|i| i.wrapping_mul(11)).collect();
        let digest = sha256_hex(&content);
        let dir = temp_update_dir("other-version");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let expected_content = content.clone();
        let (base, server) = spawn_test_server(1, move |head, _| {
            let lower = head.to_ascii_lowercase();
            assert!(!lower.contains("range:"), "stale partial must not be resumed: {head}");
            raw_response(
                "200 OK",
                &[
                    ("Content-Length", expected_content.len().to_string()),
                    ("ETag", "\"new\"".to_string()),
                ],
                &expected_content,
            )
        });
        fs::create_dir_all(&folder).unwrap();
        let url = format!("{base}/{name}");
        fs::write(folder.join(format!("{name}.part")), b"stale-partial-bytes").unwrap();
        fs::write(
            folder.join(format!("{name}.part.json")),
            partial_meta(&"0".repeat(64), &url, "\"old\""),
        )
        .unwrap();
        let destination = download_update_into(&url, name, &digest, &folder, None).expect("fresh download");
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 1);
        assert_eq!(fs::read(&destination).unwrap(), content);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn restarts_from_zero_when_server_ignores_range() {
        let content: Vec<u8> = (0..80u8).map(|i| i.wrapping_mul(5)).collect();
        let digest = sha256_hex(&content);
        let dir = temp_update_dir("ignore-range");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let expected_content = content.clone();
        let (base, server) = spawn_test_server(1, move |head, _| {
            assert!(head.to_ascii_lowercase().contains("range: bytes=12-"), "expected range: {head}");
            raw_response(
                "200 OK",
                &[("Content-Length", expected_content.len().to_string())],
                &expected_content,
            )
        });
        fs::create_dir_all(&folder).unwrap();
        let url = format!("{base}/{name}");
        fs::write(folder.join(format!("{name}.part")), &content[..12]).unwrap();
        fs::write(folder.join(format!("{name}.part.json")), partial_meta(&digest, &url, "")).unwrap();
        let destination = download_update_into(&url, name, &digest, &folder, None).expect("full redownload");
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 1);
        assert_eq!(fs::read(&destination).unwrap(), content);
        assert!(!folder.join(format!("{name}.part")).exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn completes_existing_full_partial_on_http_416() {
        let content: Vec<u8> = (0..40u8).map(|i| i.wrapping_mul(9)).collect();
        let digest = sha256_hex(&content);
        let dir = temp_update_dir("416");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let (base, server) = spawn_test_server(1, move |head, _| {
            assert!(head.to_ascii_lowercase().contains("range: bytes=40-"), "expected range: {head}");
            raw_response(
                "416 Range Not Satisfiable",
                &[("Content-Range", "bytes */40".to_string()), ("Content-Length", "0".to_string())],
                &[],
            )
        });
        fs::create_dir_all(&folder).unwrap();
        let url = format!("{base}/{name}");
        fs::write(folder.join(format!("{name}.part")), &content).unwrap();
        fs::write(folder.join(format!("{name}.part.json")), partial_meta(&digest, &url, "")).unwrap();
        let destination = download_update_into(&url, name, &digest, &folder, None).expect("complete from partial");
        assert_eq!(server.join().unwrap().len(), 1);
        assert_eq!(fs::read(&destination).unwrap(), content);
        assert!(!folder.join(format!("{name}.part")).exists());
        assert!(!folder.join(format!("{name}.part.json")).exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn clears_partial_when_checksum_fails() {
        let content: Vec<u8> = (0..48u8).map(|i| i.wrapping_mul(13)).collect();
        let wrong_digest = sha256_hex(b"some-other-file");
        let dir = temp_update_dir("sha-mismatch");
        let folder = dir.join("downloads");
        let name = "KumoRoute-win-x64-setup.exe";
        let expected_content = content.clone();
        let (base, server) = spawn_test_server(2, move |_head, _| {
            raw_response(
                "200 OK",
                &[("Content-Length", expected_content.len().to_string())],
                &expected_content,
            )
        });
        let url = format!("{base}/{name}");
        let result = download_update_into(&url, name, &wrong_digest, &folder, None);
        assert!(result.is_err());
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 2);
        assert!(!folder.join(format!("{name}.part")).exists());
        assert!(!folder.join(format!("{name}.part.json")).exists());
        let _ = fs::remove_dir_all(dir);
    }
}
