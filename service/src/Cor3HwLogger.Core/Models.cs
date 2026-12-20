using System.Text.Json.Serialization;

namespace Cor3HwLogger.Core;

public enum CliExitCode
{
    Ok = 0,
    GeneralError = 1,
    InvalidArguments = 2,
    ElevationRequired = 3,
    ServiceNotInstalled = 4,
    ServiceTimeoutOrScmError = 5,
    FileOrAclError = 6,
    DriverInstallError = 7,
}

public sealed record SensorReading(
    string Identifier,
    string Hardware,
    string HwType,
    string? ParentHardware,
    string Name,
    string Kind,
    string Unit,
    double? Value,
    double? Min,
    double? Max
);

public sealed record ValidatedConfigResult(
    bool IsValid,
    int SampleIntervalSeconds,
    IReadOnlyList<string>? EnabledSensors,
    string? Error
);

public sealed class AppConfigFile
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; set; } = 1;

    [JsonPropertyName("sampleIntervalSeconds")]
    public int SampleIntervalSeconds { get; set; } = ConfigValidator.DefaultIntervalSeconds;

    [JsonPropertyName("enabledSensors")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<string>? EnabledSensors { get; set; }
}

public sealed class DriverStatusInfo
{
    [JsonPropertyName("kind")]
    public string Kind { get; init; } = "PawnIO";

    [JsonPropertyName("driverPresent")]
    public bool DriverPresent { get; init; }

    [JsonPropertyName("driverRunning")]
    public bool DriverRunning { get; init; }

    [JsonPropertyName("detail")]
    public string Detail { get; init; } = string.Empty;
}

public sealed class EffectiveConfigInfo
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; init; } = 1;

    [JsonPropertyName("sampleIntervalSeconds")]
    public int SampleIntervalSeconds { get; init; }

    [JsonPropertyName("enabledSensors")]
    public IReadOnlyList<string> EnabledSensors { get; init; } = Array.Empty<string>();

    [JsonPropertyName("appliedAtMs")]
    public long AppliedAtMs { get; init; }

    [JsonPropertyName("usingDefaultSensors")]
    public bool UsingDefaultSensors { get; init; }

    [JsonPropertyName("configFileModifiedMs")]
    public long? ConfigFileModifiedMs { get; init; }

    [JsonPropertyName("lastConfigError")]
    public string? LastConfigError { get; init; }
}

public sealed class LiveSensorEntry
{
    [JsonPropertyName("identifier")]
    public string Identifier { get; init; } = string.Empty;

    [JsonPropertyName("hardware")]
    public string Hardware { get; init; } = string.Empty;

    [JsonPropertyName("hwType")]
    public string HwType { get; init; } = string.Empty;

    [JsonPropertyName("parentHardware")]
    public string? ParentHardware { get; init; }

    [JsonPropertyName("name")]
    public string Name { get; init; } = string.Empty;

    [JsonPropertyName("kind")]
    public string Kind { get; init; } = string.Empty;

    [JsonPropertyName("unit")]
    public string Unit { get; init; } = string.Empty;

    [JsonPropertyName("value")]
    public double? Value { get; init; }

    [JsonPropertyName("min")]
    public double? Min { get; init; }

    [JsonPropertyName("max")]
    public double? Max { get; init; }

    [JsonPropertyName("enabled")]
    public bool Enabled { get; init; }

    [JsonPropertyName("recommendedDefault")]
    public bool RecommendedDefault { get; init; }
}

public sealed class LiveSnapshot
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; init; } = 1;

    [JsonPropertyName("serviceVersion")]
    public string ServiceVersion { get; init; } = "0.1.0";

    [JsonPropertyName("timestampMs")]
    public long TimestampMs { get; init; }

    [JsonPropertyName("liveModeActive")]
    public bool LiveModeActive { get; init; }

    [JsonPropertyName("lastDbWriteMs")]
    public long? LastDbWriteMs { get; init; }

    [JsonPropertyName("driverStatus")]
    public DriverStatusInfo DriverStatus { get; init; } = new();

    [JsonPropertyName("effectiveConfig")]
    public EffectiveConfigInfo EffectiveConfig { get; init; } = new();

    [JsonPropertyName("sensors")]
    public IReadOnlyList<LiveSensorEntry> Sensors { get; init; } = Array.Empty<LiveSensorEntry>();
}

public sealed class DatabaseHealthInfo
{
    public bool Exists { get; init; }
    public bool WritableByCurrentProcess { get; init; }
    public long SizeBytes { get; init; }
    public long? FirstSampleMs { get; init; }
    public long? LastSampleMs { get; init; }
}

public sealed class ServiceStatusReport
{
    [JsonPropertyName("serviceName")]
    public string ServiceName { get; init; } = Cor3HwLoggerPaths.ServiceName;

    [JsonPropertyName("serviceVersion")]
    public string ServiceVersion { get; init; } = "0.1.0";

    [JsonPropertyName("installed")]
    public bool Installed { get; init; }

    [JsonPropertyName("state")]
    public string State { get; init; } = "NotInstalled";

    [JsonPropertyName("startType")]
    public string StartType { get; init; } = "Unknown";

    [JsonPropertyName("account")]
    public string Account { get; init; } = "Unknown";

    [JsonPropertyName("binaryPath")]
    public string? BinaryPath { get; init; }

    [JsonPropertyName("expectedBinaryPath")]
    public string ExpectedBinaryPath { get; init; } = string.Empty;

    [JsonPropertyName("binaryPathMatches")]
    public bool BinaryPathMatches { get; init; }

    [JsonPropertyName("recoveryConfigured")]
    public bool RecoveryConfigured { get; init; }

    [JsonPropertyName("userStartStopGranted")]
    public bool UserStartStopGranted { get; init; }

    [JsonPropertyName("driverKind")]
    public string DriverKind { get; init; } = "PawnIO";

    [JsonPropertyName("driverPresent")]
    public bool DriverPresent { get; init; }

    [JsonPropertyName("driverRunning")]
    public bool DriverRunning { get; init; }

    [JsonPropertyName("driverDetail")]
    public string DriverDetail { get; init; } = string.Empty;

    [JsonPropertyName("dataDir")]
    public string DataDir { get; init; } = string.Empty;

    [JsonPropertyName("aclsOk")]
    public bool AclsOk { get; init; }

    [JsonPropertyName("aclDetail")]
    public string AclDetail { get; init; } = string.Empty;

    [JsonPropertyName("databaseExists")]
    public bool DatabaseExists { get; init; }

    [JsonPropertyName("databaseWritable")]
    public bool DatabaseWritable { get; init; }

    [JsonPropertyName("databaseSizeBytes")]
    public long DatabaseSizeBytes { get; init; }

    [JsonPropertyName("firstSampleMs")]
    public long? FirstSampleMs { get; init; }

    [JsonPropertyName("lastSampleMs")]
    public long? LastSampleMs { get; init; }

    [JsonPropertyName("lastSampleAgeSeconds")]
    public double? LastSampleAgeSeconds { get; init; }

    [JsonPropertyName("sampleIntervalSeconds")]
    public int SampleIntervalSeconds { get; init; }

    [JsonPropertyName("dataFlowing")]
    public bool DataFlowing { get; init; }
}
