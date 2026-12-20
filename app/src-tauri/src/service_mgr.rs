use crate::db;
use serde::{Deserialize, Serialize};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{path::BaseDirectory, AppHandle, Manager};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_CANCELLED, ERROR_INSUFFICIENT_BUFFER,
    ERROR_SERVICE_DOES_NOT_EXIST, HWND,
};
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceConfig2W, QueryServiceConfigW,
    QueryServiceStatus, QUERY_SERVICE_CONFIGW, SC_ACTION, SC_ACTION_RESTART, SC_HANDLE,
    SC_MANAGER_CONNECT, SERVICE_AUTO_START, SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_DEMAND_START,
    SERVICE_DISABLED, SERVICE_FAILURE_ACTIONSW, SERVICE_PAUSED, SERVICE_PAUSE_PENDING,
    SERVICE_QUERY_CONFIG, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START_PENDING,
    SERVICE_STATUS, SERVICE_STOPPED, SERVICE_STOP_PENDING,
};
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

const CREATE_NO_WINDOW: u32 = 0x08000000;
const EXPECTED_INSTALLED_EXE: &str = r"C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheckItem {
    pub id: String,
    pub title: String,
    pub ok: bool,
    pub detail: String,
    pub fix_action: Option<String>,
    pub fix_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceHealthReport {
    pub overall_ok: bool,
    pub installed: bool,
    pub running: bool,
    pub state: String,
    pub start_type: String,
    pub account: String,
    pub binary_path: Option<String>,
    pub expected_binary_path: String,
    pub recovery_configured: bool,
    pub user_start_stop_granted: bool,
    pub installed_version: Option<String>,
    pub bundled_version: Option<String>,
    pub update_available: bool,
    pub driver_present: bool,
    pub driver_running: bool,
    pub driver_detail: String,
    pub acls_ok: bool,
    pub acl_detail: String,
    pub data_flowing: bool,
    pub sample_interval_seconds: i32,
    pub last_sample_ms: Option<i64>,
    pub last_sample_age_seconds: Option<f64>,
    pub first_sample_ms: Option<i64>,
    pub database_exists: bool,
    pub database_writable: bool,
    pub database_size_bytes: u64,
    pub scm_direct_query_ok: bool,
    pub used_status_cli_fallback: bool,
    pub checks: Vec<HealthCheckItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceActionResult {
    pub outcome: String, // "ok" | "cancelled" | "error"
    pub verb: String,
    pub exit_code: Option<i32>,
    pub message: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliStatusJson {
    pub installed: bool,
    pub state: String,
    pub start_type: String,
    pub account: String,
    pub binary_path: Option<String>,
    pub recovery_configured: bool,
    pub user_start_stop_granted: bool,
    pub driver_present: bool,
    pub driver_running: bool,
    pub driver_detail: String,
    pub acls_ok: bool,
    pub acl_detail: String,
    pub database_writable: bool,
    pub sample_interval_seconds: i32,
}

struct DirectScmInfo {
    query_succeeded: bool,
    installed: bool,
    state: String,
    start_type: String,
    account: String,
    binary_path: Option<String>,
    recovery_configured: bool,
    pawn_io_present: bool,
    pawn_io_running: bool,
}

struct ScHandleGuard(SC_HANDLE);
impl Drop for ScHandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseServiceHandle(self.0);
            }
        }
    }
}

pub fn resolve_bundled_service_exe(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(res_path) = app
        .path()
        .resolve("service/Cor3HwLogger.Service.exe", BaseDirectory::Resource)
    {
        if res_path.exists() {
            return Some(res_path);
        }
    }

    // Development workspace fallbacks
    let candidates = [
        PathBuf::from("resources/service/Cor3HwLogger.Service.exe"),
        PathBuf::from("src-tauri/resources/service/Cor3HwLogger.Service.exe"),
        PathBuf::from("../dist/service-publish/Cor3HwLogger.Service.exe"),
        PathBuf::from(
            "../service/src/Cor3HwLogger.Service/bin/Release/net8.0-windows/win-x64/Cor3HwLogger.Service.exe",
        ),
        PathBuf::from(
            "../service/src/Cor3HwLogger.Service/bin/Debug/net8.0-windows/Cor3HwLogger.Service.exe",
        ),
    ];

    for c in candidates {
        if c.exists() {
            return std::fs::canonicalize(&c).ok().or(Some(c));
        }
    }
    None
}

