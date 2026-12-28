#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod core;
mod proxy;
mod state;

use std::sync::Mutex;

use serde_json::Value;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};

fn run_core_self_test() -> Result<(), String> {
    use std::net::TcpListener;

    fn free_port() -> Result<u16, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.local_addr().map(|addr| addr.port()).map_err(|e| e.to_string())
    }

    let root = std::env::temp_dir().join(format!(
        "kumoroute-rust-self-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    std::env::set_var("KUMOROUTE_DATA_DIR", &root);
    let result = (|| {
        let mut store = state::Store::load();
        store.data.controller_port = free_port()?;
        store.data.mixed_port = free_port()?;
        if store.data.controller_port == store.data.mixed_port {
            store.data.mixed_port = free_port()?;
        }
        store.save()?;
        let profiles = state::Profiles::load(&mut store);
        let runtime = profiles.build_runtime(&store)?;
        let mut core = core::Core::new();
        core.start(store.data.controller_port, runtime)?;
        let version = core::version(store.data.controller_port)
            .ok_or_else(|| "Rust core self-test: /version returned no version".to_string())?;
        core::api("GET", store.data.controller_port, "/connections", None, 5)?;
        core.stop();
        println!(
            "RUST CORE SELF TEST OK version={} controller_port={} mixed_port={}",
            version, store.data.controller_port, store.data.mixed_port
        );
        Ok(())
    })();
    let cleanup = std::fs::remove_dir_all(&root);
    if let Err(cleanup_error) = cleanup {
        eprintln!("self-test cleanup warning: {cleanup_error}");
    }
    result
}


fn main() {
    std::panic::set_hook(Box::new(|info| {
        state::write_crash("panic", &info.to_string());
    }));
    if std::env::args().any(|arg| arg == "--version") {
        println!("KumoRoute {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if std::env::args().any(|arg| arg == "--core-self-test") {
        if let Err(e) = run_core_self_test() {
            eprintln!("RUST CORE SELF TEST FAILED: {e}");
            std::process::exit(1);
        }
        return;
    }
    let mut store = state::Store::load();
    let profiles = state::Profiles::load(&mut store);
    let app_state = commands::AppState {
        store,
        profiles,
        core: core::Core::new(),
        proxy_recovery: None,
        update_download: commands::UpdateDownloadState::default(),
        vpn_watchdog: commands::VpnWatchdogState::default(),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(Mutex::new(app_state))
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::start_core,
            commands::stop_core,
            commands::set_mode,
            commands::set_system_proxy,
            commands::get_proxy_groups,
            commands::select_proxy,
            commands::test_group_delay,
            commands::test_node_delay,
            commands::add_subscription,
            commands::import_profile,
            commands::set_subscription_auto_update,
            commands::subscription_auto_update,
            commands::export_backup,
            commands::import_backup,
            commands::update_profile,
            commands::delete_profile,
            commands::set_active_profile,
            commands::get_live,
            commands::get_logs,
            commands::save_stats_export,
            commands::check_update,
            commands::install_update,
            commands::run_update_installer,
            commands::start_update_download,
            commands::update_download_status,
            commands::cancel_update_download,
            commands::get_update_state,
            commands::rollback_update,
            commands::vpn_list,
            commands::vpn_connect,
            commands::vpn_connect_with_credentials,
            commands::vpn_add,
            commands::vpn_edit,
            commands::vpn_delete,
            commands::vpn_disconnect,
            commands::vpn_set_advanced,
            commands::vpn_forget_credentials,
            commands::vpn_set_auto_proxy,
            commands::vpn_set_restore_proxy,
            commands::set_network_mode,
            commands::network_diagnostics,
            commands::network_repair,
            commands::reset_network,
            commands::reconcile_network,
            commands::detect_egress,
            commands::vpn_open_settings,
            commands::record_ui_error,
            commands::diagnostics_preview,
            commands::export_diagnostics,
            commands::save_settings,
            commands::open_data_dir,
            commands::open_url,
            commands::quit_app,
        ])
        .setup(|app| {
            if let Ok(rd) = app.path().resource_dir() {
                state::set_resource_dir(rd);
            }
            setup_tray(app);
            // Everything that can block on disk, PowerShell, WinINET or the
            // mihomo core startup wait runs on a background thread. `.setup`
            // runs on the UI thread before the window is created, so doing that
            // work here kept the app from painting for many seconds.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let shared = handle.state::<commands::Shared>();
                {
                    let mut s = match shared.lock() {
                        Ok(v) => v,
                        Err(e) => e.into_inner(),
                    };
                    let recovery = proxy::recover_stale_proxy(&mut s.store);
                    if recovery.attempted {
                        state::app_log(&format!(
                            "stale proxy recovery attempted: restored={}, stale={}, error={:?}",
                            recovery.restored, recovery.cleared_stale, recovery.error
                        ));
                        s.proxy_recovery = Some(recovery);
                    }
                    // Make the OS match the saved takeover mode before any UI shows up.
                    let reconciled = commands::reconcile_now(&mut s);
                    if reconciled.get("changed").and_then(Value::as_bool).unwrap_or(false) {
                        state::app_log(&format!(
                            "startup reconcile: mode={} sys_proxy={} needs_relogin={}",
                            reconciled.get("mode").and_then(Value::as_str).unwrap_or(""),
                            reconciled.get("sys_proxy").and_then(Value::as_bool).unwrap_or(false),
                            reconciled.get("needs_relogin").and_then(Value::as_bool).unwrap_or(false),
                        ));
                    }
                    let port = s.store.data.controller_port;
                    if let Ok(rt) = s.profiles.build_runtime(&s.store) {
                        if let Err(e) = s.core.start(port, rt) {
                            state::app_log(&format!("initial core start failed: {e}"));
                        }
                    }
                }

                // Windows (and some browsers) can re-enable the system proxy from a
                // stale cache a few seconds after it was turned off. While the user
                // asked for "VPN only", keep asserting that state instead of letting
                // the machine silently drift back to proxying through mihomo.
                let mut interval = std::time::Duration::from_secs(15);
                let mut last_state: &'static str = "";
                loop {
                    std::thread::sleep(interval);
                    // Read under a short lock and release it before probing WinINET
                    // or the core, so the guard never stalls the UI commands.
                    let (network_mode, port) = {
                        let s = match shared.lock() {
                            Ok(v) => v,
                            Err(e) => e.into_inner(),
                        };
                        (s.store.data.network_mode.clone(), s.store.data.controller_port)
                    };
                    if network_mode != "vpn" || !proxy::any_proxy_on() {
                        interval = std::time::Duration::from_secs(15);
                        last_state = "";
                        continue;
                    }
                    let core_up = core::is_up(port);
                    let result = {
                        let mut s = match shared.lock() {
                            Ok(v) => v,
                            Err(e) => e.into_inner(),
                        };
                        proxy::set_system_proxy(&mut s.store, false, core_up)
                    };
                    let still_proxied = match &result {
                        Ok(off) => *off || proxy::any_proxy_on(),
                        Err(_) => false,
                    };
                    let state_text: &'static str = match &result {
                        Err(_) => "disable failed",
                        Ok(_) if still_proxied => "still proxied after disable",
                        Ok(_) => "re-disabled",
                    };
                    if state_text != last_state {
                        match &result {
                            Err(e) => state::app_log(&format!("proxy guard: disable failed: {e}")),
                            Ok(_) if still_proxied => state::app_log("proxy guard: still proxied after disable"),
                            Ok(_) => state::app_log("proxy guard: system proxy re-disabled (vpn mode)"),
                        }
                        last_state = state_text;
                    }
                    interval = match interval.as_secs() {
                        0..=15 => std::time::Duration::from_secs(30),
                        16..=30 => std::time::Duration::from_secs(60),
                        _ => std::time::Duration::from_secs(120),
                    };
                }
            });

            // Watch KumoRoute-dialed Windows VPNs for unexpected RAS drops (for
            // example reason 829 from a peer/NAT timeout) and re-dial automatically.
            // The tick only locks the shared state briefly and skips work when no
            // VPN session was started by KumoRoute.
            let vpn_handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(5));
                let shared = vpn_handle.state::<commands::Shared>();
                commands::vpn_watchdog_tick(&shared);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                let shared = app.state::<commands::Shared>();
                commands::cleanup(&shared);
            }
        });
}

