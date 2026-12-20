using System.Diagnostics;
using Microsoft.Extensions.Logging;

namespace Cor3HwLogger.Core;

public sealed class CollectorEngine : IDisposable
{
    private static readonly TimeSpan WallClockJumpThreshold = TimeSpan.FromSeconds(30);

    private readonly Cor3HwLoggerPaths _paths;
    private readonly IHardwareReader _hardware;
    private readonly SqliteStore _store;
    private readonly ILogger _logger;
    private readonly Action<LiveSnapshot, bool>? _onTick;
    private readonly SemaphoreSlim _wakeSignal = new(0, 1);

    private volatile bool _resumeRequested;
    private volatile bool _configCheckRequested = true;

    private int _effectiveIntervalSeconds = ConfigValidator.DefaultIntervalSeconds;
    private HashSet<string> _effectiveEnabledSet = new(StringComparer.Ordinal);
    private List<string> _effectiveEnabledList = new();
    private bool _usingDefaultSensors = true;
    private long _configAppliedAtMs;
    private long? _lastObservedConfigMtimeMs;
    private long? _lastObservedConfigSize;
    private string? _lastConfigError;
    private long? _lastDbWriteMs;
    private bool _initializedDefaults;

    public CollectorEngine(
        Cor3HwLoggerPaths paths,
        IHardwareReader hardware,
        SqliteStore store,
        ILogger logger,
        Action<LiveSnapshot, bool>? onTick = null)
    {
        _paths = paths;
        _hardware = hardware;
        _store = store;
        _logger = logger;
        _onTick = onTick;
    }

    public void NotifyResumeFromSleep()
    {
        _resumeRequested = true;
        SignalWake();
    }

    private void SignalWake()
    {
        if (_wakeSignal.CurrentCount == 0)
        {
            try
            {
                _wakeSignal.Release();
            }
            catch (SemaphoreFullException)
            {
                // Already signaled
            }
        }
    }

