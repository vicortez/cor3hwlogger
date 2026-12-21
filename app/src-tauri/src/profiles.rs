use crate::files::is_valid_sensor_identifier;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CURRENT_SCHEMA_VERSION: i32 = 1;
const MAX_PROFILES: usize = 500;
const MAX_NAME_CHARS: usize = 60;
const MAX_PROFILE_SENSORS: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensorGraphProfile {
    pub id: String,
    pub name: String,
    pub sensors: Vec<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilesStoreFile {
    #[serde(default = "default_schema_version")]
    schema_version: i32,
    #[serde(default)]
    profiles: Vec<SensorGraphProfile>,
}

fn default_schema_version() -> i32 {
    CURRENT_SCHEMA_VERSION
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub sensors: Vec<String>,
}

pub fn resolve_profiles_file(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("COR3HWLOGGER_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join("profiles.json"));
        }
    }

    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve user AppData directory: {}", e))?;
    Ok(app_data.join("profiles.json"))
}

pub fn load_profiles_from_path(profiles_path: &Path) -> Result<Vec<SensorGraphProfile>, String> {
    if !profiles_path.exists() {
        return Ok(Vec::new());
    }

    let bytes = std::fs::read(profiles_path)
        .map_err(|e| format!("Failed reading profiles.json: {}", e))?;
    let stripped = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };

    if stripped.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Vec::new());
    }

    let mut store: ProfilesStoreFile = serde_json::from_slice(stripped)
        .map_err(|e| format!("Invalid JSON in profiles.json: {}", e))?;
    store.profiles.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(store.profiles)
}

fn write_profiles_atomically(
    profiles_path: &Path,
    mut profiles: Vec<SensorGraphProfile>,
) -> Result<(), String> {
    if let Some(parent) = profiles_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating directory '{}': {}", parent.display(), e))?;
    }

    profiles.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });

    let store = ProfilesStoreFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        profiles,
    };

    let bytes = serde_json::to_vec_pretty(&store)
        .map_err(|e| format!("Failed serializing profiles.json: {}", e))?;

    let tmp_path = profiles_path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp_path, &bytes)
        .map_err(|e| format!("Failed writing temporary profiles file: {}", e))?;

    std::fs::rename(&tmp_path, profiles_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Failed saving profiles.json: {}", e)
    })
}

pub fn upsert_profile_at_path(
    profiles_path: &Path,
    input: SaveProfileInput,
) -> Result<SensorGraphProfile, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Profile name cannot be empty.".to_string());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!(
            "Profile name cannot exceed {} characters.",
            MAX_NAME_CHARS
        ));
    }

    if input.sensors.len() > MAX_PROFILE_SENSORS {
        return Err(format!(
            "A profile cannot exceed {} sensors.",
            MAX_PROFILE_SENSORS
        ));
    }

    let mut seen = HashSet::new();
    let mut clean_sensors = Vec::with_capacity(input.sensors.len());
    for raw_id in input.sensors {
        let trimmed = raw_id.trim();
        if !is_valid_sensor_identifier(trimmed) {
            return Err(format!("Invalid sensor identifier '{}'.", trimmed));
        }
        if seen.insert(trimmed.to_string()) {
            clean_sensors.push(trimmed.to_string());
        }
    }

    if clean_sensors.is_empty() {
        return Err("Select at least one sensor for this profile.".to_string());
    }

    let mut profiles = load_profiles_from_path(profiles_path)?;
    let target_id = input
        .id
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    // Prevent duplicate names (case-insensitive) across custom profiles
    let name_conflict = profiles.iter().any(|p| {
        p.name.eq_ignore_ascii_case(&name)
            && target_id.map(|tid| p.id != tid).unwrap_or(true)
    });
    if name_conflict {
        return Err(format!("A custom profile named '{}' already exists.", name));
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    if let Some(existing_id) = target_id {
        if let Some(existing) = profiles.iter_mut().find(|p| p.id == existing_id) {
            existing.name = name;
            existing.sensors = clean_sensors;
            existing.updated_at_ms = now_ms;
            let saved = existing.clone();
            write_profiles_atomically(profiles_path, profiles)?;
            return Ok(saved);
        }
    }

    if profiles.len() >= MAX_PROFILES {
        return Err(format!(
            "Maximum number of custom profiles ({}) reached.",
            MAX_PROFILES
        ));
    }

    let unique_suffix =
        (now_ms as u64) ^ ((profiles.len() as u64 + 1).wrapping_mul(0x85ebca6b));
    let created = SensorGraphProfile {
        id: format!("profile_{}_{:08x}", now_ms, unique_suffix as u32),
        name,
        sensors: clean_sensors,
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    };

    profiles.push(created.clone());
    write_profiles_atomically(profiles_path, profiles)?;
    Ok(created)
}

pub fn delete_profile_at_path(profiles_path: &Path, id: &str) -> Result<bool, String> {
    if !profiles_path.exists() {
        return Ok(false);
    }
    let mut profiles = load_profiles_from_path(profiles_path)?;
    let before = profiles.len();
    profiles.retain(|p| p.id != id);
    let removed = profiles.len() != before;
    if removed {
        write_profiles_atomically(profiles_path, profiles)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_update_dedup_and_delete_profiles() {
        let dir = std::env::temp_dir().join(format!(
            "cor3hwlogger-profiles-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("profiles.json");

        assert!(load_profiles_from_path(&path).unwrap().is_empty());

        let p1 = upsert_profile_at_path(
            &path,
            SaveProfileInput {
                id: None,
                name: "  Rocket League Rig  ".to_string(),
                sensors: vec![
                    "/gpu-nvidia/0/temperature/0".to_string(),
                    "/amdcpu/0/temperature/2".to_string(),
                    "/gpu-nvidia/0/temperature/0".to_string(),
                ],
            },
        )
        .unwrap();
        assert_eq!(p1.name, "Rocket League Rig");
        assert_eq!(p1.sensors.len(), 2);

        // Duplicate name rejected
        let dup_err = upsert_profile_at_path(
            &path,
            SaveProfileInput {
                id: None,
                name: "rocket league rig".to_string(),
                sensors: vec!["/gpu-nvidia/0/temperature/0".to_string()],
            },
        );
        assert!(dup_err.is_err());

        // Empty sensor list rejected
        let empty_err = upsert_profile_at_path(
            &path,
            SaveProfileInput {
                id: None,
                name: "Empty".to_string(),
                sensors: vec![],
            },
        );
        assert!(empty_err.is_err());

        // Update existing profile
        let updated = upsert_profile_at_path(
            &path,
            SaveProfileInput {
                id: Some(p1.id.clone()),
                name: "Rocket League + Power".to_string(),
                sensors: vec![
                    "/gpu-nvidia/0/temperature/0".to_string(),
                    "/gpu-nvidia/0/power/0".to_string(),
                ],
            },
        )
        .unwrap();
        assert_eq!(updated.id, p1.id);
        assert_eq!(updated.name, "Rocket League + Power");

        assert!(delete_profile_at_path(&path, &p1.id).unwrap());
        assert!(load_profiles_from_path(&path).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
