-- Cor3HwLogger V1 Schema Migration (user_version = 1)
-- Owned and applied at startup by Cor3HwLogger.Service. Opened read-only by Cor3HwLogger.App.

PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS sensor (
  id          INTEGER PRIMARY KEY,
  identifier  TEXT NOT NULL UNIQUE,   -- LHM identifier, e.g. /gpu-nvidia/0/temperature/0
  hardware    TEXT NOT NULL,          -- "NVIDIA GeForce RTX 3060"
  hw_type     TEXT NOT NULL,          -- Cpu | GpuNvidia | Storage | Motherboard | ...
  name        TEXT NOT NULL,          -- "GPU Core"
  kind        TEXT NOT NULL,          -- Temperature | Load | Clock | Fan | Power | Data | Throughput | ...
  unit        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sample (
  sensor_id   INTEGER NOT NULL REFERENCES sensor(id),
  ts          INTEGER NOT NULL,       -- unix epoch milliseconds, UTC
  value       REAL    NOT NULL,
  PRIMARY KEY (sensor_id, ts)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_sample_ts ON sample(ts);

CREATE TABLE IF NOT EXISTS config_change (          -- audit trail of applied collection settings
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,       -- unix epoch ms, UTC
  interval_s  INTEGER NOT NULL,
  sensors     TEXT NOT NULL           -- JSON array of enabled identifiers
);
