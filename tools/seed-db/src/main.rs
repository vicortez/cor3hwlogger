use rusqlite::{params, Connection};
use std::env;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct SeedSensor {
    id: i64,
    identifier: &'static str,
    hardware: &'static str,
    hw_type: &'static str,
    name: &'static str,
    kind: &'static str,
    unit: &'static str,
    idle_base: f64,
    load_delta: f64,
    spike_peak: Option<f64>,
}

fn catalog_30_sensors() -> Vec<SeedSensor> {
    vec![
        SeedSensor { id: 1, identifier: "/gpu-nvidia/0/temperature/0", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Core", kind: "Temperature", unit: "°C", idle_base: 37.0, load_delta: 34.0, spike_peak: Some(89.5) },
        SeedSensor { id: 2, identifier: "/gpu-nvidia/0/temperature/2", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Hot Spot", kind: "Temperature", unit: "°C", idle_base: 46.5, load_delta: 38.0, spike_peak: Some(101.0) },
        SeedSensor { id: 3, identifier: "/gpu-nvidia/0/load/0", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Core", kind: "Load", unit: "%", idle_base: 4.0, load_delta: 93.0, spike_peak: None },
        SeedSensor { id: 4, identifier: "/gpu-nvidia/0/load/1", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Memory Controller", kind: "Load", unit: "%", idle_base: 8.0, load_delta: 62.0, spike_peak: None },
        SeedSensor { id: 5, identifier: "/gpu-nvidia/0/smalldata/1", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Memory Used", kind: "SmallData", unit: "MB", idle_base: 1450.0, load_delta: 7400.0, spike_peak: None },
        SeedSensor { id: 6, identifier: "/gpu-nvidia/0/clock/0", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Core", kind: "Clock", unit: "MHz", idle_base: 210.0, load_delta: 1740.0, spike_peak: None },
        SeedSensor { id: 7, identifier: "/gpu-nvidia/0/clock/4", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Memory", kind: "Clock", unit: "MHz", idle_base: 405.0, load_delta: 7095.0, spike_peak: None },
        SeedSensor { id: 8, identifier: "/gpu-nvidia/0/fan/1", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Fan 1", kind: "Fan", unit: "RPM", idle_base: 0.0, load_delta: 1850.0, spike_peak: Some(2650.0) },
        SeedSensor { id: 9, identifier: "/gpu-nvidia/0/control/1", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Fan 1", kind: "Control", unit: "%", idle_base: 0.0, load_delta: 68.0, spike_peak: None },
        SeedSensor { id: 10, identifier: "/gpu-nvidia/0/power/0", hardware: "NVIDIA GeForce RTX 3060", hw_type: "GpuNvidia", name: "GPU Package", kind: "Power", unit: "W", idle_base: 16.0, load_delta: 152.0, spike_peak: Some(174.0) },

        SeedSensor { id: 11, identifier: "/amdcpu/0/temperature/2", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core (Tctl/Tdie)", kind: "Temperature", unit: "°C", idle_base: 41.0, load_delta: 36.0, spike_peak: Some(90.2) },
        SeedSensor { id: 12, identifier: "/amdcpu/0/temperature/3", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "CCD1 (Tdie)", kind: "Temperature", unit: "°C", idle_base: 39.0, load_delta: 35.0, spike_peak: Some(88.5) },
        SeedSensor { id: 13, identifier: "/amdcpu/0/load/0", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "CPU Total", kind: "Load", unit: "%", idle_base: 5.0, load_delta: 58.0, spike_peak: Some(98.0) },
        SeedSensor { id: 14, identifier: "/amdcpu/0/load/1", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "CPU Core Max", kind: "Load", unit: "%", idle_base: 18.0, load_delta: 76.0, spike_peak: None },
        SeedSensor { id: 15, identifier: "/amdcpu/0/power/0", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Package", kind: "Power", unit: "W", idle_base: 26.0, load_delta: 64.0, spike_peak: Some(108.0) },
        SeedSensor { id: 16, identifier: "/amdcpu/0/clock/4", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core #1 (Effective)", kind: "Clock", unit: "MHz", idle_base: 650.0, load_delta: 3800.0, spike_peak: None },
        SeedSensor { id: 17, identifier: "/amdcpu/0/clock/6", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core #2 (Effective)", kind: "Clock", unit: "MHz", idle_base: 600.0, load_delta: 3850.0, spike_peak: None },
        SeedSensor { id: 18, identifier: "/amdcpu/0/clock/8", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core #3 (Effective)", kind: "Clock", unit: "MHz", idle_base: 550.0, load_delta: 3880.0, spike_peak: None },
        SeedSensor { id: 19, identifier: "/amdcpu/0/clock/10", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core #4 (Effective)", kind: "Clock", unit: "MHz", idle_base: 520.0, load_delta: 3900.0, spike_peak: None },
        SeedSensor { id: 20, identifier: "/amdcpu/0/clock/12", hardware: "AMD Ryzen 7 5800X3D", hw_type: "Cpu", name: "Core #5 (Effective)", kind: "Clock", unit: "MHz", idle_base: 500.0, load_delta: 3910.0, spike_peak: None },

        SeedSensor { id: 21, identifier: "/nvme/0/temperature/0", hardware: "Samsung SSD 980 PRO 1TB", hw_type: "Storage", name: "Temperature", kind: "Temperature", unit: "°C", idle_base: 38.0, load_delta: 16.0, spike_peak: Some(67.0) },
        SeedSensor { id: 22, identifier: "/nvme/0/load/52", hardware: "Samsung SSD 980 PRO 1TB", hw_type: "Storage", name: "Total Activity", kind: "Load", unit: "%", idle_base: 1.5, load_delta: 28.0, spike_peak: Some(96.0) },
        SeedSensor { id: 23, identifier: "/nvme/0/throughput/54", hardware: "Samsung SSD 980 PRO 1TB", hw_type: "Storage", name: "Read Rate", kind: "Throughput", unit: "B/s", idle_base: 120_000.0, load_delta: 85_000_000.0, spike_peak: Some(2_400_000_000.0) },
        SeedSensor { id: 24, identifier: "/nvme/0/throughput/55", hardware: "Samsung SSD 980 PRO 1TB", hw_type: "Storage", name: "Write Rate", kind: "Throughput", unit: "B/s", idle_base: 240_000.0, load_delta: 22_000_000.0, spike_peak: Some(950_000_000.0) },
        SeedSensor { id: 25, identifier: "/nvme/0/data/2", hardware: "Samsung SSD 980 PRO 1TB", hw_type: "Storage", name: "Data Written", kind: "Data", unit: "GB", idle_base: 12_400.0, load_delta: 0.0, spike_peak: None },

        SeedSensor { id: 26, identifier: "/lpc/nct6798d/fan/0", hardware: "B550 Motherboard (NCT6798D)", hw_type: "SuperIO", name: "CPU Fan", kind: "Fan", unit: "RPM", idle_base: 720.0, load_delta: 950.0, spike_peak: Some(1980.0) },
        SeedSensor { id: 27, identifier: "/lpc/nct6798d/fan/1", hardware: "B550 Motherboard (NCT6798D)", hw_type: "SuperIO", name: "Chassis Fan 1", kind: "Fan", unit: "RPM", idle_base: 640.0, load_delta: 580.0, spike_peak: None },
        SeedSensor { id: 28, identifier: "/lpc/nct6798d/fan/2", hardware: "B550 Motherboard (NCT6798D)", hw_type: "SuperIO", name: "Chassis Fan 2", kind: "Fan", unit: "RPM", idle_base: 630.0, load_delta: 570.0, spike_peak: None },
        SeedSensor { id: 29, identifier: "/ram/data/0", hardware: "Total Memory", hw_type: "Memory", name: "Memory Used", kind: "Data", unit: "GB", idle_base: 9.5, load_delta: 12.0, spike_peak: None },
        SeedSensor { id: 30, identifier: "/ram/load/0", hardware: "Total Memory", hw_type: "Memory", name: "Memory", kind: "Load", unit: "%", idle_base: 29.7, load_delta: 37.5, spike_peak: None },
    ]
}

fn parse_arg<T: std::str::FromStr>(args: &[String], flag: &str, default: T) -> T {
    for i in 0..args.len().saturating_sub(1) {
        if args[i] == flag {
            if let Ok(v) = args[i + 1].parse::<T>() {
                return v;
            }
        }
    }
    default
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn fast_hash_f64(mut x: u64) -> f64 {
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58476d1ce4e5b9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94d049bb133111eb);
    x ^= x >> 31;
    (x >> 11) as f64 / ((1u64 << 53) as f64)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if has_flag(&args, "--help") || has_flag(&args, "-h") {
        println!(
            "Usage: seed-db [--out <path>] [--days <N>] [--sensors <1..30>] [--interval-s <sec>] [--hours-per-day <1..24>] [--benchmark]"
        );
        return;
    }

    let out_str = parse_arg(&args, "--out", String::from("dist/synthetic-cor3hwlogger.db"));
    let days: i64 = parse_arg(&args, "--days", 365 * 3);
    let sensor_limit: usize = parse_arg(&args, "--sensors", 30_usize).clamp(1, 30);
    let interval_s: i64 = parse_arg(&args, "--interval-s", 30);
    let hours_per_day: i64 = parse_arg(&args, "--hours-per-day", 8).clamp(1, 24);
    let run_benchmark = has_flag(&args, "--benchmark");

    let out_path = PathBuf::from(&out_str);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).expect("failed creating parent directory");
        }
    }
    let _ = std::fs::remove_file(&out_path);
    let _ = std::fs::remove_file(out_path.with_extension("db-wal"));
    let _ = std::fs::remove_file(out_path.with_extension("db-shm"));

    let sensors = catalog_30_sensors()
        .into_iter()
        .take(sensor_limit)
        .collect::<Vec<_>>();

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let start_ms = now_ms - days * 86_400_000;
    let step_ms = interval_s * 1000;

    let ticks_per_day = (hours_per_day * 3600) / interval_s;
    let total_rows_est = (days as u64) * (ticks_per_day as u64) * (sensors.len() as u64);

    println!(
        "Generating synthetic DB at '{}': span={} days, sensors={}, interval={}s, activeHours/day={}, estRows={}",
        out_path.display(),
        days,
        sensors.len(),
        interval_s,
        hours_per_day,
        total_rows_est
    );

    let t0 = Instant::now();
    let mut conn = Connection::open(&out_path).expect("failed opening SQLite db");

    // Fast bulk-load PRAGMAs; switched to WAL at end
    conn.execute_batch(
        "PRAGMA journal_mode = OFF;
         PRAGMA synchronous = OFF;
         PRAGMA cache_size = -131072;
         PRAGMA temp_store = MEMORY;
         PRAGMA user_version = 1;

         CREATE TABLE sensor (
           id          INTEGER PRIMARY KEY,
           identifier  TEXT NOT NULL UNIQUE,
           hardware    TEXT NOT NULL,
           hw_type     TEXT NOT NULL,
           name        TEXT NOT NULL,
           kind        TEXT NOT NULL,
           unit        TEXT NOT NULL
         );

         CREATE TABLE sample (
           sensor_id   INTEGER NOT NULL REFERENCES sensor(id),
           ts          INTEGER NOT NULL,
           value       REAL    NOT NULL,
           PRIMARY KEY (sensor_id, ts)
         ) WITHOUT ROWID;",
    )
    .expect("failed initializing schema");

    for s in &sensors {
        conn.execute(
            "INSERT INTO sensor (id, identifier, hardware, hw_type, name, kind, unit)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7);",
            params![s.id, s.identifier, s.hardware, s.hw_type, s.name, s.kind, s.unit],
        )
        .expect("failed inserting sensor");
    }

    // Insert sensor-by-sensor in ascending (sensor_id, ts) order so B-tree insertions are 100% right-most append (O(1) page splits!)
    let mut total_inserted: u64 = 0;
    for s in &sensors {
        let tx = conn.transaction().expect("begin tx");
        {
            let mut stmt = tx
                .prepare("INSERT INTO sample (sensor_id, ts, value) VALUES (?1, ?2, ?3);")
                .expect("prepare sample");

            for day in 0..days {
                // Simulate cooler upgrade after half the multi-year history (~4.5°C lower temps!)
                let cooler_offset = if s.kind == "Temperature" && day > days / 2 {
                    -4.5
                } else {
                    0.0
                };
                // Seasonal ambient swing across year
                let seasonal = if s.kind == "Temperature" {
                    3.0 * ((day as f64 / 365.25) * std::f64::consts::TAU).sin()
                } else {
                    0.0
                };

                // Active evening PC session starting at +14h each day (leaving realistic off/sleep gaps)
                let day_start_ms = start_ms + day * 86_400_000 + 14 * 3_600_000;
                for tick in 0..ticks_per_day {
                    let ts = day_start_ms + tick * step_ms;
                    if ts > now_ms {
                        break;
                    }

                    // Gaming load wave during middle 40% of active hours
                    let frac = (tick as f64) / (ticks_per_day.max(1) as f64);
                    let in_game = frac > 0.35 && frac < 0.78;
                    let load_factor = if in_game {
                        0.72 + 0.25 * ((tick as f64) * 0.07).sin()
                    } else {
                        0.04 + 0.03 * ((tick as f64) * 0.03).cos().abs()
                    };

                    let noise = (fast_hash_f64((s.id as u64) * 1_000_003 ^ (ts as u64)) - 0.5) * 1.8;

                    // Occasional sharp spike every ~15 days so spike-preservation in 1y/all-time views is testable
                    let is_spike = day % 15 == 7 && tick == ticks_per_day / 2;
                    let val = if is_spike && s.spike_peak.is_some() {
                        s.spike_peak.unwrap()
                    } else if s.name == "Data Written" {
                        s.idle_base + (day as f64) * 18.5 + frac * 18.5
                    } else {
                        (s.idle_base + s.load_delta * load_factor + cooler_offset + seasonal + noise)
                            .max(0.0)
                    };

                    stmt.execute(params![s.id, ts, val]).expect("insert sample");
                    total_inserted += 1;
                }
            }
        }
        tx.commit().expect("commit sensor tx");
    }

    println!(
        "Inserted {} sample rows in {:.2}s. Building idx_sample_ts and enabling WAL...",
        total_inserted,
        t0.elapsed().as_secs_f64()
    );

    let id_list_json = format!(
        "[{}]",
        sensors
            .iter()
            .map(|s| format!("\"{}\"", s.identifier))
            .collect::<Vec<_>>()
            .join(",")
    );

    conn.execute_batch(
        "CREATE INDEX idx_sample_ts ON sample(ts);
         CREATE TABLE config_change (
           id          INTEGER PRIMARY KEY,
           ts          INTEGER NOT NULL,
           interval_s  INTEGER NOT NULL,
           sensors     TEXT NOT NULL
         );",
    )
    .expect("create idx_sample_ts and config_change");

    conn.execute(
        "INSERT INTO config_change (ts, interval_s, sensors) VALUES (?1, ?2, ?3);",
        params![start_ms + 14 * 3_600_000, interval_s, id_list_json],
    )
    .expect("insert initial config_change");

    let _ = conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");

    let size_mb = std::fs::metadata(&out_path)
        .map(|m| m.len() as f64 / (1024.0 * 1024.0))
        .unwrap_or(0.0);
    println!(
        "Done in {:.2}s • DB size: {:.1} MB",
        t0.elapsed().as_secs_f64(),
        size_mb
    );

    if run_benchmark {
        run_query_benchmark(&conn, start_ms, now_ms);
    }
}

fn run_query_benchmark(conn: &Connection, start_ms: i64, now_ms: i64) {
    println!("\n=== Multi-Year Read & Downsample Benchmark ===");

    let b0 = Instant::now();
    let (min_ts, max_ts): (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT (SELECT MIN(ts) FROM sample), (SELECT MAX(ts) FROM sample);",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    println!(
        "1. get_data_bounds: {:.2} ms (min={:?}, max={:?})",
        b0.elapsed().as_secs_f64() * 1000.0,
        min_ts,
        max_ts
    );

    for (label, from_ms) in [
        ("24 hours (GPU + CPU temp)", now_ms - 86_400_000),
        ("1 year (GPU + CPU temp)", now_ms - 365 * 86_400_000),
        ("All time / 3 years (GPU + CPU temp)", start_ms),
    ] {
        let q0 = Instant::now();
        let span = (now_ms - from_ms).max(1);
        let bucket_ms = ((span + 1399) / 1400).max(1000);
        let mut stmt = conn
            .prepare_cached(
                "SELECT ts, value FROM sample WHERE sensor_id = ?1 AND ts >= ?2 AND ts <= ?3 ORDER BY ts ASC;",
            )
            .unwrap();

        let mut max_gpu_temp = f64::NEG_INFINITY;
        let mut total_scanned = 0u64;
        let mut total_buckets = 0usize;

        for sid in [1_i64, 11_i64] {
            let mut rows = stmt.query(params![sid, from_ms, now_ms]).unwrap();
            let mut cur_b = -1_i64;
            let mut b_max = f64::NEG_INFINITY;
            while let Some(r) = rows.next().unwrap() {
                let ts: i64 = r.get(0).unwrap();
                let val: f64 = r.get(1).unwrap();
                total_scanned += 1;
                let b = (ts - from_ms) / bucket_ms;
                if b != cur_b {
                    if cur_b >= 0 {
                        total_buckets += 1;
                        if sid == 1 && b_max > max_gpu_temp {
                            max_gpu_temp = b_max;
                        }
                    }
                    cur_b = b;
                    b_max = val;
                } else if val > b_max {
                    b_max = val;
                }
            }
            if cur_b >= 0 {
                total_buckets += 1;
                if sid == 1 && b_max > max_gpu_temp {
                    max_gpu_temp = b_max;
                }
            }
        }

        println!(
            "2. {}: {:.1} ms (scanned {} rows -> {} buckets, max GPU spike preserved = {:.1} °C)",
            label,
            q0.elapsed().as_secs_f64() * 1000.0,
            total_scanned,
            total_buckets,
            max_gpu_temp
        );
    }
}
