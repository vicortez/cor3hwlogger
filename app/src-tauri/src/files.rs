use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_DATA_DIR: &str = r"C:\ProgramData\Cor3HwLogger";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: i32,
    #[serde(default = "default_interval")]
    pub sample_interval_seconds: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_sensors: Option<Vec<String>>,
}

fn default_schema_version() -> i32 {
    1
}

fn default_interval() -> i32 {
    5
}

pub fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("COR3HWLOGGER_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(DEFAULT_DATA_DIR)
}

pub fn is_valid_sensor_identifier(id: &str) -> bool {
    if id.len() < 3 || id.len() > 128 || !id.starts_with('/') || id.ends_with('/') {
        return false;
    }
    if id.contains("/../") || id.ends_with("/..") || id.contains("/./") || id.ends_with("/.") {
        return false;
    }

    let segments: Vec<&str> = id[1..].split('/').collect();
    if segments.len() < 2 {
        return false;
    }
    segments.iter().all(|seg| {
        !seg.is_empty()
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    })
}

pub fn read_live_json(data_dir: &Path) -> Result<Option<serde_json::Value>, String> {
    let live_path = data_dir.join("live.json");
    if !live_path.exists() {
        return Ok(None);
    }

    // Brief retry in case live.json is mid-rename on Windows
    let mut last_err = String::new();
    for attempt in 0..3 {
        match std::fs::read(&live_path) {
            Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
                Ok(val) => return Ok(Some(val)),
                Err(e) => last_err = format!("Malformed live.json: {}", e),
            },
            Err(e) => last_err = format!("Could not read live.json: {}", e),
        }
        if attempt < 2 {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    Err(last_err)
}

pub fn read_config(data_dir: &Path) -> Result<AppConfig, String> {
    let cfg_path = data_dir.join("config.json");
    if !cfg_path.exists() {
        return Ok(AppConfig {
            schema_version: 1,
            sample_interval_seconds: 5,
            enabled_sensors: None,
        });
    }

    let bytes =
        std::fs::read(&cfg_path).map_err(|e| format!("Failed reading config.json: {}", e))?;
    let stripped = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };

    let mut cfg: AppConfig = serde_json::from_slice(stripped)
        .map_err(|e| format!("Invalid JSON in config.json: {}", e))?;
    cfg.sample_interval_seconds = cfg.sample_interval_seconds.clamp(1, 300);
    Ok(cfg)
}

pub fn write_config(data_dir: &Path, input: AppConfig) -> Result<AppConfig, String> {
    let clamped_interval = input.sample_interval_seconds.clamp(1, 300);
    let sanitized_sensors = match input.enabled_sensors {
        Some(list) => {
            if list.len() > 2048 {
                return Err("Too many enabled sensors (maximum 2048).".to_string());
            }
            let mut seen = HashSet::new();
            let mut out = Vec::with_capacity(list.len());
            for item in list {
                if !is_valid_sensor_identifier(&item) {
                    return Err(format!("Invalid sensor identifier '{}'.", item));
                }
                if seen.insert(item.clone()) {
                    out.push(item);
                }
            }
            Some(out)
        }
        None => None,
    };

    let clean = AppConfig {
        schema_version: 1,
        sample_interval_seconds: clamped_interval,
        enabled_sensors: sanitized_sensors,
    };

    let payload = serde_json::to_vec_pretty(&clean)
        .map_err(|e| format!("Failed serializing config.json: {}", e))?;

    let cfg_path = data_dir.join("config.json");
    // Open config.json directly in-place so Users only need Write permission on config.json,
    // not CreateFiles permission on C:\ProgramData\Cor3HwLogger.
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&cfg_path)
        .map_err(|e| {
            format!(
                "Cannot write to '{}': {}. Ensure the service is installed or repair permissions on the Service tab.",
                cfg_path.display(),
                e
            )
        })?;

    file.write_all(&payload)
        .and_then(|_| file.flush())
        .map_err(|e| format!("Failed writing config.json: {}", e))?;

    Ok(clean)
}

pub fn touch_heartbeat(data_dir: &Path) -> Result<u64, String> {
    let hb_path = data_dir.join("live.heartbeat");
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&hb_path)
        .map_err(|e| format!("Could not update live.heartbeat: {}", e))?;

    file.write_all(now_ms.to_string().as_bytes())
        .and_then(|_| file.flush())
        .map_err(|e| format!("Failed flushing live.heartbeat: {}", e))?;

    Ok(now_ms)
}
