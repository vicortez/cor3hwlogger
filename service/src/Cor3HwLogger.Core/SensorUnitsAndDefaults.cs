using LibreHardwareMonitor.Hardware;

namespace Cor3HwLogger.Core;

public static class SensorUnitsAndDefaults
{
    public static string GetUnit(SensorType sensorType) => sensorType switch
    {
        SensorType.Voltage => "V",
        SensorType.Current => "A",
        SensorType.Power => "W",
        SensorType.Clock => "MHz",
        SensorType.Temperature => "°C",
        SensorType.Load => "%",
        SensorType.Frequency => "Hz",
        SensorType.Fan => "RPM",
        SensorType.Flow => "L/h",
        SensorType.Control => "%",
        SensorType.Level => "%",
        SensorType.Factor => "",
        SensorType.Data => "GB",
        SensorType.SmallData => "MB",
        SensorType.Throughput => "B/s",
        SensorType.TimeSpan => "s",
        SensorType.Timing => "ns",
        SensorType.Energy => "mWh",
        SensorType.Noise => "dBA",
        SensorType.Conductivity => "µS/cm",
        SensorType.Humidity => "%",
        _ => "",
    };

    /// <summary>
    /// Selects a curated default set (~25-40 sensors) covering GPU, CPU, Disks, Fans, and RAM
    /// per Section 1 and Section 4.1 of the architecture spec.
    /// </summary>
    public static bool IsRecommendedDefault(SensorReading sensor)
    {
        var hwType = sensor.HwType;
        var kind = sensor.Kind;
        var name = sensor.Name;

        // 1. GPU (NVIDIA / AMD / Intel)
        if (hwType is "GpuNvidia" or "GpuAmd" or "GpuIntel")
        {
            if (kind == "Temperature")
                return true; // Core, Hot Spot, Memory Junction

            if (kind == "Load")
            {
                return ContainsAny(name, "Core", "Memory") &&
                       !ContainsAny(name, "D3D");
            }

            if (kind == "Clock")
                return ContainsAny(name, "Core", "Memory", "Shader");

            if (kind == "Fan")
                return true;

            if (kind == "Control")
                return ContainsAny(name, "Fan");

            if (kind == "Power")
                return true; // GPU Package / GPU Board / GPU Core

            if (kind is "SmallData" or "Data")
                return string.Equals(name, "GPU Memory Used", StringComparison.OrdinalIgnoreCase) ||
                       string.Equals(name, "D3D Dedicated Memory Used", StringComparison.OrdinalIgnoreCase);

            return false;
        }

        // 2. CPU (AMD Ryzen / Intel)
        if (hwType == "Cpu")
        {
            if (kind == "Temperature")
            {
                // Include Tctl/Tdie, Package, CCDs, Core Average/Max; skip noisy per-thread temps
                if (ContainsAny(name, "Tctl", "Tdie", "Package", "CCD", "Average", "Max"))
                    return true;
                return !name.Contains('#', StringComparison.Ordinal);
            }

            if (kind == "Load")
                return string.Equals(name, "CPU Total", StringComparison.OrdinalIgnoreCase) ||
                       string.Equals(name, "CPU Core Max", StringComparison.OrdinalIgnoreCase);

            if (kind == "Clock")
            {
                // Per-core clocks (exclude Bus Speed)
                return !ContainsAny(name, "Bus");
            }

            if (kind == "Power")
            {
                return ContainsAny(name, "Package", "Cores", "SOC", "Total");
            }

            return false;
        }

        // 3. Storage / Disks
        if (hwType == "Storage")
        {
            if (kind == "Temperature")
                return true;

            if (kind == "Load")
                return ContainsAny(name, "Total Activity", "Activity");

            if (kind == "Throughput")
                return ContainsAny(name, "Read", "Write");

            if (kind == "Data")
                return ContainsAny(name, "Data Written", "Host Writes", "Total Bytes Written");

            return false;
        }

        // 4. Motherboard / SuperIO / Cooler / EmbeddedController fans & temps
        if (hwType is "Motherboard" or "SuperIO" or "Cooler" or "EmbeddedController")
        {
            if (kind == "Fan")
            {
                // Only auto-enable fan headers that actually report a live non-zero RPM (or if reading unknown)
                return sensor.Value is null or > 0;
            }

            if (kind == "Temperature")
            {
                return ContainsAny(name, "CPU", "System", "Motherboard", "Chipset", "VRM", "MOS");
            }

            return false;
        }

        // 5. System Memory (physical RAM only; exclude Virtual Memory pagefile)
        if (hwType == "Memory")
        {
            if (sensor.Identifier.StartsWith("/vram/", StringComparison.OrdinalIgnoreCase) ||
                sensor.Hardware.Contains("Virtual", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (kind == "Data")
                return string.Equals(name, "Memory Used", StringComparison.OrdinalIgnoreCase);

            if (kind == "Load")
                return string.Equals(name, "Memory", StringComparison.OrdinalIgnoreCase);

            return false;
        }

        return false;
    }

    public static IReadOnlyList<string> SelectDefaultIdentifiers(IEnumerable<SensorReading> availableSensors)
    {
        return availableSensors
            .Where(IsRecommendedDefault)
            .Select(s => s.Identifier)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(id => id, StringComparer.Ordinal)
            .ToList();
    }

    private static bool ContainsAny(string source, params string[] substrings)
    {
        foreach (var sub in substrings)
        {
            if (source.Contains(sub, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }
}
