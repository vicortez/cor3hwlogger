use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CURRENT_SCHEMA_VERSION: i32 = 1;
const MAX_TAGS: usize = 10_000;
const MAX_LABEL_CHARS: usize = 80;
const MAX_NOTE_CHARS: usize = 1_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeTag {
    pub id: String,
    pub ts: i64,
    pub label: String,
    #[serde(default)]
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TagsStoreFile {
    #[serde(default = "default_schema_version")]
    schema_version: i32,
    #[serde(default)]
    tags: Vec<TimeTag>,
}

fn default_schema_version() -> i32 {
    CURRENT_SCHEMA_VERSION
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTagInput {
    pub id: Option<String>,
    pub ts: i64,
    pub label: String,
    #[serde(default)]
    pub note: String,
    pub color: Option<String>,
}

pub fn resolve_tags_file(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("COR3HWLOGGER_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join("tags.json"));
        }
    }

    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve user AppData directory: {}", e))?;
    Ok(app_data.join("tags.json"))
}

pub fn load_tags_from_path(tags_path: &Path) -> Result<Vec<TimeTag>, String> {
    if !tags_path.exists() {
        return Ok(Vec::new());
    }

    let bytes =
        std::fs::read(tags_path).map_err(|e| format!("Failed reading tags.json: {}", e))?;
    let stripped = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };

    if stripped.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Vec::new());
    }

    let mut store: TagsStoreFile = serde_json::from_slice(stripped)
        .map_err(|e| format!("Invalid JSON in tags.json: {}", e))?;
    store.tags.sort_by_key(|t| t.ts);
    Ok(store.tags)
}

fn write_tags_atomically(tags_path: &Path, mut tags: Vec<TimeTag>) -> Result<(), String> {
    if let Some(parent) = tags_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating directory '{}': {}", parent.display(), e))?;
    }

    tags.sort_by(|a, b| a.ts.cmp(&b.ts).then_with(|| a.id.cmp(&b.id)));

    let store = TagsStoreFile {
        schema_version: CURRENT_SCHEMA_VERSION,
        tags,
    };

    let bytes = serde_json::to_vec_pretty(&store)
        .map_err(|e| format!("Failed serializing tags.json: {}", e))?;

    let tmp_path = tags_path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp_path, &bytes)
        .map_err(|e| format!("Failed writing temporary tags file: {}", e))?;

    std::fs::rename(&tmp_path, tags_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("Failed saving tags.json: {}", e)
    })
}

fn sanitize_color(color: Option<String>) -> Option<String> {
    let raw = color?;
    let trimmed = raw.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        Some(trimmed.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn upsert_tag_at_path(tags_path: &Path, input: SaveTagInput) -> Result<TimeTag, String> {
    let label = input.label.trim().to_string();
    if label.is_empty() {
        return Err("Tag name cannot be empty.".to_string());
    }
    if label.chars().count() > MAX_LABEL_CHARS {
        return Err(format!(
            "Tag name cannot exceed {} characters.",
            MAX_LABEL_CHARS
        ));
    }

    let note = input.note.trim().to_string();
    if note.chars().count() > MAX_NOTE_CHARS {
        return Err(format!(
            "Tag note cannot exceed {} characters.",
            MAX_NOTE_CHARS
        ));
    }

    if input.ts <= 0 {
        return Err("Tag timestamp must be a valid positive epoch millisecond value.".to_string());
    }

    let clean_color = sanitize_color(input.color);
    let mut tags = load_tags_from_path(tags_path)?;

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(input.ts);

    if let Some(existing_id) = input
        .id
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        if let Some(existing) = tags.iter_mut().find(|t| t.id == existing_id) {
            existing.ts = input.ts;
            existing.label = label;
            existing.note = note;
            existing.color = clean_color;
            let saved = existing.clone();
            write_tags_atomically(tags_path, tags)?;
            return Ok(saved);
        }
    }

    if tags.len() >= MAX_TAGS {
        return Err(format!("Maximum number of tags ({}) reached.", MAX_TAGS));
    }

    let unique_suffix = (now_ms as u64) ^ ((tags.len() as u64 + 1).wrapping_mul(0x9e3779b9));
    let new_tag = TimeTag {
        id: format!("tag_{}_{:08x}", input.ts, unique_suffix as u32),
        ts: input.ts,
        label,
        note,
        color: clean_color,
        created_at_ms: now_ms,
    };

    tags.push(new_tag.clone());
    write_tags_atomically(tags_path, tags)?;
    Ok(new_tag)
}

pub fn delete_tag_at_path(tags_path: &Path, id: &str) -> Result<bool, String> {
    if !tags_path.exists() {
        return Ok(false);
    }
    let mut tags = load_tags_from_path(tags_path)?;
    let before = tags.len();
    tags.retain(|t| t.id != id);
    let removed = tags.len() != before;
    if removed {
        write_tags_atomically(tags_path, tags)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_edit_sort_and_delete_tags() {
        let dir = std::env::temp_dir().join(format!(
            "cor3hwlogger-tags-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tags.json");

        assert!(load_tags_from_path(&path).unwrap().is_empty());

        let t2 = upsert_tag_at_path(
            &path,
            SaveTagInput {
                id: None,
                ts: 1_700_000_060_000,
                label: "  Rocket League  ".to_string(),
                note: "1h ranked session".to_string(),
                color: Some("#38BDF8".to_string()),
            },
        )
        .unwrap();
        assert_eq!(t2.label, "Rocket League");
        assert_eq!(t2.color.as_deref(), Some("#38bdf8"));

        let t1 = upsert_tag_at_path(
            &path,
            SaveTagInput {
                id: None,
                ts: 1_700_000_010_000,
                label: "Cinebench R23".to_string(),
                note: "".to_string(),
                color: Some("not-a-color".to_string()),
            },
        )
        .unwrap();
        assert!(t1.color.is_none());

        // Loaded tags are sorted chronologically
        let all = load_tags_from_path(&path).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].label, "Cinebench R23");
        assert_eq!(all[1].label, "Rocket League");

        // Update existing tag in place
        let updated = upsert_tag_at_path(
            &path,
            SaveTagInput {
                id: Some(t2.id.clone()),
                ts: 1_700_000_090_000,
                label: "Rocket League (2v2)".to_string(),
                note: "Updated note".to_string(),
                color: Some("#f97316".to_string()),
            },
        )
        .unwrap();
        assert_eq!(updated.id, t2.id);
        assert_eq!(updated.note, "Updated note");

        assert!(delete_tag_at_path(&path, &t1.id).unwrap());
        let remaining = load_tags_from_path(&path).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].label, "Rocket League (2v2)");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
