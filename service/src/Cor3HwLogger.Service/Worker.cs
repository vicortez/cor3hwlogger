using System.Runtime.InteropServices;
using Cor3HwLogger.Core;

namespace Cor3HwLogger.Service;

public sealed class CollectorWorker : BackgroundService
{
    private const uint DEVICE_NOTIFY_CALLBACK = 2;
    private const uint PBT_APMRESUMEAUTOMATIC = 0x0012;
    private const uint PBT_APMRESUMESUSPEND = 0x0007;

    private readonly Cor3HwLoggerPaths _paths;
    private readonly ILogger<CollectorWorker> _logger;
    private readonly Action<LiveSnapshot, bool>? _consoleTickPrinter;

    public CollectorWorker(
        Cor3HwLoggerPaths paths,
        ILogger<CollectorWorker> logger,
        Action<LiveSnapshot, bool>? consoleTickPrinter = null)
    {
        _paths = paths;
        _logger = logger;
        _consoleTickPrinter = consoleTickPrinter;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _logger.LogInformation(
            "Cor3HwLogger collector starting (version={Version}, dataDir={DataDir}, elevated={Elevated}).",
            Cor3HwLoggerPaths.GetServiceVersion(),
            _paths.DataDir,
            ServiceAdministration.IsCurrentProcessElevated()
        );

        Directory.CreateDirectory(_paths.DataDir);
        using var store = new SqliteStore(_paths.DatabasePath);
        using var hardware = new LhmHardwareReader(_logger);
        using var engine = new CollectorEngine(_paths, hardware, store, _logger, _consoleTickPrinter);

        // Register Session-0-safe Win32 power suspend/resume notification
        IntPtr powerNotifyHandle = IntPtr.Zero;
        DeviceNotifyCallbackRoutine? callbackDelegate = null;
        try
        {
            callbackDelegate = (_, type, _) =>
            {
                if (type is PBT_APMRESUMEAUTOMATIC or PBT_APMRESUMESUSPEND)
                {
                    _logger.LogInformation("Received OS power resume notification (event=0x{EventType:X}).", type);
                    engine.NotifyResumeFromSleep();
                }
                return 0;
            };

            var parameters = new DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS
            {
                Callback = callbackDelegate,
                Context = IntPtr.Zero,
            };
            PowerRegisterSuspendResumeNotification(DEVICE_NOTIFY_CALLBACK, ref parameters, out powerNotifyHandle);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "PowerRegisterSuspendResumeNotification unavailable; relying on clock-jump resume detection.");
        }

        try
        {
            await engine.RunAsync(stoppingToken).ConfigureAwait(false);
        }
        finally
        {
            if (powerNotifyHandle != IntPtr.Zero)
            {
                try { PowerUnregisterSuspendResumeNotification(powerNotifyHandle); } catch { }
            }
            GC.KeepAlive(callbackDelegate);
            _logger.LogInformation("Cor3HwLogger collector stopped cleanly.");
        }
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint DeviceNotifyCallbackRoutine(IntPtr context, uint type, IntPtr setting);

    [StructLayout(LayoutKind.Sequential)]
    private struct DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS
    {
        public DeviceNotifyCallbackRoutine Callback;
        public IntPtr Context;
    }

    [DllImport("powrprof.dll", SetLastError = true)]
    private static extern uint PowerRegisterSuspendResumeNotification(
        uint flags,
        ref DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS recipient,
        out IntPtr registrationHandle);

    [DllImport("powrprof.dll", SetLastError = true)]
    private static extern uint PowerUnregisterSuspendResumeNotification(IntPtr registrationHandle);
}
