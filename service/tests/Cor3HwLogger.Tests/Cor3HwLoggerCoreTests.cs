using System.Text.Json;
using Cor3HwLogger.Core;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging.Abstractions;

namespace Cor3HwLogger.Tests;

public sealed class Cor3HwLoggerCoreTests : IDisposable
{
    private readonly string _tempDir;
    private readonly Cor3HwLoggerPaths _paths;

    public Cor3HwLoggerCoreTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"cor3hwlogger-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
        _paths = new Cor3HwLoggerPaths(_tempDir, Path.Combine(_tempDir, "prog"));
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempDir))
            {
                Directory.Delete(_tempDir, recursive: true);
            }
        }
        catch
        {
            // Ignore cleanup locks in temp folder
        }
    }

    [Fact]
    public void ConfigValidator_AcceptsValidConfig_AndClampsInterval()
    {
        var json = """
        {
          "schemaVersion": 1,
          "sampleIntervalSeconds": 9999,
          "enabledSensors": [
            "/gpu-nvidia/0/temperature/0",
            "/amdcpu/0/temperature/2",
            "/gpu-nvidia/0/temperature/0"
          ],
          "unknownFutureField": "ignored"
        }
        """;

        var res = ConfigValidator.ValidateJson(json);
        Assert.True(res.IsValid);
        Assert.Equal(300, res.SampleIntervalSeconds);
        Assert.NotNull(res.EnabledSensors);
        Assert.Equal(2, res.EnabledSensors!.Count);

        var lowRes = ConfigValidator.ValidateJson("""{"sampleIntervalSeconds": -10}""");
        Assert.True(lowRes.IsValid);
        Assert.Equal(1, lowRes.SampleIntervalSeconds);
        Assert.Null(lowRes.EnabledSensors);
    }

    [Theory]
    [InlineData("""{"schemaVersion": 2}""")]
    [InlineData("""{"sampleIntervalSeconds": "five"}""")]
    [InlineData("""{"enabledSensors": "all"}""")]
    [InlineData("""{"enabledSensors": ["C:\\Windows\\System32\\cmd.exe"]}""")]
    [InlineData("""{"enabledSensors": ["/gpu-nvidia/../evil"]}""")]
    [InlineData("""{"enabledSensors": ["; calc.exe"]}""")]
    [InlineData("""{"enabledSensors": ["gpu/0/temp/0"]}""")]
    [InlineData("""not valid json {""")]
    [InlineData("""[1, 2, 3]""")]
    public void ConfigValidator_RejectsHostileOrMalformedInput(string hostileJson)
    {
        var res = ConfigValidator.ValidateJson(hostileJson);
        Assert.False(res.IsValid);
        Assert.NotNull(res.Error);
    }

    [Fact]
    public void ConfigValidator_RejectsOversizedFile()
    {
        var huge = new string(' ', ConfigValidator.MaxConfigBytes + 100);
        var res = ConfigValidator.ValidateJson(huge);
        Assert.False(res.IsValid);
    }

    [Fact]
    public void SqliteStore_CreatesV1Schema_SkipsNullReadings_AndPreservesHistory()
    {
        using (var store = new SqliteStore(_paths.DatabasePath))
        {
            var readings = new[]
            {
                new SensorReading("/gpu-nvidia/0/temperature/0", "NVIDIA GeForce RTX 3060", "GpuNvidia", null, "GPU Core", "Temperature", "°C", 64.5, 35.0, 71.0),
                new SensorReading("/amdcpu/0/temperature/2", "AMD Ryzen 5 5600X", "Cpu", null, "Core (Tctl/Tdie)", "Temperature", "°C", null, null, null),
                new SensorReading("/amdcpu/0/load/0", "AMD Ryzen 5 5600X", "Cpu", null, "CPU Total", "Load", "%", double.NaN, null, null),
            };

            var count = store.WriteSampleBatch(1_700_000_000_000L, readings);
            Assert.Equal(1, count);

            // Second tick with CPU temp available, then third tick with GPU disabled (only CPU passed)
            var readings2 = new[]
            {
                new SensorReading("/gpu-nvidia/0/temperature/0", "NVIDIA GeForce RTX 3060", "GpuNvidia", null, "GPU Core", "Temperature", "°C", 66.0, 35.0, 71.0),
                new SensorReading("/amdcpu/0/temperature/2", "AMD Ryzen 5 5600X", "Cpu", null, "Core (Tctl/Tdie)", "Temperature", "°C", 58.25, 40.0, 62.0),
            };
            Assert.Equal(2, store.WriteSampleBatch(1_700_000_005_000L, readings2));

            var readings3 = new[]
            {
                new SensorReading("/amdcpu/0/temperature/2", "AMD Ryzen 5 5600X", "Cpu", null, "Core (Tctl/Tdie)", "Temperature", "°C", 59.0, 40.0, 62.0),
            };
            Assert.Equal(1, store.WriteSampleBatch(1_700_000_010_000L, readings3));
        }

        // Verify schema user_version and rows read-only after store closes
        using var roConn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _paths.DatabasePath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
        }.ToString());
        roConn.Open();

        using var verCmd = roConn.CreateCommand();
        verCmd.CommandText = "PRAGMA user_version;";
        Assert.Equal(1L, Convert.ToInt64(verCmd.ExecuteScalar()));

        using var countCmd = roConn.CreateCommand();
        countCmd.CommandText = "SELECT COUNT(*) FROM sample;";
        Assert.Equal(4L, Convert.ToInt64(countCmd.ExecuteScalar()));

        // Disabled/NaN sensor (/amdcpu/0/load/0) was never written so it does not clutter sensor table
        using var sensorCountCmd = roConn.CreateCommand();
        sensorCountCmd.CommandText = "SELECT COUNT(*) FROM sensor;";
        Assert.Equal(2L, Convert.ToInt64(sensorCountCmd.ExecuteScalar()));
    }

    [Fact]
    public void CollectorEngine_HotReloadsConfig_KeepsLastGoodOnMalformed_AndHandlesHeartbeatAndResume()
    {
        var fakeHw = new FakeHardwareReader();
        using var store = new SqliteStore(_paths.DatabasePath);
        using var engine = new CollectorEngine(_paths, fakeHw, store, NullLogger.Instance);

        // Tick 1: No config.json -> selects recommended defaults (GPU temp + CPU temp, NOT voltage)
        var t1 = 1_700_000_000_000L;
        var snap1 = engine.ExecuteSingleTick(t1);
        Assert.True(File.Exists(_paths.AvailableSensorsDumpPath));
        Assert.True(File.Exists(_paths.LivePath));
        Assert.True(snap1.EffectiveConfig.UsingDefaultSensors);
        Assert.Equal(5, snap1.EffectiveConfig.SampleIntervalSeconds);
        Assert.Contains("/gpu-nvidia/0/temperature/0", snap1.EffectiveConfig.EnabledSensors);
        Assert.Contains("/amdcpu/0/temperature/2", snap1.EffectiveConfig.EnabledSensors);
        Assert.DoesNotContain("/lpc/nct6798d/voltage/0", snap1.EffectiveConfig.EnabledSensors);
        Assert.False(snap1.LiveModeActive);

        // Touch heartbeat -> live mode becomes active
        File.WriteAllText(_paths.HeartbeatPath, "ping");
        File.SetLastWriteTimeUtc(_paths.HeartbeatPath, DateTimeOffset.FromUnixTimeMilliseconds(t1 + 500).UtcDateTime);
        var snapLive = engine.ExecuteSingleTick(t1 + 1000, writeDbSample: false);
        Assert.True(snapLive.LiveModeActive);

        // Hot-reload valid config.json enabling ONLY GPU temperature at 10s interval
        File.WriteAllText(_paths.ConfigPath, """
        {
          "schemaVersion": 1,
          "sampleIntervalSeconds": 10,
          "enabledSensors": ["/gpu-nvidia/0/temperature/0"]
        }
        """);

        var snap2 = engine.ExecuteSingleTick(t1 + 10_000);
        Assert.False(snap2.EffectiveConfig.UsingDefaultSensors);
        Assert.Equal(10, snap2.EffectiveConfig.SampleIntervalSeconds);
        Assert.Single(snap2.EffectiveConfig.EnabledSensors);
        Assert.Null(snap2.EffectiveConfig.LastConfigError);

        // Write hostile/corrupted config.json -> service MUST keep last good config (10s, 1 sensor)
        File.WriteAllText(_paths.ConfigPath, """{"enabledSensors": ["../../Windows/cmd.exe"]}""");
        var snap3 = engine.ExecuteSingleTick(t1 + 20_000);
        Assert.Equal(10, snap3.EffectiveConfig.SampleIntervalSeconds);
        Assert.Single(snap3.EffectiveConfig.EnabledSensors);
        Assert.Equal("/gpu-nvidia/0/temperature/0", snap3.EffectiveConfig.EnabledSensors[0]);
        Assert.NotNull(snap3.EffectiveConfig.LastConfigError);

        // Verify config_change audit table recorded initial default config + the 1 valid update (2 rows total)
        using var roConn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _paths.DatabasePath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
        }.ToString());
        roConn.Open();
        using var ccCmd = roConn.CreateCommand();
        ccCmd.CommandText = "SELECT COUNT(*) FROM config_change;";
        Assert.Equal(2L, Convert.ToInt64(ccCmd.ExecuteScalar()));

        // Verify resume re-enumeration triggers hardware re-enumeration on next tick
        engine.NotifyResumeFromSleep();
        engine.ExecuteSingleTick(t1 + 25_000, writeDbSample: false);
        Assert.Equal(1, fakeHw.ReenumerateCalls);
        var liveFromDisk = JsonSerializer.Deserialize<LiveSnapshot>(File.ReadAllText(_paths.LivePath));
        Assert.NotNull(liveFromDisk);
        Assert.Equal(3, liveFromDisk!.Sensors.Count);
    }

    [Fact]
    public void LhmHardwareReader_DisambiguatesDuplicateIdentifiers_AndNullsBogusCpuZerosWithoutRing0()
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var id1 = LhmHardwareReader.DisambiguateIdentifier("/gpu-nvidia/0/load/3", "GPU Bus", seen);
        var id2 = LhmHardwareReader.DisambiguateIdentifier("/gpu-nvidia/0/load/3", "GPU Memory", seen);

        Assert.Equal("/gpu-nvidia/0/load/3", id1);
        Assert.Equal("/gpu-nvidia/0/load/3-gpu-memory", id2);
        Assert.True(ConfigValidator.IsValidSensorIdentifier(id2));

        // Without ring-0 access, CPU 0°C / 0W / 1.55V VID become null, while CPU load & GPU 0 RPM remain valid
        Assert.Null(LhmHardwareReader.SanitizeReading(
            LibreHardwareMonitor.Hardware.HardwareType.Cpu,
            LibreHardwareMonitor.Hardware.SensorType.Temperature,
            0f,
            ring0Available: false
        ));
        Assert.Equal(14.5, LhmHardwareReader.SanitizeReading(
            LibreHardwareMonitor.Hardware.HardwareType.Cpu,
            LibreHardwareMonitor.Hardware.SensorType.Load,
            14.5f,
            ring0Available: false
        ));
        Assert.Equal(0.0, LhmHardwareReader.SanitizeReading(
            LibreHardwareMonitor.Hardware.HardwareType.GpuNvidia,
            LibreHardwareMonitor.Hardware.SensorType.Fan,
            0f,
            ring0Available: false
        ));

        // Virtual Memory is excluded from recommended defaults while Total Memory is included
        var vram = new SensorReading("/vram/data/2", "Virtual Memory", "Memory", null, "Memory Used", "Data", "GB", 18.0, null, null);
        var ram = new SensorReading("/ram/data/0", "Total Memory", "Memory", null, "Memory Used", "Data", "GB", 15.0, null, null);
        Assert.False(SensorUnitsAndDefaults.IsRecommendedDefault(vram));
        Assert.True(SensorUnitsAndDefaults.IsRecommendedDefault(ram));
    }

    private sealed class FakeHardwareReader : IHardwareReader
    {
        public int ReenumerateCalls { get; private set; }

        public void Open() { }

        public void Reenumerate() => ReenumerateCalls++;

        public IReadOnlyList<SensorReading> ReadAll() => new[]
        {
            new SensorReading("/gpu-nvidia/0/temperature/0", "NVIDIA GeForce RTX 3060", "GpuNvidia", null, "GPU Core", "Temperature", "°C", 61.5, 34.0, 68.0),
            new SensorReading("/amdcpu/0/temperature/2", "AMD Ryzen 7 5800X", "Cpu", null, "Core (Tctl/Tdie)", "Temperature", "°C", 55.0, 38.0, 72.0),
            new SensorReading("/lpc/nct6798d/voltage/0", "Nuvoton NCT6798D", "SuperIO", "ASUS B550", "Vcore", "Voltage", "V", 1.12, 0.95, 1.35),
        };

        public DriverStatusInfo GetDriverStatus() => new()
        {
            Kind = "PawnIO",
            DriverPresent = true,
            DriverRunning = true,
            Detail = "Fake PawnIO OK",
        };

        public void Dispose() { }
    }
}
