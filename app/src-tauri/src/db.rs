use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSensorInfo {
    pub id: i64,
    pub identifier: String,
    pub hardware: String,
    pub hw_type: String,
    pub name: String,
    pub kind: String,
    pub unit: String,
    pub first_ts: Option<i64>,
    pub last_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketPoint {
    pub ts: i64,
    pub min: f64,
    pub avg: f64,
    pub max: f64,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SensorSeries {
    pub sensor_id: i64,
    pub identifier: String,
    pub name: String,
    pub hardware: String,
    pub hw_type: String,
    pub kind: String,
    pub unit: String,
    pub points: Vec<BucketPoint>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigChangeEvent {
    pub id: i64,
    pub ts: i64,
    pub interval_s: i32,
    pub sensors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesResponse {
    pub from_ms: i64,
    pub to_ms: i64,
    pub bucket_ms: i64,
    pub series: Vec<SensorSeries>,
    pub config_changes: Vec<ConfigChangeEvent>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeSensorStat {
    pub sensor_id: i64,
    pub identifier: String,
    pub min: Option<f64>,
    pub avg: Option<f64>,
    pub max: Option<f64>,
    pub latest: Option<f64>,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataBounds {
    pub database_exists: bool,
    pub database_size_bytes: u64,
    pub min_ts: Option<i64>,
    pub max_ts: Option<i64>,
    pub sensor_count: usize,
}

pub fn open_readonly(db_path: &Path) -> Result<Connection, String> {
    if !db_path.exists() {
        return Err(format!(
            "Telemetry database does not exist yet at '{}'. Install and start the Cor3HwLogger service to begin recording.",
            db_path.display()
        ));
    }

    let primary_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    match Connection::open_with_flags(db_path, primary_flags) {
        Ok(conn) => {
            let _ = conn.busy_timeout(std::time::Duration::from_millis(3000));
            // Verify schema readability (triggers WAL shm mapping check immediately)
            if conn
                .query_row("PRAGMA user_version;", [], |r| r.get::<_, i32>(0))
                .is_ok()
            {
                return Ok(conn);
            }
        }
        Err(_) => {}
    }

    // Fallback for static read-only directory if service crashed leaving uncheckpointed WAL header without -shm
    let normalized = db_path.to_string_lossy().replace('\\', "/");
    let uri = format!("file:{}?mode=ro&immutable=1", normalized);
    let uri_flags =
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(&uri, uri_flags)
        .map_err(|e| format!("Failed opening SQLite database read-only: {}", e))
}

pub fn query_data_bounds(db_path: &Path) -> Result<DataBounds, String> {
    if !db_path.exists() {
        return Ok(DataBounds {
            database_exists: false,
            database_size_bytes: 0,
            min_ts: None,
            max_ts: None,
            sensor_count: 0,
        });
    }

    let mut total_size = std::fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let wal_path = db_path.with_extension("db-wal");
    if let Ok(m) = std::fs::metadata(&wal_path) {
        total_size += m.len();
    }

    let conn = open_readonly(db_path)?;
    // Two separate scalar subqueries allow SQLite's O(log N) min/max index extremity optimization on idx_sample_ts
    let (min_ts, max_ts, sensor_count): (Option<i64>, Option<i64>, i64) = conn
        .query_row(
            "SELECT
               (SELECT MIN(ts) FROM sample),
               (SELECT MAX(ts) FROM sample),
               (SELECT COUNT(*) FROM sensor);",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|e| format!("Failed reading database bounds: {}", e))?;

    Ok(DataBounds {
        database_exists: true,
        database_size_bytes: total_size,
        min_ts,
        max_ts,
        sensor_count: sensor_count.max(0) as usize,
    })
}

pub fn query_sensors(db_path: &Path) -> Result<Vec<DbSensorInfo>, String> {
    if !db_path.exists() {
        return Ok(Vec::new());
    }

    let conn = open_readonly(db_path)?;
    // Uses O(log N) clustered index seeks on WITHOUT ROWID PRIMARY KEY (sensor_id, ts)
    let mut stmt = conn
        .prepare(
            "SELECT
               s.id,
               s.identifier,
               s.hardware,
               s.hw_type,
               s.name,
               s.kind,
               s.unit,
               (SELECT ts FROM sample WHERE sensor_id = s.id ORDER BY ts ASC LIMIT 1) AS first_ts,
               (SELECT ts FROM sample WHERE sensor_id = s.id ORDER BY ts DESC LIMIT 1) AS last_ts
             FROM sensor s
             ORDER BY s.hardware ASC, s.kind ASC, s.name ASC;",
        )
        .map_err(|e| format!("Failed preparing sensor list query: {}", e))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(DbSensorInfo {
                id: row.get(0)?,
                identifier: row.get(1)?,
                hardware: row.get(2)?,
                hw_type: row.get(3)?,
                name: row.get(4)?,
                kind: row.get(5)?,
                unit: row.get(6)?,
                first_ts: row.get(7)?,
                last_ts: row.get(8)?,
            })
        })
        .map_err(|e| format!("Failed querying sensors: {}", e))?;

    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("Row decode error: {}", e))?);
    }
    Ok(out)
}

pub fn query_series(
    db_path: &Path,
    identifiers: &[String],
    from_ms: i64,
    to_ms: i64,
    max_buckets: usize,
) -> Result<SeriesResponse, String> {
    let clamped_to = to_ms.max(from_ms + 1);
    let span_ms = (clamped_to - from_ms).max(1);
    let target_buckets = max_buckets.clamp(100, 3000) as i64;
    let bucket_ms = ((span_ms + target_buckets - 1) / target_buckets).max(1000);

    if !db_path.exists() || identifiers.is_empty() {
        return Ok(SeriesResponse {
            from_ms,
            to_ms: clamped_to,
            bucket_ms,
            series: Vec::new(),
            config_changes: Vec::new(),
        });
    }

    let conn = open_readonly(db_path)?;

    let mut meta_stmt = conn
        .prepare_cached(
            "SELECT id, identifier, name, hardware, hw_type, kind, unit
             FROM sensor
             WHERE identifier = ?1;",
        )
        .map_err(|e| format!("Failed preparing sensor metadata lookup: {}", e))?;

    // Stream directly in clustered (sensor_id, ts) order and bucket in a zero-temp-table O(N) pass
    let mut sample_stmt = conn
        .prepare_cached(
            "SELECT ts, value
             FROM sample
             WHERE sensor_id = ?1 AND ts >= ?2 AND ts <= ?3
             ORDER BY ts ASC;",
        )
        .map_err(|e| format!("Failed preparing series scan: {}", e))?;

    let mut series_out = Vec::with_capacity(identifiers.len());

    for ident in identifiers {
        let meta_opt: Option<(i64, String, String, String, String, String, String)> = meta_stmt
            .query_row(params![ident], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })
            .ok();

        let Some((sensor_id, identifier, name, hardware, hw_type, kind, unit)) = meta_opt else {
            continue;
        };

        let mut rows = sample_stmt
            .query(params![sensor_id, from_ms, clamped_to])
            .map_err(|e| format!("Failed scanning samples for {}: {}", identifier, e))?;

        let mut points: Vec<BucketPoint> = Vec::with_capacity(target_buckets as usize);
        let mut current_bucket_idx: i64 = -1;
        let mut b_min = f64::INFINITY;
        let mut b_max = f64::NEG_INFINITY;
        let mut b_sum = 0.0_f64;
        let mut b_count: u32 = 0;

        while let Some(row) = rows
            .next()
            .map_err(|e| format!("Error iterating sample row: {}", e))?
        {
            let ts: i64 = row.get(0).map_err(|e| e.to_string())?;
            let val: f64 = row.get(1).map_err(|e| e.to_string())?;
            if !val.is_finite() {
                continue;
            }

            let b_idx = (ts - from_ms) / bucket_ms;
            if b_idx != current_bucket_idx {
                if b_count > 0 {
                    points.push(BucketPoint {
                        ts: from_ms + current_bucket_idx * bucket_ms,
                        min: b_min,
                        avg: b_sum / (b_count as f64),
                        max: b_max,
                        count: b_count,
                    });
                }
                current_bucket_idx = b_idx;
                b_min = val;
                b_max = val;
                b_sum = val;
                b_count = 1;
            } else {
                if val < b_min {
                    b_min = val;
                }
                if val > b_max {
                    b_max = val;
                }
                b_sum += val;
                b_count += 1;
            }
        }

        if b_count > 0 {
            points.push(BucketPoint {
                ts: from_ms + current_bucket_idx * bucket_ms,
                min: b_min,
                avg: b_sum / (b_count as f64),
                max: b_max,
                count: b_count,
            });
        }

        series_out.push(SensorSeries {
            sensor_id,
            identifier,
            name,
            hardware,
            hw_type,
            kind,
            unit,
            points,
        });
    }

    // Fetch config_change markers inside [from_ms, clamped_to]
    let mut cc_stmt = conn
        .prepare_cached(
            "SELECT id, ts, interval_s, sensors
             FROM config_change
             WHERE ts >= ?1 AND ts <= ?2
             ORDER BY ts ASC
             LIMIT 200;",
        )
        .map_err(|e| format!("Failed preparing config_change query: {}", e))?;

    let cc_rows = cc_stmt
        .query_map(params![from_ms, clamped_to], |row| {
            let raw_json: String = row.get(3)?;
            let sensors: Vec<String> = serde_json::from_str(&raw_json).unwrap_or_default();
            Ok(ConfigChangeEvent {
                id: row.get(0)?,
                ts: row.get(1)?,
                interval_s: row.get(2)?,
                sensors,
            })
        })
        .map_err(|e| format!("Failed querying config_change events: {}", e))?;

    let mut config_changes = Vec::new();
    for item in cc_rows {
        if let Ok(ev) = item {
            config_changes.push(ev);
        }
    }

    Ok(SeriesResponse {
        from_ms,
        to_ms: clamped_to,
        bucket_ms,
        series: series_out,
        config_changes,
    })
}

pub fn query_range_stats(
    db_path: &Path,
    identifiers: &[String],
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<RangeSensorStat>, String> {
    if !db_path.exists() || identifiers.is_empty() {
        return Ok(Vec::new());
    }

    let conn = open_readonly(db_path)?;
    let mut id_stmt = conn
        .prepare_cached("SELECT id FROM sensor WHERE identifier = ?1;")
        .map_err(|e| e.to_string())?;
    let mut agg_stmt = conn
        .prepare_cached(
            "SELECT MIN(value), AVG(value), MAX(value), COUNT(*)
             FROM sample
             WHERE sensor_id = ?1 AND ts >= ?2 AND ts <= ?3;",
        )
        .map_err(|e| e.to_string())?;
    let mut latest_stmt = conn
        .prepare_cached(
            "SELECT value
             FROM sample
             WHERE sensor_id = ?1 AND ts >= ?2 AND ts <= ?3
             ORDER BY ts DESC
             LIMIT 1;",
        )
        .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(identifiers.len());
    for ident in identifiers {
        let Ok(sensor_id) = id_stmt.query_row(params![ident], |r| r.get::<_, i64>(0)) else {
            continue;
        };

        let (min, avg, max, count): (Option<f64>, Option<f64>, Option<f64>, i64) = agg_stmt
            .query_row(params![sensor_id, from_ms, to_ms], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|e| format!("Failed aggregating stats for {}: {}", ident, e))?;

        let latest: Option<f64> = latest_stmt
            .query_row(params![sensor_id, from_ms, to_ms], |r| r.get(0))
            .ok();

        out.push(RangeSensorStat {
            sensor_id,
            identifier: ident.clone(),
            min,
            avg,
            max,
            latest,
            count: count.max(0) as u64,
        });
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downsampling_preserves_spikes_and_reads_wal_concurrently() {
        // Keep scratch files under target/ (git-ignored) rather than the OS temp dir,
        // which security software or sandboxes may block for test binaries.
        let tmp_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-tmp")
            .join(format!("cor3hwlogger-rust-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("cor3hwlogger.db");

        // Writer connection in WAL mode kept open while read-only queries run concurrently
        let writer = Connection::open(&db_path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA user_version = 1;
                 CREATE TABLE sensor (
                   id INTEGER PRIMARY KEY,
                   identifier TEXT NOT NULL UNIQUE,
                   hardware TEXT NOT NULL,
                   hw_type TEXT NOT NULL,
                   name TEXT NOT NULL,
                   kind TEXT NOT NULL,
                   unit TEXT NOT NULL
                 );
                 CREATE TABLE sample (
                   sensor_id INTEGER NOT NULL REFERENCES sensor(id),
                   ts INTEGER NOT NULL,
                   value REAL NOT NULL,
                   PRIMARY KEY (sensor_id, ts)
                 ) WITHOUT ROWID;
                 CREATE INDEX idx_sample_ts ON sample(ts);
                 CREATE TABLE config_change (
                   id INTEGER PRIMARY KEY,
                   ts INTEGER NOT NULL,
                   interval_s INTEGER NOT NULL,
                   sensors TEXT NOT NULL
                 );",
            )
            .unwrap();

        writer
            .execute(
                "INSERT INTO sensor (id, identifier, hardware, hw_type, name, kind, unit)
                 VALUES (1, '/gpu-nvidia/0/temperature/0', 'RTX 3060', 'GpuNvidia', 'GPU Core', 'Temperature', '°C');",
                [],
            )
            .unwrap();

        let base_ts = 1_700_000_000_000_i64;
        {
            let tx = writer.unchecked_transaction().unwrap();
            for i in 0..1000_i64 {
                // Inject a sharp 91.5°C spike at i == 500 surrounded by 55°C baseline
                let val = if i == 500 { 91.5 } else { 55.0 };
                tx.execute(
                    "INSERT INTO sample (sensor_id, ts, value) VALUES (1, ?1, ?2);",
                    params![base_ts + i * 5000, val],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        // Concurrent read-only query while writer still holds WAL open
        let bounds = query_data_bounds(&db_path).unwrap();
        assert!(bounds.database_exists);
        assert_eq!(bounds.sensor_count, 1);
        assert_eq!(bounds.min_ts, Some(base_ts));

        let idents = vec!["/gpu-nvidia/0/temperature/0".to_string()];
        let series_resp =
            query_series(&db_path, &idents, base_ts, base_ts + 1000 * 5000, 100).unwrap();
        assert_eq!(series_resp.series.len(), 1);
        let pts = &series_resp.series[0].points;
        assert!(pts.len() <= 105 && pts.len() >= 95);

        // Verify the 91.5°C spike was NOT smoothed away by bucketing (max preserved!)
        let max_seen = pts
            .iter()
            .map(|p| p.max)
            .fold(f64::NEG_INFINITY, f64::max);
        assert!((max_seen - 91.5).abs() < 1e-6);

        let stats = query_range_stats(&db_path, &idents, base_ts, base_ts + 1000 * 5000).unwrap();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].max, Some(91.5));
        assert_eq!(stats[0].min, Some(55.0));

        drop(writer);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
