mod db;
mod files;
mod profiles;
mod service_mgr;
mod tags;

use db::{DataBounds, DbSensorInfo, RangeSensorStat, SeriesResponse};
use files::AppConfig;
use profiles::{SaveProfileInput, SensorGraphProfile};
use service_mgr::{ServiceActionResult, ServiceHealthReport};
use tags::{SaveTagInput, TimeTag};
use tauri::AppHandle;

#[tauri::command]
async fn list_sensors() -> Result<Vec<DbSensorInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let db_path = files::resolve_data_dir().join("cor3hwlogger.db");
        db::query_sensors(&db_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_data_bounds() -> Result<DataBounds, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let db_path = files::resolve_data_dir().join("cor3hwlogger.db");
        db::query_data_bounds(&db_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_series(
    identifiers: Vec<String>,
    from_ms: i64,
    to_ms: i64,
    max_buckets: Option<usize>,
) -> Result<SeriesResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db_path = files::resolve_data_dir().join("cor3hwlogger.db");
        db::query_series(
            &db_path,
            &identifiers,
            from_ms,
            to_ms,
            max_buckets.unwrap_or(1200),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_range_stats(
    identifiers: Vec<String>,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<RangeSensorStat>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db_path = files::resolve_data_dir().join("cor3hwlogger.db");
        db::query_range_stats(&db_path, &identifiers, from_ms, to_ms)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_live() -> Result<Option<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let data_dir = files::resolve_data_dir();
        files::read_live_json(&data_dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_config() -> Result<AppConfig, String> {
    let data_dir = files::resolve_data_dir();
    files::read_config(&data_dir)
}

#[tauri::command]
fn save_config(config: AppConfig) -> Result<AppConfig, String> {
    let data_dir = files::resolve_data_dir();
    files::write_config(&data_dir, config)
}

#[tauri::command]
fn touch_heartbeat() -> Result<u64, String> {
    let data_dir = files::resolve_data_dir();
    files::touch_heartbeat(&data_dir)
}

#[tauri::command]
async fn list_tags(app: AppHandle) -> Result<Vec<TimeTag>, String> {
    let tags_path = tags::resolve_tags_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || tags::load_tags_from_path(&tags_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_tag(app: AppHandle, input: SaveTagInput) -> Result<TimeTag, String> {
    let tags_path = tags::resolve_tags_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || tags::upsert_tag_at_path(&tags_path, input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn delete_tag(app: AppHandle, id: String) -> Result<bool, String> {
    let tags_path = tags::resolve_tags_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || tags::delete_tag_at_path(&tags_path, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_profiles(app: AppHandle) -> Result<Vec<SensorGraphProfile>, String> {
    let profiles_path = profiles::resolve_profiles_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || profiles::load_profiles_from_path(&profiles_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_profile(
    app: AppHandle,
    input: SaveProfileInput,
) -> Result<SensorGraphProfile, String> {
    let profiles_path = profiles::resolve_profiles_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        profiles::upsert_profile_at_path(&profiles_path, input)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn delete_profile(app: AppHandle, id: String) -> Result<bool, String> {
    let profiles_path = profiles::resolve_profiles_file(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        profiles::delete_profile_at_path(&profiles_path, &id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn service_health(app: AppHandle) -> Result<ServiceHealthReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = files::resolve_data_dir();
        Ok(service_mgr::check_service_health(&app, &data_dir))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn service_action(app: AppHandle, verb: String) -> Result<ServiceActionResult, String> {
    tauri::async_runtime::spawn_blocking(move || service_mgr::execute_service_action(&app, &verb))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            list_sensors,
            get_data_bounds,
            get_series,
            get_range_stats,
            get_live,
            get_config,
            save_config,
            touch_heartbeat,
            list_tags,
            save_tag,
            delete_tag,
            list_profiles,
            save_profile,
            delete_profile,
            service_health,
            service_action,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Cor3HwLogger application");
}