fn query_exe_version(exe_path: &Path) -> Option<String> {
    if !exe_path.exists() {
        return None;
    }
    let output = Command::new(exe_path)
        .arg("version")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let ver = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if ver.is_empty() {
        None
    } else {
        Some(ver)
    }
}

fn query_cli_status(exe_path: &Path, data_dir: &Path) -> Option<CliStatusJson> {
    if !exe_path.exists() {
        return None;
    }
    let output = Command::new(exe_path)
        .arg("status")
        .arg("--data-dir")
        .arg(data_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice::<CliStatusJson>(&output.stdout).ok()
}

fn query_scm_directly() -> DirectScmInfo {
    unsafe {
        let scm_res = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT);
        let Ok(scm) = scm_res else {
            return DirectScmInfo {
                query_succeeded: false,
                installed: false,
                state: "Unknown".to_string(),
                start_type: "Unknown".to_string(),
                account: "Unknown".to_string(),
                binary_path: None,
                recovery_configured: false,
                pawn_io_present: false,
                pawn_io_running: false,
            };
        };
        let _scm_guard = ScHandleGuard(scm);

        // Check PawnIO kernel driver service status directly via SCM
        let mut pawn_present = false;
        let mut pawn_running = false;
        if let Ok(pawn_svc) = OpenServiceW(scm, w!("PawnIO"), SERVICE_QUERY_STATUS) {
            let _pawn_guard = ScHandleGuard(pawn_svc);
            pawn_present = true;
            let mut st = SERVICE_STATUS::default();
            if QueryServiceStatus(pawn_svc, &mut st).is_ok() {
                pawn_running = st.dwCurrentState == SERVICE_RUNNING;
            }
        }

        // Query Cor3HwLogger service directly via SCM
        let svc_res = OpenServiceW(
            scm,
            w!("Cor3HwLogger"),
            SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS,
        );

        let svc = match svc_res {
            Ok(h) => h,
            Err(_) => {
                let err = GetLastError();
                if err == ERROR_SERVICE_DOES_NOT_EXIST {
                    return DirectScmInfo {
                        query_succeeded: true,
                        installed: false,
                        state: "NotInstalled".to_string(),
                        start_type: "Unknown".to_string(),
                        account: "Unknown".to_string(),
                        binary_path: None,
                        recovery_configured: false,
                        pawn_io_present: pawn_present,
                        pawn_io_running: pawn_running,
                    };
                }
                return DirectScmInfo {
                    query_succeeded: false,
                    installed: false,
                    state: "AccessDenied".to_string(),
                    start_type: "Unknown".to_string(),
                    account: "Unknown".to_string(),
                    binary_path: None,
                    recovery_configured: false,
                    pawn_io_present: pawn_present,
                    pawn_io_running: pawn_running,
                };
            }
        };
        let _svc_guard = ScHandleGuard(svc);

        let mut status = SERVICE_STATUS::default();
        let state_str = if QueryServiceStatus(svc, &mut status).is_ok() {
            match status.dwCurrentState {
                SERVICE_RUNNING => "Running",
                SERVICE_STOPPED => "Stopped",
                SERVICE_START_PENDING => "StartPending",
                SERVICE_STOP_PENDING => "StopPending",
                SERVICE_PAUSED => "Paused",
                SERVICE_PAUSE_PENDING => "PausePending",
                _ => "Other",
            }
        } else {
            "Unknown"
        };

        // QueryServiceConfigW
        let mut bytes_needed = 0u32;
        let _ = QueryServiceConfigW(svc, None, 0, &mut bytes_needed);
        let mut start_type = "Unknown".to_string();
        let mut account = "Unknown".to_string();
        let mut binary_path: Option<String> = None;

        if GetLastError() == ERROR_INSUFFICIENT_BUFFER && bytes_needed > 0 {
            let mut buf = vec![0u8; bytes_needed as usize];
            let cfg_ptr = buf.as_mut_ptr() as *mut QUERY_SERVICE_CONFIGW;
            if QueryServiceConfigW(svc, Some(cfg_ptr), bytes_needed, &mut bytes_needed).is_ok() {
                let cfg = &*cfg_ptr;
                start_type = match cfg.dwStartType {
                    SERVICE_AUTO_START => "Automatic".to_string(),
                    SERVICE_DEMAND_START => "Manual".to_string(),
                    SERVICE_DISABLED => "Disabled".to_string(),
                    _ => format!("Other({})", cfg.dwStartType.0),
                };
                if !cfg.lpServiceStartName.is_null() {
                    let s = cfg.lpServiceStartName.to_string().unwrap_or_default();
                    account = if s.is_empty() {
                        "LocalSystem".to_string()
                    } else {
                        s
                    };
                }
                if !cfg.lpBinaryPathName.is_null() {
                    let raw = cfg.lpBinaryPathName.to_string().unwrap_or_default();
                    binary_path = normalize_exe_path(&raw);
                }
            }
        }

        // QueryServiceConfig2W for SERVICE_CONFIG_FAILURE_ACTIONS
        let mut fa_needed = 0u32;
        let _ = QueryServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS, None, &mut fa_needed);
        let mut recovery_configured = false;
        if fa_needed > 0 {
            let mut fa_buf = vec![0u8; fa_needed as usize];
            if QueryServiceConfig2W(
                svc,
                SERVICE_CONFIG_FAILURE_ACTIONS,
                Some(&mut fa_buf),
                &mut fa_needed,
            )
            .is_ok()
            {
                let fa = &*(fa_buf.as_ptr() as *const SERVICE_FAILURE_ACTIONSW);
                if fa.cActions > 0 && !fa.lpsaActions.is_null() {
                    let actions =
                        std::slice::from_raw_parts(fa.lpsaActions as *const SC_ACTION, fa.cActions as usize);
                    recovery_configured = actions.iter().any(|a| a.Type == SC_ACTION_RESTART);
                }
            }
        }

        DirectScmInfo {
            query_succeeded: true,
            installed: true,
            state: state_str.to_string(),
            start_type,
            account,
            binary_path,
            recovery_configured,
            pawn_io_present: pawn_present,
            pawn_io_running: pawn_running,
        }
    }
}

fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().trim_start_matches('v');
    let core = core.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

fn normalize_exe_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end_q) = rest.find('"') {
            return Some(rest[..end_q].to_string());
        }
        return Some(rest.trim_matches('"').to_string());
    }
    if let Some(idx) = trimmed.to_ascii_lowercase().find(".exe ") {
        return Some(trimmed[..idx + 4].to_string());
    }
    Some(trimmed.to_string())
}

pub fn check_service_health(app: &AppHandle, data_dir: &Path) -> ServiceHealthReport {
    let scm = query_scm_directly();
    let bundled_exe = resolve_bundled_service_exe(app);
    let installed_exe = PathBuf::from(EXPECTED_INSTALLED_EXE);

    let status_helper_exe = if installed_exe.exists() {
        Some(installed_exe.clone())
    } else {
        bundled_exe.clone()
    };

    let cli_status = status_helper_exe
        .as_deref()
        .and_then(|exe| query_cli_status(exe, data_dir));

    let used_fallback = !scm.query_succeeded && cli_status.is_some();

    let installed = if scm.query_succeeded {
        scm.installed
    } else {
        cli_status.as_ref().map(|c| c.installed).unwrap_or(false)
    };

    let state = if scm.query_succeeded {
        scm.state.clone()
    } else {
        cli_status
            .as_ref()
            .map(|c| c.state.clone())
            .unwrap_or_else(|| "Unknown".to_string())
    };
    let running = state.eq_ignore_ascii_case("Running");

    let start_type = if scm.query_succeeded {
        scm.start_type.clone()
    } else {
        cli_status
            .as_ref()
            .map(|c| c.start_type.clone())
            .unwrap_or_else(|| "Unknown".to_string())
    };

    let account = if scm.query_succeeded {
        scm.account.clone()
    } else {
        cli_status
            .as_ref()
            .map(|c| c.account.clone())
            .unwrap_or_else(|| "Unknown".to_string())
    };

    let binary_path = if scm.query_succeeded {
        scm.binary_path.clone()
    } else {
        cli_status.as_ref().and_then(|c| c.binary_path.clone())
    };

    let recovery_configured = if scm.query_succeeded {
        scm.recovery_configured
    } else {
        cli_status
            .as_ref()
            .map(|c| c.recovery_configured)
            .unwrap_or(false)
    };

    let user_start_stop_granted = cli_status
        .as_ref()
        .map(|c| c.user_start_stop_granted)
        .unwrap_or(false);

    let driver_present = cli_status
        .as_ref()
        .map(|c| c.driver_present)
        .unwrap_or(scm.pawn_io_present);
    let driver_running = cli_status
        .as_ref()
        .map(|c| c.driver_running)
        .unwrap_or(scm.pawn_io_running);
    let driver_detail = cli_status
        .as_ref()
        .map(|c| c.driver_detail.clone())
        .unwrap_or_else(|| {
            if driver_present && driver_running {
                "PawnIO kernel driver service is installed and running.".to_string()
            } else if driver_present {
                "PawnIO driver is registered, but not currently running.".to_string()
            } else {
                "PawnIO kernel driver is not installed (required for AMD Ryzen CPU temps/power & motherboard Super I/O fans).".to_string()
            }
        });

    let (acls_ok, acl_detail) = match &cli_status {
        Some(c) => (c.acls_ok, c.acl_detail.clone()),
        None => {
            let cfg_exists = data_dir.join("config.json").exists();
            if data_dir.exists() && cfg_exists {
                (true, "Data directory and config.json exist.".to_string())
            } else {
                (
                    false,
                    format!("Data directory '{}' or config.json not initialized yet.", data_dir.display()),
                )
            }
        }
    };

    // Inspect DB bounds directly via read-only rusqlite
    let db_path = data_dir.join("cor3hwlogger.db");
    let bounds = db::query_data_bounds(&db_path).unwrap_or(db::DataBounds {
        database_exists: db_path.exists(),
        database_size_bytes: 0,
        min_ts: None,
        max_ts: None,
        sensor_count: 0,
    });

    let sample_interval_seconds = cli_status
        .as_ref()
        .map(|c| c.sample_interval_seconds)
        .unwrap_or(5)
        .clamp(1, 300);

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let last_sample_ms = bounds.max_ts;
    let last_sample_age_seconds = last_sample_ms.map(|ts| ((now_ms - ts).max(0) as f64) / 1000.0);
    let flow_threshold = (sample_interval_seconds as f64 * 3.0 + 3.0).max(15.0);
    let data_flowing = last_sample_age_seconds
        .map(|age| age <= flow_threshold)
        .unwrap_or(false);

    let database_writable = cli_status
        .as_ref()
        .map(|c| c.database_writable)
        .unwrap_or(data_flowing);

    let installed_version = if installed {
        let bin = binary_path
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| installed_exe.clone());
        query_exe_version(&bin)
    } else {
        None
    };
    let bundled_version = bundled_exe.as_deref().and_then(query_exe_version);
    // App and service are versioned independently: only offer an update when the
    // bundled service is strictly newer than the installed one (never a downgrade).
    let update_available = match (&installed_version, &bundled_version) {
        (Some(iv), Some(bv)) => match (parse_semver(iv), parse_semver(bv)) {
            (Some(i), Some(b)) => b > i,
            _ => iv != bv,
        },
        _ => false,
    };

    let is_local_system = account.eq_ignore_ascii_case("LocalSystem")
        || account.eq_ignore_ascii_case(r"NT AUTHORITY\SYSTEM");
    let binary_matches = binary_path
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case(EXPECTED_INSTALLED_EXE))
        .unwrap_or(false);
    let auto_start_ok = installed && start_type.eq_ignore_ascii_case("Automatic");
    let config_recovery_ok = installed && is_local_system && binary_matches && recovery_configured;
    let driver_ok = driver_present && driver_running;
    let db_check_ok = bounds.database_exists && database_writable;

    // Build the 8-item checklist specified in Section 5.3
    let checks = vec![
        HealthCheckItem {
            id: "installed".to_string(),
            title: "Service installed".to_string(),
            ok: installed,
            detail: if installed {
                format!(
                    "Windows service 'Cor3HwLogger' is registered{}.",
                    installed_version
                        .as_ref()
                        .map(|v| format!(" (v{})", v))
                        .unwrap_or_default()
                )
            } else {
                "Windows service 'Cor3HwLogger' is not registered yet.".to_string()
            },
            fix_action: if installed { None } else { Some("install".to_string()) },
            fix_label: if installed { None } else { Some("Install".to_string()) },
        },
        HealthCheckItem {
            id: "running".to_string(),
            title: "Service running".to_string(),
            ok: running,
            detail: if running {
                "Service is actively running in the background.".to_string()
            } else if installed {
                format!("Service is currently {}.", state)
            } else {
                "Install the service to begin background collection.".to_string()
            },
            fix_action: if running {
                None
            } else if installed {
                Some("start".to_string())
            } else {
                Some("install".to_string())
            },
            fix_label: if running {
                None
            } else if installed {
                Some("Start".to_string())
            } else {
                Some("Install".to_string())
            },
        },
        HealthCheckItem {
            id: "auto_start".to_string(),
            title: "Starts automatically on boot".to_string(),
            ok: auto_start_ok,
            detail: if auto_start_ok {
                "Start type is Automatic (starts at Windows boot before sign-in).".to_string()
            } else if installed {
                format!("Start type is '{}' instead of Automatic.", start_type)
            } else {
                "Service is not installed.".to_string()
            },
            fix_action: if auto_start_ok {
                None
            } else {
                Some("repair".to_string())
            },
            fix_label: if auto_start_ok {
                None
            } else {
                Some("Fix".to_string())
            },
        },
        HealthCheckItem {
            id: "account_binary_recovery".to_string(),
            title: "Account, binary path & crash recovery".to_string(),
            ok: config_recovery_ok,
            detail: if config_recovery_ok {
                format!(
                    "Runs as LocalSystem from '{}' with automatic restart recovery.",
                    EXPECTED_INSTALLED_EXE
                )
            } else if !installed {
                "Service is not installed.".to_string()
            } else {
                format!(
                    "Account='{}', PathMatches={}, RestartRecovery={}.",
                    account, binary_matches, recovery_configured
                )
            },
            fix_action: if config_recovery_ok {
                None
            } else {
                Some("repair".to_string())
            },
            fix_label: if config_recovery_ok {
                None
            } else {
                Some("Repair".to_string())
            },
        },
        HealthCheckItem {
            id: "driver".to_string(),
            title: "Kernel driver prerequisite (PawnIO)".to_string(),
            ok: driver_ok,
            detail: driver_detail.clone(),
            fix_action: if driver_ok {
                None
            } else {
                Some("install-driver".to_string())
            },
            fix_label: if driver_ok {
                None
            } else {
                Some("Install Driver".to_string())
            },
        },
        HealthCheckItem {
            id: "permissions".to_string(),
            title: "Data folder & config.json permissions".to_string(),
            ok: acls_ok,
            detail: acl_detail.clone(),
            fix_action: if acls_ok {
                None
            } else {
                Some("repair".to_string())
            },
            fix_label: if acls_ok {
                None
            } else {
                Some("Fix ACLs".to_string())
            },
        },
        HealthCheckItem {
            id: "data_flowing".to_string(),
            title: "Telemetry data is flowing".to_string(),
            ok: data_flowing,
            detail: match last_sample_age_seconds {
                Some(age) if data_flowing => format!(
                    "Last sample recorded {:.1}s ago (interval {}s, threshold {:.0}s).",
                    age, sample_interval_seconds, flow_threshold
                ),
                Some(age) => format!(
                    "Last sample is {:.0}s old (expected under {:.0}s).",
                    age, flow_threshold
                ),
                None => "No samples recorded in cor3hwlogger.db yet.".to_string(),
            },
            fix_action: if data_flowing {
                None
            } else if installed {
                Some("restart".to_string())
            } else {
                Some("install".to_string())
            },
            fix_label: if data_flowing {
                None
            } else if installed {
                Some("Restart".to_string())
            } else {
                Some("Install".to_string())
            },
        },
        HealthCheckItem {
            id: "database".to_string(),
            title: "SQLite database health".to_string(),
            ok: db_check_ok,
            detail: if bounds.database_exists {
                format!(
                    "Size: {:.2} MB • {} sensors tracked • writable by service: {}.",
                    (bounds.database_size_bytes as f64) / (1024.0 * 1024.0),
                    bounds.sensor_count,
                    if database_writable { "yes" } else { "no" }
                )
            } else {
                format!("Database '{}' has not been created yet.", db_path.display())
            },
            fix_action: if db_check_ok {
                None
            } else {
                Some("repair".to_string())
            },
            fix_label: if db_check_ok {
                None
            } else {
                Some("Repair".to_string())
            },
        },
    ];

    let overall_ok = installed && running && auto_start_ok && data_flowing && db_check_ok;

    ServiceHealthReport {
        overall_ok,
        installed,
        running,
        state,
        start_type,
        account,
        binary_path,
        expected_binary_path: EXPECTED_INSTALLED_EXE.to_string(),
        recovery_configured,
        user_start_stop_granted,
        installed_version,
        bundled_version,
        update_available,
        driver_present,
        driver_running,
        driver_detail,
        acls_ok,
        acl_detail,
        data_flowing,
        sample_interval_seconds,
        last_sample_ms,
        last_sample_age_seconds,
        first_sample_ms: bounds.min_ts,
        database_exists: bounds.database_exists,
        database_writable,
        database_size_bytes: bounds.database_size_bytes,
        scm_direct_query_ok: scm.query_succeeded,
        used_status_cli_fallback: used_fallback,
        checks,
    }
}