fn setup_tray(app: &tauri::App) {
    let result = (|| -> tauri::Result<()> {
        let show = MenuItem::with_id(app, "show", "顯示主視窗", true, None::<&str>)?;
        let proxy_t = MenuItem::with_id(app, "proxy", "切換系統代理", true, None::<&str>)?;
        let core_t = MenuItem::with_id(app, "core", "啟動/停止核心", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出 KumoRoute", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &proxy_t, &core_t, &quit])?;
        let icon = app
            .default_window_icon()
            .cloned()
            .unwrap_or_else(|| tauri::image::Image::new_owned(vec![91, 140, 255, 255], 1, 1));
        TrayIconBuilder::with_id("main")
            .icon(icon)
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| {
                let shared = app.state::<commands::Shared>();
                match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "proxy" => {
                        let app = (*app).clone();
                        std::thread::spawn(move || {
                            let shared = app.state::<commands::Shared>();
                            let port = {
                                let s = match shared.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                s.store.data.controller_port
                            };
                            let on = {
                                let s = match shared.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                proxy::is_on(&s.store)
                            };
                            let up = core::is_up(port);
                            let mut s = match shared.lock() {
                                Ok(v) => v,
                                Err(e) => e.into_inner(),
                            };
                            let _ = proxy::set_system_proxy(&mut s.store, !on, up);
                        });
                    }
                    "core" => {
                        let app = (*app).clone();
                        std::thread::spawn(move || {
                            let shared = app.state::<commands::Shared>();
                            let port = {
                                let s = match shared.lock() {
                                    Ok(v) => v,
                                    Err(e) => e.into_inner(),
                                };
                                s.store.data.controller_port
                            };
                            let up = core::is_up(port);
                            let mut s = match shared.lock() {
                                Ok(v) => v,
                                Err(e) => e.into_inner(),
                            };
                            if up {
                                s.core.stop();
                            } else if let Ok(rt) = s.profiles.build_runtime(&s.store) {
                                let _ = s.core.start(port, rt);
                            }
                        });
                    }
                    "quit" => {
                        commands::cleanup(&shared);
                        app.exit(0);
                    }
                    _ => {}
                }
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    let app = tray.app_handle();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            })
            .build(app)?;
        Ok(())
    })();
    if let Err(e) = result {
        state::app_log(&format!("tray unavailable: {e}"));
    }
}
