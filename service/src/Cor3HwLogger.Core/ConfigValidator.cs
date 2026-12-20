using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Cor3HwLogger.Core;

/// <summary>
/// Validates config.json strictly as untrusted user-writable input.
/// Rejects oversized files, deeply nested payloads, invalid types, and any non-identifier strings.
/// </summary>
public static partial class ConfigValidator
{
    public const int CurrentSchemaVersion = 1;
    public const int DefaultIntervalSeconds = 5;
    public const int MinIntervalSeconds = 1;
    public const int MaxIntervalSeconds = 300;
    public const int MaxConfigBytes = 256 * 1024;
    public const int MaxEnabledSensors = 2048;
    public const int MaxIdentifierLength = 128;

    [GeneratedRegex(@"^/[a-zA-Z0-9._-]+(/[a-zA-Z0-9._-]+)+$", RegexOptions.CultureInvariant)]
    private static partial Regex SensorIdentifierPattern();

    public static bool IsValidSensorIdentifier(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length < 3 || value.Length > MaxIdentifierLength)
        {
            return false;
        }

        // Reject path traversal segments explicitly even though regex only permits safe tokens
        if (value.Contains("/../", StringComparison.Ordinal) ||
            value.EndsWith("/..", StringComparison.Ordinal) ||
            value.Contains("/./", StringComparison.Ordinal) ||
            value.EndsWith("/.", StringComparison.Ordinal))
        {
            return false;
        }

