using System.Reflection;

namespace Cor3HwLogger.Core;

public sealed class Cor3HwLoggerPaths
{
    public const string ServiceName = "Cor3HwLogger";
    public const string ServiceDisplayName = "Cor3HwLogger Hardware Telemetry Service";
    public const string ServiceDescription = "Passively records PC hardware sensors to local SQLite storage for the Cor3HwLogger dashboard.";

    public const string DefaultDataDir = @"C:\ProgramData\Cor3HwLogger";
    public const string DefaultProgramDir = @"C:\Program Files\Cor3HwLogger";
    public const string ExecutableFileName = "Cor3HwLogger.Service.exe";

    public string DataDir { get; }
    public string ProgramDir { get; }
    public string ExpectedBinaryPath => Path.Combine(ProgramDir, ExecutableFileName);
    public string DatabasePath => Path.Combine(DataDir, "cor3hwlogger.db");
    public string ConfigPath => Path.Combine(DataDir, "config.json");
    public string LivePath => Path.Combine(DataDir, "live.json");
    public string HeartbeatPath => Path.Combine(DataDir, "live.heartbeat");
    public string AvailableSensorsDumpPath => Path.Combine(DataDir, "available-sensors.json");
    public string LogsDir => Path.Combine(DataDir, "logs");

    public Cor3HwLoggerPaths(string? dataDir = null, string? programDir = null)
    {
        DataDir = string.IsNullOrWhiteSpace(dataDir) ? DefaultDataDir : Path.GetFullPath(dataDir);
        ProgramDir = string.IsNullOrWhiteSpace(programDir) ? DefaultProgramDir : Path.GetFullPath(programDir);
    }

    public static string GetServiceVersion()
    {
        var asm = Assembly.GetEntryAssembly() ?? typeof(Cor3HwLoggerPaths).Assembly;
        var infoVer = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(infoVer))
        {
            var plusIdx = infoVer.IndexOf('+');
            return plusIdx > 0 ? infoVer[..plusIdx] : infoVer;
        }
        return asm.GetName().Version?.ToString(3) ?? "0.1.0";
    }
}