pub fn execute_service_action(app: &AppHandle, verb: &str) -> Result<ServiceActionResult, String> {
    // Strictly whitelist fixed verbs and fixed arguments only; never pass arbitrary user input to an elevated process.
    let (fixed_args, always_elevate, prefer_bundled): (&str, bool, bool) = match verb {
        "install" | "repair" | "update" => ("install", true, true),
        "install-driver" => ("install-driver", true, false),
        "uninstall-keep-data" => ("uninstall", true, false),
        "uninstall-delete-data" => ("uninstall --delete-data", true, false),
        "start" => ("start", false, false),
        "stop" => ("stop", false, false),
        "restart" => ("restart", false, false),
        _ => return Err(format!("Unsupported service action '{}'.", verb)),
    };

    let bundled = resolve_bundled_service_exe(app);
    let installed = PathBuf::from(EXPECTED_INSTALLED_EXE);

    let target_exe = if prefer_bundled {
        bundled.or_else(|| installed.exists().then_some(installed))
    } else if installed.exists() {
        Some(installed)
    } else {
        bundled
    };

    let Some(exe_path) = target_exe else {
        return Err(
            "Bundled Cor3HwLogger.Service.exe was not found. Run 'node scripts/build-all.mjs --service-only' first."
                .to_string(),
        );
    };

    // For start/stop/restart, attempt unprivileged execution first (succeeds without UAC when interactive SDDL was granted)
    if !always_elevate {
        if let Ok(output) = Command::new(&exe_path)
            .arg(fixed_args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let code = output.status.code().unwrap_or(1);
            if code == 0 {
                return Ok(ServiceActionResult {
                    outcome: "ok".to_string(),
                    verb: verb.to_string(),
                    exit_code: Some(0),
                    message: format!("Service action '{}' completed.", verb),
                });
            }
            // Exit code 3 == ElevationRequired -> fall through to UAC ShellExecuteExW
            if code != 3 {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Ok(ServiceActionResult {
                    outcome: "error".to_string(),
                    verb: verb.to_string(),
                    exit_code: Some(code),
                    message: if stderr.is_empty() {
                        describe_exit_code(verb, code)
                    } else {
                        stderr
                    },
                });
            }
        }
    }

    run_elevated_and_wait(&exe_path, fixed_args, verb)
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn run_elevated_and_wait(
    exe_path: &Path,
    fixed_args: &str,
    verb_label: &str,
) -> Result<ServiceActionResult, String> {
    let file_wide = to_wide_null(&exe_path.to_string_lossy());
    let params_wide = to_wide_null(fixed_args);

    unsafe {
        let mut sei = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            hwnd: HWND::default(),
            lpVerb: w!("runas"),
            lpFile: PCWSTR(file_wide.as_ptr()),
            lpParameters: PCWSTR(params_wide.as_ptr()),
            lpDirectory: PCWSTR::null(),
            nShow: SW_HIDE.0,
            ..Default::default()
        };

        if ShellExecuteExW(&mut sei).is_err() {
            let err = GetLastError();
            if err == ERROR_CANCELLED {
                return Ok(ServiceActionResult {
                    outcome: "cancelled".to_string(),
                    verb: verb_label.to_string(),
                    exit_code: None,
                    message: "Administrator permission prompt was cancelled.".to_string(),
                });
            }
            return Ok(ServiceActionResult {
                outcome: "error".to_string(),
                verb: verb_label.to_string(),
                exit_code: None,
                message: format!("Failed launching elevated process (Win32 error {}).", err.0),
            });
        }

        if sei.hProcess.is_invalid() {
            return Ok(ServiceActionResult {
                outcome: "error".to_string(),
                verb: verb_label.to_string(),
                exit_code: None,
                message: "Elevated process launched without a valid wait handle.".to_string(),
            });
        }

        // Wait up to 120 seconds for service installation / driver setup
        let _ = WaitForSingleObject(sei.hProcess, 120_000);
        let mut exit_code_u32 = 1u32;
        let _ = GetExitCodeProcess(sei.hProcess, &mut exit_code_u32);
        let _ = CloseHandle(sei.hProcess);

        let code = exit_code_u32 as i32;
        if code == 0 {
            Ok(ServiceActionResult {
                outcome: "ok".to_string(),
                verb: verb_label.to_string(),
                exit_code: Some(0),
                message: describe_exit_code(verb_label, 0),
            })
        } else {
            Ok(ServiceActionResult {
                outcome: "error".to_string(),
                verb: verb_label.to_string(),
                exit_code: Some(code),
                message: describe_exit_code(verb_label, code),
            })
        }
    }
}

fn describe_exit_code(verb: &str, code: i32) -> String {
    match code {
        0 => format!("Action '{}' completed successfully.", verb),
        1 => format!("Action '{}' failed with a runtime error (exit code 1). Check C:\\ProgramData\\Cor3HwLogger\\logs.", verb),
        2 => "Invalid CLI arguments passed to service helper (exit code 2).".to_string(),
        3 => "Administrator privileges are required for this action (exit code 3).".to_string(),
        4 => "The Cor3HwLogger Windows service is not installed (exit code 4).".to_string(),
        5 => "Service Control Manager timed out or rejected the state change (exit code 5).".to_string(),
        6 => "Failed copying service files or applying data directory ACLs (exit code 6).".to_string(),
        7 => "Failed installing or starting the PawnIO kernel driver prerequisite (exit code 7).".to_string(),
        other => format!("Service helper exited with code {}.", other),
    }
}
