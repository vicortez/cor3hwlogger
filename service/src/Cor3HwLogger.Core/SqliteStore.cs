using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Cor3HwLogger.Core;

public sealed class SqliteStore : IDisposable
{
    private readonly string _dbPath;
    private readonly SqliteConnection _connection;
    private readonly object _sync = new();
    private readonly Dictionary<string, CachedSensor> _sensorCache = new(StringComparer.Ordinal);
    private int _batchesSinceCheckpoint;
    private bool _disposed;

    private sealed record CachedSensor(
        long Id,
        string Hardware,
        string HwType,
        string Name,
        string Kind,
        string Unit
    );

    public SqliteStore(string dbPath)
    {
        _dbPath = Path.GetFullPath(dbPath);
        var dir = Path.GetDirectoryName(_dbPath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
        };

        _connection = new SqliteConnection(builder.ToString());
        _connection.Open();

        InitializePragmasAndMigrations();
        LoadSensorCache();
    }

    private void InitializePragmasAndMigrations()
    {
        using (var pragmaCmd = _connection.CreateCommand())
        {
            pragmaCmd.CommandText = """
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA foreign_keys = ON;
                PRAGMA busy_timeout = 5000;
                """;
            pragmaCmd.ExecuteNonQuery();
        }

        int userVersion;
        using (var verCmd = _connection.CreateCommand())
        {
            verCmd.CommandText = "PRAGMA user_version;";
            userVersion = Convert.ToInt32(verCmd.ExecuteScalar());
        }

        if (userVersion < 1)
        {
            using var tx = _connection.BeginTransaction();
            using var migCmd = _connection.CreateCommand();
            migCmd.Transaction = tx;
            migCmd.CommandText = """
                CREATE TABLE IF NOT EXISTS sensor (
                  id          INTEGER PRIMARY KEY,
                  identifier  TEXT NOT NULL UNIQUE,
                  hardware    TEXT NOT NULL,
                  hw_type     TEXT NOT NULL,
                  name        TEXT NOT NULL,
                  kind        TEXT NOT NULL,
                  unit        TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sample (
                  sensor_id   INTEGER NOT NULL REFERENCES sensor(id),
                  ts          INTEGER NOT NULL,
                  value       REAL    NOT NULL,
                  PRIMARY KEY (sensor_id, ts)
                ) WITHOUT ROWID;

                CREATE INDEX IF NOT EXISTS idx_sample_ts ON sample(ts);

                CREATE TABLE IF NOT EXISTS config_change (
                  id          INTEGER PRIMARY KEY,
                  ts          INTEGER NOT NULL,
                  interval_s  INTEGER NOT NULL,
                  sensors     TEXT NOT NULL
                );

                PRAGMA user_version = 1;
                """;
            migCmd.ExecuteNonQuery();
            tx.Commit();
        }
    }