        return SensorIdentifierPattern().IsMatch(value);
    }

    public static ValidatedConfigResult ValidateFile(string configPath)
    {
        try
        {
            if (!File.Exists(configPath))
            {
                return new ValidatedConfigResult(true, DefaultIntervalSeconds, null, null);
            }

            // Brief retry if the app is mid-truncate while writing config.json
            byte[] bytes = Array.Empty<byte>();
            for (var attempt = 0; attempt < 3; attempt++)
            {
                var info = new FileInfo(configPath);
                if (info.Length > MaxConfigBytes)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        $"config.json exceeds maximum allowed size ({MaxConfigBytes} bytes)."
                    );
                }

                using var fs = new FileStream(
                    configPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite
                );
                if (fs.Length > MaxConfigBytes)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        $"config.json exceeds maximum allowed size ({MaxConfigBytes} bytes)."
                    );
                }

                bytes = new byte[fs.Length];
                var read = 0;
                while (read < bytes.Length)
                {
                    var n = fs.Read(bytes, read, bytes.Length - read);
                    if (n == 0) break;
                    read += n;
                }

                if (read > 0 || attempt == 2)
                {
                    if (read != bytes.Length)
                    {
                        Array.Resize(ref bytes, read);
                    }
                    break;
                }

                Thread.Sleep(40);
            }

            if (bytes.Length == 0)
            {
                return new ValidatedConfigResult(
                    false,
                    DefaultIntervalSeconds,
                    null,
                    "config.json is empty."
                );
            }

            return ValidateBytes(bytes);
        }
        catch (Exception ex)
        {
            return new ValidatedConfigResult(
                false,
                DefaultIntervalSeconds,
                null,
                $"Failed to read config.json: {ex.Message}"
            );
        }
    }

    public static ValidatedConfigResult ValidateJson(string json)
    {
        if (json is null)
        {
            return new ValidatedConfigResult(false, DefaultIntervalSeconds, null, "Config JSON is null.");
        }

        var byteCount = Encoding.UTF8.GetByteCount(json);
        if (byteCount > MaxConfigBytes)
        {
            return new ValidatedConfigResult(
                false,
                DefaultIntervalSeconds,
                null,
                $"config.json exceeds maximum allowed size ({MaxConfigBytes} bytes)."
            );
        }

        return ValidateBytes(Encoding.UTF8.GetBytes(json));
    }

    public static ValidatedConfigResult ValidateBytes(ReadOnlySpan<byte> utf8Json)
    {
        if (utf8Json.Length > MaxConfigBytes)
        {
            return new ValidatedConfigResult(
                false,
                DefaultIntervalSeconds,
                null,
                $"config.json exceeds maximum allowed size ({MaxConfigBytes} bytes)."
            );
        }

        // Strip UTF-8 BOM if present
        if (utf8Json.Length >= 3 && utf8Json[0] == 0xEF && utf8Json[1] == 0xBB && utf8Json[2] == 0xBF)
        {
            utf8Json = utf8Json[3..];
        }

        try
        {
            var docOptions = new JsonDocumentOptions
            {
                AllowTrailingCommas = true,
                CommentHandling = JsonCommentHandling.Skip,
                MaxDepth = 8,
            };

            using var doc = JsonDocument.Parse(utf8Json.ToArray(), docOptions);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return new ValidatedConfigResult(
                    false,
                    DefaultIntervalSeconds,
                    null,
                    "config.json root must be a JSON object."
                );
            }

            if (root.TryGetProperty("schemaVersion", out var versionProp))
            {
                if (versionProp.ValueKind != JsonValueKind.Number || !versionProp.TryGetInt32(out var version))
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        "schemaVersion must be an integer."
                    );
                }

                if (version != CurrentSchemaVersion)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        $"Unsupported schemaVersion {version}; expected {CurrentSchemaVersion}."
                    );
                }
            }

            var intervalSeconds = DefaultIntervalSeconds;
            if (root.TryGetProperty("sampleIntervalSeconds", out var intervalProp))
            {
                if (intervalProp.ValueKind != JsonValueKind.Number)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        "sampleIntervalSeconds must be a number."
                    );
                }

                if (intervalProp.TryGetInt64(out var rawInt))
                {
                    intervalSeconds = (int)Math.Clamp(rawInt, MinIntervalSeconds, MaxIntervalSeconds);
                }
                else if (intervalProp.TryGetDouble(out var rawDouble) && double.IsFinite(rawDouble))
                {
                    var rounded = (long)Math.Round(rawDouble);
                    intervalSeconds = (int)Math.Clamp(rounded, MinIntervalSeconds, MaxIntervalSeconds);
                }
                else
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        "sampleIntervalSeconds is out of numeric bounds."
                    );
                }
            }

            List<string>? enabledSensors = null;
            if (root.TryGetProperty("enabledSensors", out var sensorsProp) &&
                sensorsProp.ValueKind != JsonValueKind.Null)
            {
                if (sensorsProp.ValueKind != JsonValueKind.Array)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        "enabledSensors must be an array of sensor identifiers."
                    );
                }

                var count = sensorsProp.GetArrayLength();
                if (count > MaxEnabledSensors)
                {
                    return new ValidatedConfigResult(
                        false,
                        DefaultIntervalSeconds,
                        null,
                        $"enabledSensors exceeds maximum allowed count ({MaxEnabledSensors})."
                    );
                }

                enabledSensors = new List<string>(count);
                var seen = new HashSet<string>(StringComparer.Ordinal);
                var idx = 0;
                foreach (var item in sensorsProp.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String)
                    {
                        return new ValidatedConfigResult(
                            false,
                            DefaultIntervalSeconds,
                            null,
                            $"enabledSensors[{idx}] must be a string."
                        );
                    }

                    var id = item.GetString();
                    if (!IsValidSensorIdentifier(id))
                    {
                        return new ValidatedConfigResult(
                            false,
                            DefaultIntervalSeconds,
                            null,
                            $"enabledSensors[{idx}] is not a valid LibreHardwareMonitor sensor identifier."
                        );
                    }

                    if (seen.Add(id!))
                    {
                        enabledSensors.Add(id!);
                    }
                    idx++;
                }
            }

            return new ValidatedConfigResult(true, intervalSeconds, enabledSensors, null);
        }
        catch (JsonException ex)
        {
            return new ValidatedConfigResult(
                false,
                DefaultIntervalSeconds,
                null,
                $"Invalid JSON in config.json: {ex.Message}"
            );
        }
    }
}
