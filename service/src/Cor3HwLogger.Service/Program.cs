using System.Diagnostics;
using System.Text.Json;
using Cor3HwLogger.Core;
using Cor3HwLogger.Service;
using Microsoft.Extensions.Hosting.WindowsServices;
using Serilog;
using Serilog.Events;

return await CliEntry.RunAsync(args);

public static class CliEntry
{
    public static async Task<int> RunAsync(string[] args)
    {
        // Started directly by Windows Service Control Manager (SCM)
        if (args.Length == 0 && WindowsServiceHelpers.IsWindowsService())
        {
            var paths = new Cor3HwLoggerPaths();
            ConfigureSerilog(paths, includeConsole: false, includeEventLog: true);
            try
            {
                var builder = Host.CreateApplicationBuilder(args);
                builder.Services.AddWindowsService(options =>
                {
                    options.ServiceName = Cor3HwLoggerPaths.ServiceName;
                });
                builder.Services.AddSerilog();
                builder.Services.AddSingleton(paths);
                builder.Services.AddHostedService<CollectorWorker>();

                using var host = builder.Build();
                await host.RunAsync();
                return (int)CliExitCode.Ok;
            }
            catch (Exception ex)
            {
                Log.Fatal(ex, "Cor3HwLogger Windows Service terminated unexpectedly.");
                return (int)CliExitCode.GeneralError;
            }
            finally
            {
                await Log.CloseAndFlushAsync();
            }
        }

        if (args.Length == 0 || args[0] is "-h" or "--help" or "help")
        {
            PrintUsage();
            return args.Length == 0 ? (int)CliExitCode.InvalidArguments : (int)CliExitCode.Ok;
        }

        var verb = args[0].ToLowerInvariant();
        var dataDir = TryParseOption(args, "--data-dir");
        var pathsForCli = new Cor3HwLoggerPaths(dataDir);

        try
        {
            switch (verb)
            {
                case "version":
                case "--version":
                    Console.WriteLine(Cor3HwLoggerPaths.GetServiceVersion());
                    return (int)CliExitCode.Ok;

                case "status":
                {
                    var report = ServiceAdministration.QueryStatus(pathsForCli);
                    var json = JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true });
                    Console.WriteLine(json);
                    return (int)CliExitCode.Ok;
                }

                case "install":
                case "repair":
                {
                    var grantUserStartStop = !HasFlag(args, "--no-user-start-stop");
                    var exePath = ResolveCurrentServiceExecutablePath();
                    return (int)ServiceAdministration.InstallOrRepair(
                        pathsForCli,
                        exePath,
                        grantUserStartStop,
                        Console.Out,
                        Console.Error
                    );
                }

                case "install-driver":
                {
                    return (int)ServiceAdministration.InstallOrStartPawnIoDriver(
                        pathsForCli,
                        Console.Out,
                        Console.Error
                    );
                }

                case "uninstall":
                {
                    var deleteData = HasFlag(args, "--delete-data");
                    return (int)ServiceAdministration.Uninstall(
                        pathsForCli,
                        deleteData,
                        Console.Out,
                        Console.Error
                    );
                }

                case "start":
                    return (int)ServiceAdministration.StartService(TimeSpan.FromSeconds(25), Console.Error);

                case "stop":
                    return (int)ServiceAdministration.StopService(TimeSpan.FromSeconds(25), Console.Error);

                case "restart":
                    return (int)ServiceAdministration.RestartService(TimeSpan.FromSeconds(25), Console.Error);

                case "run":
                    return await RunConsoleCollectorAsync(pathsForCli, args);

                default:
                    Console.Error.WriteLine($"Unknown verb '{args[0]}'. Run with --help for usage.");
                    return (int)CliExitCode.InvalidArguments;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Fatal error executing '{verb}': {ex.Message}");
            return (int)CliExitCode.GeneralError;
        }
    }

    private static async Task<int> RunConsoleCollectorAsync(Cor3HwLoggerPaths paths, string[] args)
    {
        int? maxTicks = null;
        var ticksOpt = TryParseOption(args, "--ticks");
        if (ticksOpt is not null)
        {
            if (!int.TryParse(ticksOpt, out var parsedTicks) || parsedTicks <= 0)
            {
                Console.Error.WriteLine("--ticks must be a positive integer.");
                return (int)CliExitCode.InvalidArguments;
            }
            maxTicks = parsedTicks;
        }

        Directory.CreateDirectory(paths.DataDir);
        ConfigureSerilog(paths, includeConsole: true, includeEventLog: false);

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        var tickCount = 0;
        void OnTick(LiveSnapshot snapshot, bool wroteDb)
        {
            tickCount++;
            var enabledWithValue = snapshot.Sensors.Count(s => s.Enabled && s.Value.HasValue);
            Console.WriteLine(
                $"[{DateTimeOffset.FromUnixTimeMilliseconds(snapshot.TimestampMs).ToLocalTime():HH:mm:ss}] " +
                $"sensors={snapshot.Sensors.Count} enabled={snapshot.EffectiveConfig.EnabledSensors.Count} " +
                $"validEnabled={enabledWithValue} interval={snapshot.EffectiveConfig.SampleIntervalSeconds}s " +
                $"liveMode={snapshot.LiveModeActive} dbWrite={wroteDb}"
            );

            // Print top interesting readings on first tick for quick verification
            if (tickCount == 1)
            {
                foreach (var s in snapshot.Sensors.Where(s => s.Enabled && s.Value.HasValue).Take(12))
                {
                    Console.WriteLine($"  * [{s.Hardware}] {s.Name} ({s.Kind}): {s.Value:0.##} {s.Unit}  ({s.Identifier})");
                }
            }

            if (maxTicks.HasValue && tickCount >= maxTicks.Value)
            {
                cts.Cancel();
            }
        }

        try
        {
            var builder = Host.CreateApplicationBuilder();
            builder.Services.AddSerilog();
            builder.Services.AddSingleton(paths);
            builder.Services.AddSingleton<Action<LiveSnapshot, bool>>(OnTick);
            builder.Services.AddHostedService<CollectorWorker>();

            using var host = builder.Build();
            await host.StartAsync(cts.Token);
            try
            {
                await Task.Delay(Timeout.Infinite, cts.Token);
            }
            catch (OperationCanceledException)
            {
                // Requested stop via Ctrl+C or --ticks
            }
            await host.StopAsync(TimeSpan.FromSeconds(10));
            return (int)CliExitCode.Ok;
        }
        finally
        {
            await Log.CloseAndFlushAsync();
        }
    }

    private static void ConfigureSerilog(Cor3HwLoggerPaths paths, bool includeConsole, bool includeEventLog)
    {
        var logConfig = new LoggerConfiguration()
            .MinimumLevel.Information()
            .MinimumLevel.Override("Microsoft", LogEventLevel.Warning)
            .Enrich.FromLogContext();

        try
        {
            Directory.CreateDirectory(paths.LogsDir);
            logConfig = logConfig.WriteTo.File(
                Path.Combine(paths.LogsDir, "cor3hwlogger-.log"),
                rollingInterval: RollingInterval.Day,
                retainedFileCountLimit: 14,
                fileSizeLimitBytes: 10 * 1024 * 1024,
                rollOnFileSizeLimit: true,
                shared: true
            );
        }
        catch
        {
            // Continue even if log directory is read-only during unprivileged run
        }

        if (includeConsole)
        {
            logConfig = logConfig.WriteTo.Console();
        }

        if (includeEventLog)
        {
            try
            {
                if (ServiceAdministration.IsCurrentProcessElevated() && !EventLog.SourceExists(Cor3HwLoggerPaths.ServiceName))
                {
                    EventLog.CreateEventSource(Cor3HwLoggerPaths.ServiceName, "Application");
                }
                logConfig = logConfig.WriteTo.EventLog(
                    source: Cor3HwLoggerPaths.ServiceName,
                    logName: "Application",
                    manageEventSource: false,
                    restrictedToMinimumLevel: LogEventLevel.Information
                );
            }
            catch
            {
                // Ignore EventLog registration issues in restricted environments
            }
        }

        Log.Logger = logConfig.CreateLogger();
    }

    private static string ResolveCurrentServiceExecutablePath()
    {
        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrWhiteSpace(processPath) &&
            processPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(Path.GetFileName(processPath), "dotnet.exe", StringComparison.OrdinalIgnoreCase) &&
            File.Exists(processPath))
        {
            return processPath;
        }

        var candidate = Path.Combine(AppContext.BaseDirectory, Cor3HwLoggerPaths.ExecutableFileName);
        if (File.Exists(candidate))
        {
            return candidate;
        }

        throw new FileNotFoundException(
            $"Could not locate '{Cor3HwLoggerPaths.ExecutableFileName}'. Run from a built/published binary instead of 'dotnet run' when installing."
        );
    }

    private static bool HasFlag(string[] args, string flag) =>
        args.Skip(1).Any(a => string.Equals(a, flag, StringComparison.OrdinalIgnoreCase));

    private static string? TryParseOption(string[] args, string optionName)
    {
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], optionName, StringComparison.OrdinalIgnoreCase))
            {
                return args[i + 1];
            }
        }
        return null;
    }

    private static void PrintUsage()
    {
        Console.WriteLine("""
            Cor3HwLogger.Service - Hardware Telemetry Windows Service & CLI

            Usage:
              Cor3HwLogger.Service.exe <verb> [options]

            Verbs:
              run [--data-dir <dir>] [--ticks <n>]    Run collector interactively in console
              install [--no-user-start-stop]          Install or repair Windows service, ACLs, and driver
              install-driver                          Install or start PawnIO kernel driver prerequisite
              uninstall [--delete-data]               Stop and remove service (keeps data unless --delete-data)
              start                                   Start Cor3HwLogger service
              stop                                    Stop Cor3HwLogger service
              restart                                 Restart Cor3HwLogger service
              status [--data-dir <dir>]               Print machine-readable JSON health report
              version                                 Print service version

            Exit codes:
              0 = Ok
              1 = GeneralError
              2 = InvalidArguments
              3 = ElevationRequired
              4 = ServiceNotInstalled
              5 = ServiceTimeoutOrScmError
              6 = FileOrAclError
              7 = DriverInstallError
            """);
    }
}
