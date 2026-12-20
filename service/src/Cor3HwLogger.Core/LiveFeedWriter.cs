using System.Text.Json;

namespace Cor3HwLogger.Core;

public static class LiveFeedWriter
{
    public static readonly TimeSpan HeartbeatFreshnessWindow = TimeSpan.FromSeconds(15);

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
    };

    public static bool IsLiveModeActive(string heartbeatPath, DateTime utcNow)
    {
        try
        {
            if (!File.Exists(heartbeatPath))
            {
                return false;
            }

            var lastWriteUtc = File.GetLastWriteTimeUtc(heartbeatPath);
            var age = utcNow - lastWriteUtc;
            return age <= HeartbeatFreshnessWindow && age >= TimeSpan.FromMinutes(-5);
        }
        catch
        {
            return false;
        }
    }

    public static void WriteLiveAtomically(string livePath, LiveSnapshot snapshot)
    {
        var dir = Path.GetDirectoryName(livePath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var tmpPath = $"{livePath}.tmp.{Environment.ProcessId}";
        var bytes = JsonSerializer.SerializeToUtf8Bytes(snapshot, JsonOptions);

        using (var fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            fs.Write(bytes, 0, bytes.Length);
            fs.Flush(flushToDisk: false);
        }

        // Retry atomic replace in case the reader currently holds live.json open momentarily
        for (var attempt = 0; attempt < 5; attempt++)
        {
            try
            {
                File.Move(tmpPath, livePath, overwrite: true);
                return;
            }
            catch (IOException) when (attempt < 4)
            {
                Thread.Sleep(15 * (attempt + 1));
            }
            catch (UnauthorizedAccessException) when (attempt < 4)
            {
                Thread.Sleep(15 * (attempt + 1));
            }
        }
    }

    public static void WriteFirstRunAvailableSensorsIfMissing(
        string dumpPath,
        long timestampMs,
        DriverStatusInfo driverStatus,
        IReadOnlyList<SensorReading> readings)
    {
        var isElevatedNow = ServiceAdministration.IsCurrentProcessElevated();
        if (File.Exists(dumpPath))
        {
            // Upgrade the dump once if an earlier dump was captured unprivileged or before PawnIO was installed
            if (!isElevatedNow || !driverStatus.DriverRunning)
            {
                return;
            }
            try
            {
                using var existingDoc = JsonDocument.Parse(File.ReadAllBytes(dumpPath));
                var wasElevated = existingDoc.RootElement.TryGetProperty("isElevated", out var el) && el.GetBoolean();
                var hadDriver = existingDoc.RootElement.TryGetProperty("driverStatus", out var ds) &&
                                ds.TryGetProperty("driverRunning", out var dr) && dr.GetBoolean();
                if (wasElevated && hadDriver)
                {
                    return;
                }
            }
            catch
            {
                // Overwrite unreadable dump
            }
        }

        var dir = Path.GetDirectoryName(dumpPath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }

        var payload = new
        {
            generatedAtMs = timestampMs,
            machineName = Environment.MachineName,
            osVersion = Environment.OSVersion.ToString(),
            isElevated = ServiceAdministration.IsCurrentProcessElevated(),
            driverStatus,
            sensors = readings.Select(r => new
            {
                identifier = r.Identifier,
                hardware = r.Hardware,
                hwType = r.HwType,
                parentHardware = r.ParentHardware,
                name = r.Name,
                kind = r.Kind,
                unit = r.Unit,
                value = r.Value,
                recommendedDefault = SensorUnitsAndDefaults.IsRecommendedDefault(r),
            }).ToList()
        };

        var tmpPath = $"{dumpPath}.tmp.{Environment.ProcessId}";
        File.WriteAllBytes(tmpPath, JsonSerializer.SerializeToUtf8Bytes(payload, JsonOptions));
        File.Move(tmpPath, dumpPath, overwrite: true);
    }
}
