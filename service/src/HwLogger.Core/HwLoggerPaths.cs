using System.Reflection;

namespace HwLogger.Core;

public sealed class HwLoggerPaths
{
    public const string ServiceName = "HwLogger";
    public const string ServiceDisplayName = "HwLogger Hardware Telemetry Service";
    public const string ServiceDescription = "Passively records PC hardware sensors to local SQLite storage for the HwLogger dashboard.";

    public const string DefaultDataDir = @"C:\ProgramData\HwLogger";
    public const string DefaultProgramDir = @"C:\Program Files\HwLogger";
    public const string ExecutableFileName = "HwLogger.Service.exe";

    public string DataDir { get; }
    public string ProgramDir { get; }
    public string ExpectedBinaryPath => Path.Combine(ProgramDir, ExecutableFileName);
    public string DatabasePath => Path.Combine(DataDir, "hwlogger.db");
    public string ConfigPath => Path.Combine(DataDir, "config.json");
    public string LivePath => Path.Combine(DataDir, "live.json");
    public string HeartbeatPath => Path.Combine(DataDir, "live.heartbeat");
    public string AvailableSensorsDumpPath => Path.Combine(DataDir, "available-sensors.json");
    public string LogsDir => Path.Combine(DataDir, "logs");

    public HwLoggerPaths(string? dataDir = null, string? programDir = null)
    {
        DataDir = string.IsNullOrWhiteSpace(dataDir) ? DefaultDataDir : Path.GetFullPath(dataDir);
        ProgramDir = string.IsNullOrWhiteSpace(programDir) ? DefaultProgramDir : Path.GetFullPath(programDir);
    }

    public static string GetServiceVersion()
    {
        var asm = Assembly.GetEntryAssembly() ?? typeof(HwLoggerPaths).Assembly;
        var infoVer = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(infoVer))
        {
            var plusIdx = infoVer.IndexOf('+');
            return plusIdx > 0 ? infoVer[..plusIdx] : infoVer;
        }
        return asm.GetName().Version?.ToString(3) ?? "0.1.0";
    }
}
