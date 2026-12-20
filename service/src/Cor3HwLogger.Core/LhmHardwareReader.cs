using System.ServiceProcess;
using System.Text.RegularExpressions;
using LibreHardwareMonitor.Hardware;
using LibreHardwareMonitor.PawnIo;
using Microsoft.Extensions.Logging;

namespace Cor3HwLogger.Core;

public sealed partial class LhmHardwareReader : IHardwareReader
{
    private readonly ILogger _logger;
    private readonly object _sync = new();
    private Computer? _computer;
    private bool _disposed;

    [GeneratedRegex(@"[^a-zA-Z0-9._-]+", RegexOptions.CultureInvariant)]
    private static partial Regex NonSlugChars();

    public LhmHardwareReader(ILogger logger)
    {
        _logger = logger;
    }

    public void Open()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_computer is not null)
            {
                return;
            }

            _computer = CreateComputer();
            _computer.Open();
        }
    }

    public void Reenumerate()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _logger.LogInformation("Re-enumerating hardware sensors...");
            try
            {
                _computer?.Close();
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Error while closing LibreHardwareMonitor Computer during re-enumeration.");
            }

            _computer = CreateComputer();
            _computer.Open();
        }
    }

    private static Computer CreateComputer() => new()
    {
        IsCpuEnabled = true,
        IsGpuEnabled = true,
        IsStorageEnabled = true,
        IsMotherboardEnabled = true,
        IsControllerEnabled = true,
        IsMemoryEnabled = true,
    };

    public IReadOnlyList<SensorReading> ReadAll()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_computer is null)
            {
                Open();
            }

            var driverStatus = QueryStaticDriverStatus();
            var ring0Available = driverStatus.DriverPresent &&
                                 driverStatus.DriverRunning &&
                                 ServiceAdministration.IsCurrentProcessElevated();

            var results = new List<SensorReading>(128);
            var seenIdentifiers = new HashSet<string>(StringComparer.Ordinal);

            foreach (var hw in _computer!.Hardware)
            {
                CollectHardwareRecursive(hw, parentHardwareName: null, ring0Available, seenIdentifiers, results);
            }
            return results;
        }
    }

    private void CollectHardwareRecursive(
        IHardware hardware,
        string? parentHardwareName,
        bool ring0Available,
        HashSet<string> seenIdentifiers,
        List<SensorReading> results)
    {
        try
        {
            hardware.Update();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(
                ex,
                "Failed to update hardware {HardwareName} ({HardwareType}). Skipping update for this item.",
                hardware.Name,
                hardware.HardwareType
            );
        }

        try
        {
            var effectiveHardwareLabel = parentHardwareName is not null &&
                                         hardware.HardwareType == HardwareType.SuperIO
                ? $"{parentHardwareName} ({hardware.Name})"
                : hardware.Name;

            foreach (var sensor in hardware.Sensors)
            {
                try
                {
                    var identifier = DisambiguateIdentifier(
                        sensor.Identifier.ToString(),
                        sensor.Name,
                        seenIdentifiers
                    );

                    var val = SanitizeReading(hardware.HardwareType, sensor.SensorType, sensor.Value, ring0Available);
                    var min = SanitizeReading(hardware.HardwareType, sensor.SensorType, sensor.Min, ring0Available);
                    var max = SanitizeReading(hardware.HardwareType, sensor.SensorType, sensor.Max, ring0Available);

                    results.Add(new SensorReading(
                        Identifier: identifier,
                        Hardware: effectiveHardwareLabel,
                        HwType: hardware.HardwareType.ToString(),
                        ParentHardware: parentHardwareName,
                        Name: sensor.Name,
                        Kind: sensor.SensorType.ToString(),
                        Unit: SensorUnitsAndDefaults.GetUnit(sensor.SensorType),
                        Value: val,
                        Min: min,
                        Max: max
                    ));
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "Error reading sensor {SensorName} on {HardwareName}.", sensor.Name, hardware.Name);
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed enumerating sensors on {HardwareName}.", hardware.Name);
        }

        IHardware[] subItems;
        try
        {
            subItems = hardware.SubHardware;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed reading sub-hardware of {HardwareName}.", hardware.Name);
            return;
        }

        foreach (var sub in subItems)
        {
            CollectHardwareRecursive(sub, hardware.Name, ring0Available, seenIdentifiers, results);
        }
    }

    public static string DisambiguateIdentifier(
        string rawIdentifier,
        string sensorName,
        HashSet<string> seenIdentifiers)
    {
        if (seenIdentifiers.Add(rawIdentifier))
        {
            return rawIdentifier;
        }

        var slug = NonSlugChars().Replace(sensorName.ToLowerInvariant(), "-").Trim('-');
        if (string.IsNullOrEmpty(slug))
        {
            slug = "alt";
        }

        var candidate = $"{rawIdentifier}-{slug}";
        var suffix = 2;
        while (!seenIdentifiers.Add(candidate))
        {
            candidate = $"{rawIdentifier}-{slug}-{suffix++}";
        }
        return candidate;
    }

    public static double? SanitizeReading(
        HardwareType hardwareType,
        SensorType sensorType,
        float? raw,
        bool ring0Available)
    {
        if (!raw.HasValue) return null;
        var d = (double)raw.Value;
        if (!double.IsFinite(d)) return null;

        // Without ring-0 driver access (PawnIO + elevation), LibreHardwareMonitor's AMD/Intel CPU
        // MSR/SMU readers return raw 0 registers (producing 0 °C, 0 W, 0 MHz, and 1.55 V VID).
        // Treat those uninitialized ring-0 readings as null so bogus zeros are never logged to SQLite.
        if (hardwareType == HardwareType.Cpu && !ring0Available)
        {
            if (sensorType is SensorType.Temperature or SensorType.Power or SensorType.Clock or SensorType.Voltage)
            {
                return null;
            }
        }

        // Guard against impossible 0 °C / 0 MHz hardware glitches even when driver is active
        if (sensorType == SensorType.Clock && d <= 0.0)
        {
            return null;
        }

        return Math.Round(d, 4);
    }

    public DriverStatusInfo GetDriverStatus()
    {
        return QueryStaticDriverStatus();
    }

    public static DriverStatusInfo QueryStaticDriverStatus()
    {
        var pawnInstalled = false;
        string? pawnVersion = null;
        try
        {
            pawnInstalled = PawnIo.IsInstalled;
            pawnVersion = PawnIo.Version?.ToString();
        }
        catch
        {
            // Ignore reflection/registry errors
        }

        var serviceExists = false;
        var serviceRunning = false;
        try
        {
            using var sc = new ServiceController("PawnIO");
            var status = sc.Status;
            serviceExists = true;
            serviceRunning = status == ServiceControllerStatus.Running;
        }
        catch
        {
            serviceExists = false;
            serviceRunning = false;
        }

        var present = pawnInstalled || serviceExists;
        string detail;
        if (present && serviceRunning)
        {
            detail = string.IsNullOrWhiteSpace(pawnVersion)
                ? "PawnIO kernel driver installed and running."
                : $"PawnIO kernel driver v{pawnVersion} installed and running.";
        }
        else if (present)
        {
            detail = "PawnIO driver is installed, but the PawnIO service is not currently running.";
        }
        else
        {
            detail = "PawnIO kernel driver is not installed. GPU, disk, memory, and OS CPU load sensors still work, but AMD CPU thermal/power and motherboard Super I/O fan sensors require PawnIO.";
        }

        return new DriverStatusInfo
        {
            Kind = "PawnIO",
            DriverPresent = present,
            DriverRunning = serviceRunning,
            Detail = detail,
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
                _computer?.Close();
            }
            catch
            {
                // Ignore cleanup exceptions
            }
            _computer = null;
        }
    }
}