    public async Task RunAsync(CancellationToken stoppingToken)
    {
        Directory.CreateDirectory(_paths.DataDir);
        _hardware.Open();

        using var watcher = TryStartFileWatcher();

        var lastWallUtcMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var lastMonoTicks = Stopwatch.GetTimestamp();
        long nextSampleMonoMs = 0; // Immediate sample on startup

        while (!stoppingToken.IsCancellationRequested)
        {
            var nowUtc = DateTimeOffset.UtcNow;
            var nowUtcMs = nowUtc.ToUnixTimeMilliseconds();
            var nowMonoTicks = Stopwatch.GetTimestamp();
            var monoDeltaMs = (nowMonoTicks - lastMonoTicks) * 1000.0 / Stopwatch.Frequency;
            var wallDeltaMs = nowUtcMs - lastWallUtcMs;

            lastWallUtcMs = nowUtcMs;
            lastMonoTicks = nowMonoTicks;

            // Detect resume from sleep/hibernate via either OS power event or wall-clock jump vs monotonic clock
            if (_resumeRequested || (wallDeltaMs - monoDeltaMs) > WallClockJumpThreshold.TotalMilliseconds)
            {
                _resumeRequested = false;
                _logger.LogInformation(
                    "Detected system resume or clock jump (wallDelta={WallMs}ms, monoDelta={MonoMs:F0}ms). Re-enumerating hardware.",
                    wallDeltaMs,
                    monoDeltaMs
                );
                try
                {
                    _hardware.Reenumerate();
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Hardware re-enumeration after resume failed.");
                }
                nextSampleMonoMs = 0;
            }

            var readings = SafeReadAllSensors();
            var driverStatus = _hardware.GetDriverStatus();

            // Write first-run ground-truth dump if missing
            try
            {
                LiveFeedWriter.WriteFirstRunAvailableSensorsIfMissing(
                    _paths.AvailableSensorsDumpPath,
                    nowUtcMs,
                    driverStatus,
                    readings
                );
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Could not write available-sensors.json dump.");
            }

            // Reload config if startup or file changed
            EvaluateConfigIfNeeded(nowUtcMs, readings);

            var currentMonoMs = Environment.TickCount64;
            var dueForDbSample = currentMonoMs >= nextSampleMonoMs;
            if (dueForDbSample)
            {
                try
                {
                    var enabledReadings = readings
                        .Where(r => _effectiveEnabledSet.Contains(r.Identifier))
                        .ToList();

                    var written = _store.WriteSampleBatch(nowUtcMs, enabledReadings);
                    _lastDbWriteMs = nowUtcMs;
                    _logger.LogDebug(
                        "Recorded {WrittenCount}/{EnabledCount} enabled sensor samples (interval={Interval}s).",
                        written,
                        enabledReadings.Count,
                        _effectiveIntervalSeconds
                    );
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Failed writing sample batch to SQLite.");
                }

                nextSampleMonoMs = currentMonoMs + (_effectiveIntervalSeconds * 1000L);
            }

            var liveModeActive = LiveFeedWriter.IsLiveModeActive(_paths.HeartbeatPath, nowUtc.UtcDateTime);
            var snapshot = BuildLiveSnapshot(nowUtcMs, liveModeActive, driverStatus, readings);

            try
            {
                LiveFeedWriter.WriteLiveAtomically(_paths.LivePath, snapshot);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed updating live.json.");
            }

            _onTick?.Invoke(snapshot, dueForDbSample);

            // Compute sleep delay: 1s while live heartbeat is fresh, otherwise until next DB sample tick
            var afterWorkMonoMs = Environment.TickCount64;
            var msUntilDbSample = Math.Max(50L, nextSampleMonoMs - afterWorkMonoMs);
            var waitMs = liveModeActive
                ? (int)Math.Min(1000L, msUntilDbSample)
                : (int)Math.Min(msUntilDbSample, 60_000L);

            try
            {
                var signaled = await _wakeSignal.WaitAsync(waitMs, stoppingToken).ConfigureAwait(false);
                if (signaled)
                {
                    // Brief debounce so file writes settle
                    await Task.Delay(35, stoppingToken).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
        }
    }

    /// <summary>
    /// Executes a single collection cycle synchronously (useful for deterministic unit tests).
    /// </summary>
    public LiveSnapshot ExecuteSingleTick(long nowUtcMs, bool writeDbSample = true)
    {
        _hardware.Open();
        if (_resumeRequested)
        {
            _resumeRequested = false;
            _hardware.Reenumerate();
        }
        var readings = SafeReadAllSensors();
        var driverStatus = _hardware.GetDriverStatus();

        LiveFeedWriter.WriteFirstRunAvailableSensorsIfMissing(
            _paths.AvailableSensorsDumpPath,
            nowUtcMs,
            driverStatus,
            readings
        );

        _configCheckRequested = true;
        EvaluateConfigIfNeeded(nowUtcMs, readings);

        if (writeDbSample)
        {
            var enabledReadings = readings
                .Where(r => _effectiveEnabledSet.Contains(r.Identifier))
                .ToList();
            _store.WriteSampleBatch(nowUtcMs, enabledReadings);
            _lastDbWriteMs = nowUtcMs;
        }

        var liveMode = LiveFeedWriter.IsLiveModeActive(
            _paths.HeartbeatPath,
            DateTimeOffset.FromUnixTimeMilliseconds(nowUtcMs).UtcDateTime
        );
        var snapshot = BuildLiveSnapshot(nowUtcMs, liveMode, driverStatus, readings);
        LiveFeedWriter.WriteLiveAtomically(_paths.LivePath, snapshot);
        return snapshot;
    }

    private IReadOnlyList<SensorReading> SafeReadAllSensors()
    {
        try
        {
            return _hardware.ReadAll();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Unexpected failure reading hardware sensors.");
            return Array.Empty<SensorReading>();
        }
    }

    private void EvaluateConfigIfNeeded(long nowUtcMs, IReadOnlyList<SensorReading> currentReadings)
    {
        long? fileMtimeMs = null;
        long? fileSize = null;
        if (File.Exists(_paths.ConfigPath))
        {
            try
            {
                var fi = new FileInfo(_paths.ConfigPath);
                fileMtimeMs = new DateTimeOffset(fi.LastWriteTimeUtc, TimeSpan.Zero).ToUnixTimeMilliseconds();
                fileSize = fi.Length;
            }
            catch
            {
                // Will be handled by ValidateFile
            }
        }

        var fileChanged = fileMtimeMs != _lastObservedConfigMtimeMs || fileSize != _lastObservedConfigSize;
        if (!_configCheckRequested && !fileChanged && _initializedDefaults)
        {
            return;
        }

        _configCheckRequested = false;
        _lastObservedConfigMtimeMs = fileMtimeMs;
        _lastObservedConfigSize = fileSize;

        var validation = ConfigValidator.ValidateFile(_paths.ConfigPath);
        if (!validation.IsValid)
        {
            _lastConfigError = validation.Error;
            _logger.LogWarning(
                "Rejected invalid config.json ({Error}). Keeping previous effective configuration.",
                validation.Error
            );

            // If invalid on very first startup before any good config existed, initialize safe defaults
            if (!_initializedDefaults)
            {
                ApplyNewEffectiveConfig(
                    nowUtcMs,
                    ConfigValidator.DefaultIntervalSeconds,
                    SensorUnitsAndDefaults.SelectDefaultIdentifiers(currentReadings),
                    usingDefaultSensors: true,
                    currentReadings
                );
            }
            return;
        }

        _lastConfigError = null;
        var usingDefaults = validation.EnabledSensors is null;
        var targetSensors = usingDefaults
            ? SensorUnitsAndDefaults.SelectDefaultIdentifiers(currentReadings)
            : validation.EnabledSensors!;

        ApplyNewEffectiveConfig(
            nowUtcMs,
            validation.SampleIntervalSeconds,
            targetSensors,
            usingDefaults,
            currentReadings
        );
    }

    private void ApplyNewEffectiveConfig(
        long nowUtcMs,
        int intervalSeconds,
        IReadOnlyList<string> enabledIdentifiers,
        bool usingDefaultSensors,
        IReadOnlyList<SensorReading> currentReadings)
    {
        var sortedList = enabledIdentifiers
            .Distinct(StringComparer.Ordinal)
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToList();

        var changedInMemory = !_initializedDefaults ||
                              _effectiveIntervalSeconds != intervalSeconds ||
                              _usingDefaultSensors != usingDefaultSensors ||
                              !_effectiveEnabledList.SequenceEqual(sortedList, StringComparer.Ordinal);

        _initializedDefaults = true;
        _effectiveIntervalSeconds = intervalSeconds;
        _effectiveEnabledList = sortedList;
        _effectiveEnabledSet = new HashSet<string>(sortedList, StringComparer.Ordinal);
        _usingDefaultSensors = usingDefaultSensors;

        if (!changedInMemory)
        {
            return;
        }

        _configAppliedAtMs = nowUtcMs;

        // Register enabled sensors that currently exist in hardware immediately in `sensor` table
        try
        {
            var presentEnabled = currentReadings.Where(r => _effectiveEnabledSet.Contains(r.Identifier));
            _store.EnsureEnabledSensorsRegistered(presentEnabled);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Failed pre-registering enabled sensors in SQLite.");
        }

        // Only append a config_change audit row if different from the latest persisted config_change row
        try
        {
            var lastPersisted = _store.TryGetLatestConfigChange();
            var differsFromDb = lastPersisted is null ||
                                lastPersisted.Value.IntervalSeconds != intervalSeconds ||
                                !lastPersisted.Value.Sensors
                                    .OrderBy(s => s, StringComparer.Ordinal)
                                    .SequenceEqual(sortedList, StringComparer.Ordinal);

            if (differsFromDb)
            {
                _store.RecordConfigChange(nowUtcMs, intervalSeconds, sortedList);
                _logger.LogInformation(
                    "Applied collection config: interval={Interval}s, enabledSensors={Count} (defaults={Defaults}).",
                    intervalSeconds,
                    sortedList.Count,
                    usingDefaultSensors
                );
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed recording config_change row in SQLite.");
        }
    }

    private LiveSnapshot BuildLiveSnapshot(
        long nowUtcMs,
        bool liveModeActive,
        DriverStatusInfo driverStatus,
        IReadOnlyList<SensorReading> readings)
    {
        var entries = new List<LiveSensorEntry>(readings.Count);
        foreach (var r in readings)
        {
            entries.Add(new LiveSensorEntry
            {
                Identifier = r.Identifier,
                Hardware = r.Hardware,
                HwType = r.HwType,
                ParentHardware = r.ParentHardware,
                Name = r.Name,
                Kind = r.Kind,
                Unit = r.Unit,
                Value = r.Value,
                Min = r.Min,
                Max = r.Max,
                Enabled = _effectiveEnabledSet.Contains(r.Identifier),
                RecommendedDefault = SensorUnitsAndDefaults.IsRecommendedDefault(r),
            });
        }

        return new LiveSnapshot
        {
            SchemaVersion = 1,
            ServiceVersion = Cor3HwLoggerPaths.GetServiceVersion(),
            TimestampMs = nowUtcMs,
            LiveModeActive = liveModeActive,
            LastDbWriteMs = _lastDbWriteMs,
            DriverStatus = driverStatus,
            EffectiveConfig = new EffectiveConfigInfo
            {
                SchemaVersion = 1,
                SampleIntervalSeconds = _effectiveIntervalSeconds,
                EnabledSensors = _effectiveEnabledList,
                AppliedAtMs = _configAppliedAtMs,
                UsingDefaultSensors = _usingDefaultSensors,
                ConfigFileModifiedMs = _lastObservedConfigMtimeMs,
                LastConfigError = _lastConfigError,
            },
            Sensors = entries,
        };
    }

    private FileSystemWatcher? TryStartFileWatcher()
    {
        try
        {
            var watcher = new FileSystemWatcher(_paths.DataDir)
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime,
                IncludeSubdirectories = false,
                EnableRaisingEvents = true,
            };

            void OnFileEvent(object _, FileSystemEventArgs e)
            {
                if (string.Equals(e.Name, "config.json", StringComparison.OrdinalIgnoreCase))
                {
                    _configCheckRequested = true;
                    SignalWake();
                }
                else if (string.Equals(e.Name, "live.heartbeat", StringComparison.OrdinalIgnoreCase))
                {
                    SignalWake();
                }
            }

            watcher.Changed += OnFileEvent;
            watcher.Created += OnFileEvent;
            watcher.Renamed += (_, e) => OnFileEvent(_, e);
            return watcher;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not start FileSystemWatcher on {DataDir}; falling back to tick polling.", _paths.DataDir);
            return null;
        }
    }

    public void Dispose()
    {
        _wakeSignal.Dispose();
    }
}