    private void LoadSensorCache()
    {
        using var cmd = _connection.CreateCommand();
        cmd.CommandText = "SELECT id, identifier, hardware, hw_type, name, kind, unit FROM sensor;";
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var id = reader.GetInt64(0);
            var identifier = reader.GetString(1);
            _sensorCache[identifier] = new CachedSensor(
                id,
                reader.GetString(2),
                reader.GetString(3),
                reader.GetString(4),
                reader.GetString(5),
                reader.GetString(6)
            );
        }
    }

    public int WriteSampleBatch(long timestampMs, IEnumerable<SensorReading> enabledReadings)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);

            var validReadings = enabledReadings
                .Where(r => r.Value.HasValue && double.IsFinite(r.Value.Value))
                .ToList();

            using var tx = _connection.BeginTransaction();

            using var sampleCmd = _connection.CreateCommand();
            sampleCmd.Transaction = tx;
            sampleCmd.CommandText = "INSERT OR REPLACE INTO sample (sensor_id, ts, value) VALUES ($sid, $ts, $val);";
            var pSid = sampleCmd.Parameters.Add("$sid", SqliteType.Integer);
            var pTs = sampleCmd.Parameters.Add("$ts", SqliteType.Integer);
            var pVal = sampleCmd.Parameters.Add("$val", SqliteType.Real);
            pTs.Value = timestampMs;

            var written = 0;
            foreach (var reading in validReadings)
            {
                var sensorId = EnsureSensorRowLocked(tx, reading);
                pSid.Value = sensorId;
                pVal.Value = reading.Value!.Value;
                sampleCmd.ExecuteNonQuery();
                written++;
            }

            tx.Commit();

            _batchesSinceCheckpoint++;
            if (_batchesSinceCheckpoint >= 60)
            {
                _batchesSinceCheckpoint = 0;
                TryPassiveCheckpointLocked();
            }

            return written;
        }
    }

    public void EnsureEnabledSensorsRegistered(IEnumerable<SensorReading> enabledReadings)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            using var tx = _connection.BeginTransaction();
            foreach (var reading in enabledReadings)
            {
                EnsureSensorRowLocked(tx, reading);
            }
            tx.Commit();
        }
    }

    private long EnsureSensorRowLocked(SqliteTransaction tx, SensorReading reading)
    {
        if (_sensorCache.TryGetValue(reading.Identifier, out var cached))
        {
            if (cached.Hardware != reading.Hardware ||
                cached.HwType != reading.HwType ||
                cached.Name != reading.Name ||
                cached.Kind != reading.Kind ||
                cached.Unit != reading.Unit)
            {
                using var updateCmd = _connection.CreateCommand();
                updateCmd.Transaction = tx;
                updateCmd.CommandText = """
                    UPDATE sensor
                    SET hardware = $hw, hw_type = $hwt, name = $name, kind = $kind, unit = $unit
                    WHERE id = $id;
                    """;
                updateCmd.Parameters.AddWithValue("$hw", reading.Hardware);
                updateCmd.Parameters.AddWithValue("$hwt", reading.HwType);
                updateCmd.Parameters.AddWithValue("$name", reading.Name);
                updateCmd.Parameters.AddWithValue("$kind", reading.Kind);
                updateCmd.Parameters.AddWithValue("$unit", reading.Unit);
                updateCmd.Parameters.AddWithValue("$id", cached.Id);
                updateCmd.ExecuteNonQuery();

                _sensorCache[reading.Identifier] = new CachedSensor(
                    cached.Id,
                    reading.Hardware,
                    reading.HwType,
                    reading.Name,
                    reading.Kind,
                    reading.Unit
                );
            }
            return cached.Id;
        }

        using var insertCmd = _connection.CreateCommand();
        insertCmd.Transaction = tx;
        insertCmd.CommandText = """
            INSERT INTO sensor (identifier, hardware, hw_type, name, kind, unit)
            VALUES ($identifier, $hw, $hwt, $name, $kind, $unit)
            RETURNING id;
            """;
        insertCmd.Parameters.AddWithValue("$identifier", reading.Identifier);
        insertCmd.Parameters.AddWithValue("$hw", reading.Hardware);
        insertCmd.Parameters.AddWithValue("$hwt", reading.HwType);
        insertCmd.Parameters.AddWithValue("$name", reading.Name);
        insertCmd.Parameters.AddWithValue("$kind", reading.Kind);
        insertCmd.Parameters.AddWithValue("$unit", reading.Unit);

        var newId = Convert.ToInt64(insertCmd.ExecuteScalar());
        _sensorCache[reading.Identifier] = new CachedSensor(
            newId,
            reading.Hardware,
            reading.HwType,
            reading.Name,
            reading.Kind,
            reading.Unit
        );
        return newId;
    }

    public void RecordConfigChange(long timestampMs, int intervalSeconds, IReadOnlyList<string> enabledSensors)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var json = JsonSerializer.Serialize(enabledSensors);
            using var cmd = _connection.CreateCommand();
            cmd.CommandText = """
                INSERT INTO config_change (ts, interval_s, sensors)
                VALUES ($ts, $interval, $sensors);
                """;
            cmd.Parameters.AddWithValue("$ts", timestampMs);
            cmd.Parameters.AddWithValue("$interval", intervalSeconds);
            cmd.Parameters.AddWithValue("$sensors", json);
            cmd.ExecuteNonQuery();
        }
    }

    public (int IntervalSeconds, List<string> Sensors)? TryGetLatestConfigChange()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            using var cmd = _connection.CreateCommand();
            cmd.CommandText = "SELECT interval_s, sensors FROM config_change ORDER BY id DESC LIMIT 1;";
            using var reader = cmd.ExecuteReader();
            if (!reader.Read())
            {
                return null;
            }
            var interval = reader.GetInt32(0);
            var sensorsJson = reader.GetString(1);
            var sensors = JsonSerializer.Deserialize<List<string>>(sensorsJson) ?? new List<string>();
            return (interval, sensors);
        }
    }

    private void TryPassiveCheckpointLocked()
    {
        try
        {
            using var cmd = _connection.CreateCommand();
            cmd.CommandText = "PRAGMA wal_checkpoint(PASSIVE);";
            cmd.ExecuteNonQuery();
        }
        catch
        {
            // Ignore transient reader lock during passive checkpoint
        }
    }

    public static DatabaseHealthInfo InspectHealth(string dbPath)
    {
        if (!File.Exists(dbPath))
        {
            return new DatabaseHealthInfo
            {
                Exists = false,
                WritableByCurrentProcess = false,
                SizeBytes = 0,
            };
        }

        long totalSize = new FileInfo(dbPath).Length;
        var walPath = dbPath + "-wal";
        if (File.Exists(walPath))
        {
            totalSize += new FileInfo(walPath).Length;
        }

        long? firstSampleMs = null;
        long? lastSampleMs = null;

        // Read bounds using read-only mode (fallback to immutable URI if directory lacks shm write permission while stopped)
        foreach (var connStr in new[]
        {
            new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString(),
            $"Data Source=file:{dbPath.Replace('\\', '/')}?mode=ro&immutable=1;Pooling=False"
        })
        {
            try
            {
                using var conn = new SqliteConnection(connStr);
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT MIN(ts), MAX(ts) FROM sample;";
                using var reader = cmd.ExecuteReader();
                if (reader.Read())
                {
                    if (!reader.IsDBNull(0)) firstSampleMs = reader.GetInt64(0);
                    if (!reader.IsDBNull(1)) lastSampleMs = reader.GetInt64(1);
                }
                break;
            }
            catch
            {
                // Try immutable fallback
            }
        }

        var writable = false;
        try
        {
            using var fs = new FileStream(dbPath, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite);
            writable = true;
        }
        catch
        {
            writable = false;
        }

        return new DatabaseHealthInfo
        {
            Exists = true,
            WritableByCurrentProcess = writable,
            SizeBytes = totalSize,
            FirstSampleMs = firstSampleMs,
            LastSampleMs = lastSampleMs,
        };
    }

    public void Dispose()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                using var cmd = _connection.CreateCommand();
                cmd.CommandText = "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;";
                cmd.ExecuteNonQuery();
            }
            catch
            {
                // Ignore if a reader still holds a WAL snapshot open
            }
            _connection.Close();
            _connection.Dispose();
        }
    }
}
