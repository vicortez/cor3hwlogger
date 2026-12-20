using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text.Json;

namespace Cor3HwLogger.Core;

public static class ServiceAdministration
{
    private const string PawnIoDownloadUrl = "https://github.com/namazso/PawnIO.Setup/releases/download/2.2.0/PawnIO_setup.exe";
    private const string PawnIoExpectedSha256 = "1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032";

    // Win32 SCM constants
    private const uint SC_MANAGER_CONNECT = 0x0001;
    private const uint SC_MANAGER_CREATE_SERVICE = 0x0002;
    private const uint SC_MANAGER_ALL_ACCESS = 0xF003F;

    private const uint READ_CONTROL = 0x00020000;
    private const uint WRITE_DAC = 0x00040000;

    private const uint SERVICE_QUERY_CONFIG = 0x0001;
    private const uint SERVICE_CHANGE_CONFIG = 0x0002;
    private const uint SERVICE_QUERY_STATUS = 0x0004;
    private const uint SERVICE_START = 0x0010;
    private const uint SERVICE_STOP = 0x0020;
    private const uint SERVICE_INTERROGATE = 0x0080;
    private const uint SERVICE_ALL_ACCESS = 0xF01FF;

    private const uint SERVICE_WIN32_OWN_PROCESS = 0x00000010;
    private const uint SERVICE_AUTO_START = 0x00000002;
    private const uint SERVICE_DEMAND_START = 0x00000003;
    private const uint SERVICE_DISABLED = 0x00000004;
    private const uint SERVICE_BOOT_START = 0x00000000;
    private const uint SERVICE_SYSTEM_START = 0x00000001;
    private const uint SERVICE_ERROR_NORMAL = 0x00000001;

    private const uint SERVICE_CONFIG_DESCRIPTION = 1;
    private const uint SERVICE_CONFIG_FAILURE_ACTIONS = 2;
    private const uint SERVICE_CONFIG_DELAYED_AUTO_START_INFO = 3;
    private const uint SERVICE_CONFIG_FAILURE_ACTIONS_FLAG = 4;

    private const int DACL_SECURITY_INFORMATION = 0x00000004;
    private const int ERROR_SERVICE_DOES_NOT_EXIST = 1060;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;

    public static bool IsCurrentProcessElevated()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var principal = new WindowsPrincipal(identity);
        return principal.IsInRole(WindowsBuiltInRole.Administrator);
    }

    public static CliExitCode InstallOrRepair(
        Cor3HwLoggerPaths paths,
        string sourceExecutablePath,
        bool grantInteractiveUserStartStop,
        TextWriter logOut,
        TextWriter errOut)
    {
        if (!IsCurrentProcessElevated())
        {
            errOut.WriteLine("Elevation required: 'install' must be run as Administrator.");
            return CliExitCode.ElevationRequired;
        }

        // 1. Stop service if already installed and running so we can update binary cleanly
        if (IsServiceInstalled())
        {
            logOut.WriteLine("Stopping existing Cor3HwLogger service before updating files...");
            var stopRes = StopService(TimeSpan.FromSeconds(25), errOut, allowNotInstalled: true);
            if (stopRes != CliExitCode.Ok && stopRes != CliExitCode.ServiceNotInstalled)
            {
                return stopRes;
            }
        }

        // 2. Copy binary into C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe
        string targetExePath;
        try
        {
            Directory.CreateDirectory(paths.ProgramDir);
            targetExePath = paths.ExpectedBinaryPath;
            var fullSource = Path.GetFullPath(sourceExecutablePath);

            if (!string.Equals(fullSource, targetExePath, StringComparison.OrdinalIgnoreCase))
            {
                CopyFileWithRetry(fullSource, targetExePath);
                logOut.WriteLine($"Installed service binary -> {targetExePath}");

                // Also copy bundled PawnIO_setup.exe if present alongside source executable
                var adjacentPawnSetup = Path.Combine(Path.GetDirectoryName(fullSource) ?? "", "PawnIO_setup.exe");
                if (File.Exists(adjacentPawnSetup))
                {
                    CopyFileWithRetry(adjacentPawnSetup, Path.Combine(paths.ProgramDir, "PawnIO_setup.exe"));
                }
            }
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Failed copying service files to '{paths.ProgramDir}': {ex.Message}");
            return CliExitCode.FileOrAclError;
        }

        // 3. Configure C:\ProgramData\Cor3HwLogger\ directory, default files, and strict ACLs
        try
        {
            ConfigureDataDirectoryAndAcls(paths);
            logOut.WriteLine($"Configured data directory and ACLs -> {paths.DataDir}");
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Failed configuring data directory ACLs at '{paths.DataDir}': {ex.Message}");
            return CliExitCode.FileOrAclError;
        }

        // 4. Ensure PawnIO driver prerequisite is installed (best-effort during install; explicit install-driver is strict)
        var driverStatus = LhmHardwareReader.QueryStaticDriverStatus();
        if (!driverStatus.DriverPresent || !driverStatus.DriverRunning)
        {
            logOut.WriteLine("PawnIO driver prerequisite missing or stopped; attempting installation...");
            var driverExit = InstallOrStartPawnIoDriver(paths, logOut, errOut);
            if (driverExit != CliExitCode.Ok)
            {
                errOut.WriteLine("Warning: PawnIO driver could not be automatically installed. Service will still start; use 'install-driver' or the Service tab Fix button.");
            }
        }

        // 5. Create or update Windows Service in SCM
        var quotedBinPath = $"\"{targetExePath}\"";
        var scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE);
        if (scm == IntPtr.Zero)
        {
            errOut.WriteLine($"OpenSCManagerW failed: { new Win32Exception(Marshal.GetLastWin32Error()).Message }");
            return CliExitCode.ServiceTimeoutOrScmError;
        }

        try
        {
            var svc = OpenServiceW(scm, Cor3HwLoggerPaths.ServiceName, SERVICE_ALL_ACCESS | READ_CONTROL | WRITE_DAC);
            if (svc == IntPtr.Zero)
            {
                var err = Marshal.GetLastWin32Error();
                if (err != ERROR_SERVICE_DOES_NOT_EXIST)
                {
                    errOut.WriteLine($"OpenServiceW failed: {new Win32Exception(err).Message}");
                    return CliExitCode.ServiceTimeoutOrScmError;
                }

                svc = CreateServiceW(
                    scm,
                    Cor3HwLoggerPaths.ServiceName,
                    Cor3HwLoggerPaths.ServiceDisplayName,
                    SERVICE_ALL_ACCESS | READ_CONTROL | WRITE_DAC,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    quotedBinPath,
                    null,
                    IntPtr.Zero,
                    null,
                    "LocalSystem",
                    null
                );

                if (svc == IntPtr.Zero)
                {
                    errOut.WriteLine($"CreateServiceW failed: {new Win32Exception(Marshal.GetLastWin32Error()).Message}");
                    return CliExitCode.ServiceTimeoutOrScmError;
                }
                logOut.WriteLine($"Registered Windows Service '{Cor3HwLoggerPaths.ServiceName}'.");
            }
            else
            {
                var ok = ChangeServiceConfigW(
                    svc,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    quotedBinPath,
                    null,
                    IntPtr.Zero,
                    null,
                    "LocalSystem",
                    null,
                    Cor3HwLoggerPaths.ServiceDisplayName
                );

                if (!ok)
                {
                    var msg = new Win32Exception(Marshal.GetLastWin32Error()).Message;
                    CloseServiceHandle(svc);
                    errOut.WriteLine($"ChangeServiceConfigW failed: {msg}");
                    return CliExitCode.ServiceTimeoutOrScmError;
                }
                logOut.WriteLine($"Updated existing Windows Service '{Cor3HwLoggerPaths.ServiceName}' configuration.");
            }

            try
            {
                ApplyServiceDescription(svc, Cor3HwLoggerPaths.ServiceDescription);
                ApplyImmediateAutoStart(svc);
                ApplyRestartRecoveryActions(svc);
                if (grantInteractiveUserStartStop)
                {
                    GrantInteractiveUserStartStopRights(svc);
                    logOut.WriteLine("Granted interactive users start/stop permissions on Cor3HwLogger service.");
                }
            }
            finally
            {
                CloseServiceHandle(svc);
            }
        }
        finally
        {
            CloseServiceHandle(scm);
        }

        // 6. Start the service
        logOut.WriteLine("Starting Cor3HwLogger service...");
        return StartService(TimeSpan.FromSeconds(25), errOut);
    }

    public static CliExitCode Uninstall(
        Cor3HwLoggerPaths paths,
        bool deleteData,
        TextWriter logOut,
        TextWriter errOut)
    {
        if (!IsCurrentProcessElevated())
        {
            errOut.WriteLine("Elevation required: 'uninstall' must be run as Administrator.");
            return CliExitCode.ElevationRequired;
        }

        if (IsServiceInstalled())
        {
            logOut.WriteLine("Stopping Cor3HwLogger service...");
            StopService(TimeSpan.FromSeconds(25), errOut, allowNotInstalled: true);

            var scm = OpenSCManagerW(null, null, SC_MANAGER_ALL_ACCESS);
            if (scm == IntPtr.Zero)
            {
                errOut.WriteLine($"OpenSCManagerW failed: {new Win32Exception(Marshal.GetLastWin32Error()).Message}");
                return CliExitCode.ServiceTimeoutOrScmError;
            }

            try
            {
                var svc = OpenServiceW(scm, Cor3HwLoggerPaths.ServiceName, SERVICE_ALL_ACCESS);
                if (svc != IntPtr.Zero)
                {
                    try
                    {
                        if (!DeleteService(svc))
                        {
                            errOut.WriteLine($"DeleteService failed: {new Win32Exception(Marshal.GetLastWin32Error()).Message}");
                            return CliExitCode.ServiceTimeoutOrScmError;
                        }
                        logOut.WriteLine("Unregistered Cor3HwLogger service.");
                    }
                    finally
                    {
                        CloseServiceHandle(svc);
                    }
                }
            }
            finally
            {
                CloseServiceHandle(scm);
            }
        }

        // Remove program files (unless currently executing directly from ProgramDir, in which case schedule cmd cleanup)
        try
        {
            if (Directory.Exists(paths.ProgramDir))
            {
                var currentExe = Environment.ProcessPath;
                if (currentExe is not null &&
                    currentExe.StartsWith(paths.ProgramDir, StringComparison.OrdinalIgnoreCase))
                {
                    // Self-delete after process exit
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = "cmd.exe",
                        Arguments = $"/C ping 127.0.0.1 -n 3 > nul & rmdir /S /Q \"{paths.ProgramDir}\"",
                        CreateNoWindow = true,
                        UseShellExecute = false,
                    });
                }
                else
                {
                    Thread.Sleep(300);
                    Directory.Delete(paths.ProgramDir, recursive: true);
                    logOut.WriteLine($"Removed program directory '{paths.ProgramDir}'.");
                }
            }
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Warning: could not completely remove '{paths.ProgramDir}': {ex.Message}");
        }

        if (deleteData)
        {
            try
            {
                if (Directory.Exists(paths.DataDir))
                {
                    Directory.Delete(paths.DataDir, recursive: true);
                    logOut.WriteLine($"Deleted data directory '{paths.DataDir}'.");
                }
            }
            catch (Exception ex)
            {
                errOut.WriteLine($"Failed deleting data directory '{paths.DataDir}': {ex.Message}");
                return CliExitCode.FileOrAclError;
            }
        }
        else
        {
            logOut.WriteLine($"Preserved historical data in '{paths.DataDir}'.");
        }

        return CliExitCode.Ok;
    }

    public static CliExitCode StartService(TimeSpan timeout, TextWriter errOut)
    {
        if (!IsServiceInstalled())
        {
            errOut.WriteLine($"Service '{Cor3HwLoggerPaths.ServiceName}' is not installed.");
            return CliExitCode.ServiceNotInstalled;
        }

        try
        {
            using var sc = new ServiceController(Cor3HwLoggerPaths.ServiceName);
            sc.Refresh();
            if (sc.Status == ServiceControllerStatus.Running)
            {
                return CliExitCode.Ok;
            }

            if (sc.Status == ServiceControllerStatus.StopPending)
            {
                sc.WaitForStatus(ServiceControllerStatus.Stopped, timeout);
            }

            sc.Start();
            sc.WaitForStatus(ServiceControllerStatus.Running, timeout);
            return CliExitCode.Ok;
        }
        catch (InvalidOperationException ex) when (ex.InnerException is Win32Exception { NativeErrorCode: 5 })
        {
            errOut.WriteLine("Access denied while starting service. Run elevated or grant interactive user start/stop permission via 'install'.");
            return CliExitCode.ElevationRequired;
        }
        catch (System.ServiceProcess.TimeoutException)
        {
            errOut.WriteLine($"Timed out waiting for service '{Cor3HwLoggerPaths.ServiceName}' to start.");
            return CliExitCode.ServiceTimeoutOrScmError;
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Failed starting service '{Cor3HwLoggerPaths.ServiceName}': {ex.Message}");
            return CliExitCode.ServiceTimeoutOrScmError;
        }
    }

    public static CliExitCode StopService(TimeSpan timeout, TextWriter errOut, bool allowNotInstalled = false)
    {
        if (!IsServiceInstalled())
        {
            if (allowNotInstalled) return CliExitCode.ServiceNotInstalled;
            errOut.WriteLine($"Service '{Cor3HwLoggerPaths.ServiceName}' is not installed.");
            return CliExitCode.ServiceNotInstalled;
        }

        try
        {
            using var sc = new ServiceController(Cor3HwLoggerPaths.ServiceName);
            sc.Refresh();
            if (sc.Status == ServiceControllerStatus.Stopped)
            {
                return CliExitCode.Ok;
            }

            if (sc.Status != ServiceControllerStatus.StopPending)
            {
                sc.Stop();
            }

            sc.WaitForStatus(ServiceControllerStatus.Stopped, timeout);
            return CliExitCode.Ok;
        }
        catch (InvalidOperationException ex) when (ex.InnerException is Win32Exception { NativeErrorCode: 5 })
        {
            errOut.WriteLine("Access denied while stopping service. Run elevated or grant interactive user start/stop permission via 'install'.");
            return CliExitCode.ElevationRequired;
        }
        catch (System.ServiceProcess.TimeoutException)
        {
            errOut.WriteLine($"Timed out waiting for service '{Cor3HwLoggerPaths.ServiceName}' to stop.");
            return CliExitCode.ServiceTimeoutOrScmError;
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Failed stopping service '{Cor3HwLoggerPaths.ServiceName}': {ex.Message}");
            return CliExitCode.ServiceTimeoutOrScmError;
        }
    }

    public static CliExitCode RestartService(TimeSpan timeout, TextWriter errOut)
    {
        var stopCode = StopService(timeout, errOut);
        if (stopCode != CliExitCode.Ok)
        {
            return stopCode;
        }
        return StartService(timeout, errOut);
    }

    public static CliExitCode InstallOrStartPawnIoDriver(
        Cor3HwLoggerPaths paths,
        TextWriter logOut,
        TextWriter errOut)
    {
        if (!IsCurrentProcessElevated())
        {
            errOut.WriteLine("Elevation required: 'install-driver' must be run as Administrator.");
            return CliExitCode.ElevationRequired;
        }

        var current = LhmHardwareReader.QueryStaticDriverStatus();
        if (current.DriverPresent && current.DriverRunning)
        {
            logOut.WriteLine(current.Detail);
            return CliExitCode.Ok;
        }

        // If already installed but stopped, try starting PawnIO service directly
        if (current.DriverPresent && !current.DriverRunning)
        {
            try
            {
                using var sc = new ServiceController("PawnIO");
                sc.Start();
                sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(15));
                logOut.WriteLine("Started existing PawnIO kernel driver service.");
                return CliExitCode.Ok;
            }
            catch (Exception ex)
            {
                logOut.WriteLine($"Starting existing PawnIO service failed ({ex.Message}); attempting installer repair...");
            }
        }

        // 1. Check for bundled PawnIO_setup.exe next to executable or in ProgramDir
        var candidatePaths = new[]
        {
            Path.Combine(AppContext.BaseDirectory, "PawnIO_setup.exe"),
            Path.Combine(paths.ProgramDir, "PawnIO_setup.exe"),
        };

        var setupExe = candidatePaths.FirstOrDefault(File.Exists);

        // 2. If not bundled locally, try winget first
        if (setupExe is null)
        {
            if (TryRunWingetPawnIo(logOut))
            {
                var afterWinget = LhmHardwareReader.QueryStaticDriverStatus();
                if (afterWinget.DriverPresent)
                {
                    TryEnsurePawnIoRunning();
                    logOut.WriteLine("Installed PawnIO via winget.");
                    return CliExitCode.Ok;
                }
            }

            // 3. Download verified official PawnIO_setup.exe (SHA-256 verified)
            try
            {
                var tempSetup = Path.Combine(Path.GetTempPath(), $"PawnIO_setup_{Guid.NewGuid():N}.exe");
                logOut.WriteLine($"Downloading PawnIO installer from {PawnIoDownloadUrl}...");
                using (var http = new HttpClient { Timeout = TimeSpan.FromSeconds(45) })
                {
                    var bytes = http.GetByteArrayAsync(PawnIoDownloadUrl).GetAwaiter().GetResult();
                    var actualHash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                    if (!string.Equals(actualHash, PawnIoExpectedSha256, StringComparison.OrdinalIgnoreCase))
                    {
                        errOut.WriteLine($"Downloaded PawnIO installer SHA-256 mismatch (expected {PawnIoExpectedSha256}, got {actualHash}).");
                        return CliExitCode.DriverInstallError;
                    }
                    File.WriteAllBytes(tempSetup, bytes);
                }
                setupExe = tempSetup;
            }
            catch (Exception ex)
            {
                errOut.WriteLine($"Failed downloading PawnIO installer: {ex.Message}");
                return CliExitCode.DriverInstallError;
            }
        }

        try
        {
            logOut.WriteLine($"Executing PawnIO silent installer: {setupExe} -install -silent");
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = setupExe,
                Arguments = "-install -silent",
                UseShellExecute = false,
                CreateNoWindow = true,
            });

            if (proc is null)
            {
                errOut.WriteLine("Failed launching PawnIO_setup.exe.");
                return CliExitCode.DriverInstallError;
            }

            if (!proc.WaitForExit(60_000))
            {
                try { proc.Kill(); } catch { }
                errOut.WriteLine("PawnIO_setup.exe timed out.");
                return CliExitCode.DriverInstallError;
            }

            // Exit code 0 = OK, 3010 = ERROR_SUCCESS_REBOOT_REQUIRED
            if (proc.ExitCode != 0 && proc.ExitCode != 3010)
            {
                errOut.WriteLine($"PawnIO_setup.exe exited with code {proc.ExitCode}.");
                return CliExitCode.DriverInstallError;
            }

            TryEnsurePawnIoRunning();
            var verify = LhmHardwareReader.QueryStaticDriverStatus();
            if (!verify.DriverPresent)
            {
                errOut.WriteLine("PawnIO installer completed, but PawnIO driver was not detected.");
                return CliExitCode.DriverInstallError;
            }

            logOut.WriteLine(proc.ExitCode == 3010
                ? "PawnIO driver installed (reboot recommended to complete activation)."
                : "PawnIO driver installed and verified.");
            return CliExitCode.Ok;
        }
        catch (Exception ex)
        {
            errOut.WriteLine($"Failed running PawnIO installer: {ex.Message}");
            return CliExitCode.DriverInstallError;
        }
    }

    public static ServiceStatusReport QueryStatus(Cor3HwLoggerPaths paths)
    {
        var installed = false;
        var state = "NotInstalled";
        var startType = "Unknown";
        var account = "Unknown";
        string? binaryPath = null;
        var recoveryConfigured = false;
        var userStartStopGranted = false;

        var scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (scm != IntPtr.Zero)
        {
            try
            {
                var svc = OpenServiceW(scm, Cor3HwLoggerPaths.ServiceName, SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS | READ_CONTROL);
                if (svc == IntPtr.Zero && Marshal.GetLastWin32Error() != ERROR_SERVICE_DOES_NOT_EXIST)
                {
                    // Fallback without READ_CONTROL if restricted
                    svc = OpenServiceW(scm, Cor3HwLoggerPaths.ServiceName, SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS);
                }

                if (svc != IntPtr.Zero)
                {
                    installed = true;
                    try
                    {
                        using (var sc = new ServiceController(Cor3HwLoggerPaths.ServiceName))
                        {
                            state = sc.Status.ToString();
                        }
                    }
                    catch
                    {
                        state = "Unknown";
                    }

                    QueryConfigDetails(svc, out startType, out account, out binaryPath);
                    recoveryConfigured = QueryHasRestartRecovery(svc);
                    userStartStopGranted = QueryHasInteractiveStartStopRights(svc);
                    CloseServiceHandle(svc);
                }
            }
            finally
            {
                CloseServiceHandle(scm);
            }
        }

        var normalizedBin = NormalizeExePath(binaryPath);
        var binaryPathMatches = installed &&
                                !string.IsNullOrEmpty(normalizedBin) &&
                                string.Equals(normalizedBin, paths.ExpectedBinaryPath, StringComparison.OrdinalIgnoreCase);

        var driver = LhmHardwareReader.QueryStaticDriverStatus();
        var (aclsOk, aclDetail) = VerifyDataDirectoryAcls(paths);
        var dbHealth = SqliteStore.InspectHealth(paths.DatabasePath);

        // Determine effective interval and freshness from live.json and/or DB
        var intervalSeconds = ConfigValidator.DefaultIntervalSeconds;
        long? liveLastWriteMs = null;
        if (File.Exists(paths.LivePath))
        {
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllBytes(paths.LivePath));
                if (doc.RootElement.TryGetProperty("effectiveConfig", out var eff) &&
                    eff.TryGetProperty("sampleIntervalSeconds", out var intProp) &&
                    intProp.TryGetInt32(out var parsedInt))
                {
                    intervalSeconds = parsedInt;
                }
                if (doc.RootElement.TryGetProperty("lastDbWriteMs", out var lastDbProp) &&
                    lastDbProp.ValueKind == JsonValueKind.Number &&
                    lastDbProp.TryGetInt64(out var parsedLastDb))
                {
                    liveLastWriteMs = parsedLastDb;
                }
            }
            catch
            {
                // Fallback to config.json validation
            }
        }
        else if (File.Exists(paths.ConfigPath))
        {
            var cfg = ConfigValidator.ValidateFile(paths.ConfigPath);
            if (cfg.IsValid) intervalSeconds = cfg.SampleIntervalSeconds;
        }

        var lastSampleMs = dbHealth.LastSampleMs ?? liveLastWriteMs;
        double? lastSampleAgeSeconds = null;
        var dataFlowing = false;
        if (lastSampleMs.HasValue)
        {
            var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            lastSampleAgeSeconds = Math.Max(0.0, Math.Round((nowMs - lastSampleMs.Value) / 1000.0, 2));
            var thresholdSeconds = Math.Max(15.0, intervalSeconds * 3.0 + 2.0);
            dataFlowing = lastSampleAgeSeconds.Value <= thresholdSeconds;
        }

        // Database is considered writable by the service (LocalSystem) if LocalSystem owns/has FullControl on DataDir
        // or if data is actively flowing, or if current elevated process can open it ReadWrite
        var dbWritableByService = dbHealth.WritableByCurrentProcess || dataFlowing || CheckSystemFullControl(paths.DataDir);

        return new ServiceStatusReport
        {
            ServiceName = Cor3HwLoggerPaths.ServiceName,
            ServiceVersion = Cor3HwLoggerPaths.GetServiceVersion(),
            Installed = installed,
            State = state,
            StartType = startType,
            Account = account,
            BinaryPath = normalizedBin,
            ExpectedBinaryPath = paths.ExpectedBinaryPath,
            BinaryPathMatches = binaryPathMatches,
            RecoveryConfigured = recoveryConfigured,
            UserStartStopGranted = userStartStopGranted,
            DriverKind = driver.Kind,
            DriverPresent = driver.DriverPresent,
            DriverRunning = driver.DriverRunning,
            DriverDetail = driver.Detail,
            DataDir = paths.DataDir,
            AclsOk = aclsOk,
            AclDetail = aclDetail,
            DatabaseExists = dbHealth.Exists,
            DatabaseWritable = dbWritableByService,
            DatabaseSizeBytes = dbHealth.SizeBytes,
            FirstSampleMs = dbHealth.FirstSampleMs,
            LastSampleMs = lastSampleMs,
            LastSampleAgeSeconds = lastSampleAgeSeconds,
            SampleIntervalSeconds = intervalSeconds,
            DataFlowing = dataFlowing,
        };
    }

    public static void ConfigureDataDirectoryAndAcls(Cor3HwLoggerPaths paths)
    {
        Directory.CreateDirectory(paths.DataDir);
        Directory.CreateDirectory(paths.LogsDir);

        var systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var adminsSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);

        var dirInfo = new DirectoryInfo(paths.DataDir);
        var dirSec = new DirectorySecurity();
        // Protect from inherited C:\ProgramData permissive CreateFiles rules so Users cannot replace cor3hwlogger.db or live.json
        dirSec.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        dirSec.AddAccessRule(new FileSystemAccessRule(
            systemSid,
            FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow
        ));
        dirSec.AddAccessRule(new FileSystemAccessRule(
            adminsSid,
            FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow
        ));
        dirSec.AddAccessRule(new FileSystemAccessRule(
            usersSid,
            FileSystemRights.ReadAndExecute,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow
        ));
        dirInfo.SetAccessControl(dirSec);

        // Pre-create config.json if absent (without enabledSensors so first run picks recommended defaults)
        if (!File.Exists(paths.ConfigPath))
        {
            var initialConfig = JsonSerializer.Serialize(
                new AppConfigFile { SchemaVersion = 1, SampleIntervalSeconds = ConfigValidator.DefaultIntervalSeconds },
                new JsonSerializerOptions { WriteIndented = true }
            );
            File.WriteAllText(paths.ConfigPath, initialConfig);
        }

        // Pre-create live.heartbeat if absent (with an old timestamp so live mode starts inactive)
        if (!File.Exists(paths.HeartbeatPath))
        {
            File.WriteAllText(paths.HeartbeatPath, "");
            File.SetLastWriteTimeUtc(paths.HeartbeatPath, DateTime.UtcNow.AddHours(-1));
        }

        GrantUsersReadWriteOnSingleFile(paths.ConfigPath, usersSid);
        GrantUsersReadWriteOnSingleFile(paths.HeartbeatPath, usersSid);
    }

    private static void GrantUsersReadWriteOnSingleFile(string filePath, SecurityIdentifier usersSid)
    {
        var fi = new FileInfo(filePath);
        var sec = fi.GetAccessControl();
        sec.AddAccessRule(new FileSystemAccessRule(
            usersSid,
            FileSystemRights.Read | FileSystemRights.Write | FileSystemRights.Synchronize,
            AccessControlType.Allow
        ));
        fi.SetAccessControl(sec);
    }

    public static (bool Ok, string Detail) VerifyDataDirectoryAcls(Cor3HwLoggerPaths paths)
    {
        if (!Directory.Exists(paths.DataDir))
        {
            return (false, $"Data directory '{paths.DataDir}' does not exist.");
        }

        if (!File.Exists(paths.ConfigPath))
        {
            return (false, $"Configuration file '{paths.ConfigPath}' is missing.");
        }

        if (!File.Exists(paths.HeartbeatPath))
        {
            return (false, $"Heartbeat file '{paths.HeartbeatPath}' is missing.");
        }

        try
        {
            var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
            var systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);

            var dirSec = new DirectoryInfo(paths.DataDir).GetAccessControl();
            var dirRules = dirSec.GetAccessRules(true, true, typeof(SecurityIdentifier))
                .OfType<FileSystemAccessRule>()
                .ToList();

            var systemHasFull = dirRules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == systemSid &&
                (r.FileSystemRights & FileSystemRights.Modify) != 0);

            var usersCanReadDir = dirRules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == usersSid &&
                (r.FileSystemRights & FileSystemRights.Read) != 0);

            var usersCanWriteArbitraryFiles = dirRules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == usersSid &&
                (r.FileSystemRights & (FileSystemRights.CreateFiles | FileSystemRights.DeleteSubdirectoriesAndFiles)) != 0);

            var cfgRules = new FileInfo(paths.ConfigPath).GetAccessControl()
                .GetAccessRules(true, true, typeof(SecurityIdentifier))
                .OfType<FileSystemAccessRule>()
                .ToList();

            var usersCanWriteConfig = cfgRules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == usersSid &&
                (r.FileSystemRights & FileSystemRights.WriteData) != 0);

            var hbRules = new FileInfo(paths.HeartbeatPath).GetAccessControl()
                .GetAccessRules(true, true, typeof(SecurityIdentifier))
                .OfType<FileSystemAccessRule>()
                .ToList();

            var usersCanWriteHeartbeat = hbRules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == usersSid &&
                (r.FileSystemRights & FileSystemRights.WriteData) != 0);

            if (!systemHasFull)
                return (false, "LocalSystem lacks write control on data directory.");
            if (!usersCanReadDir)
                return (false, "Users group lacks read permission on data directory.");
            if (usersCanWriteArbitraryFiles)
                return (false, "Data directory allows Users to overwrite arbitrary files (expected only config.json and live.heartbeat writable).");
            if (!usersCanWriteConfig)
                return (false, "config.json is not writable by Users.");
            if (!usersCanWriteHeartbeat)
                return (false, "live.heartbeat is not writable by Users.");

            return (true, "Data folder is readable by Users; only config.json and live.heartbeat are writable by Users.");
        }
        catch (Exception ex)
        {
            return (false, $"Could not verify ACLs: {ex.Message}");
        }
    }

    private static bool CheckSystemFullControl(string dataDir)
    {
        if (!Directory.Exists(dataDir)) return false;
        try
        {
            var systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            var rules = new DirectoryInfo(dataDir).GetAccessControl()
                .GetAccessRules(true, true, typeof(SecurityIdentifier))
                .OfType<FileSystemAccessRule>();
            return rules.Any(r =>
                r.AccessControlType == AccessControlType.Allow &&
                r.IdentityReference == systemSid &&
                (r.FileSystemRights & FileSystemRights.Modify) != 0);
        }
        catch
        {
            return false;
        }
    }

    private static bool IsServiceInstalled()
    {
        var scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (scm == IntPtr.Zero) return false;
        try
        {
            var svc = OpenServiceW(scm, Cor3HwLoggerPaths.ServiceName, SERVICE_QUERY_STATUS);
            if (svc == IntPtr.Zero) return false;
            CloseServiceHandle(svc);
            return true;
        }
        finally
        {
            CloseServiceHandle(scm);
        }
    }

    private static void CopyFileWithRetry(string source, string destination)
    {
        for (var attempt = 0; attempt < 10; attempt++)
        {
            try
            {
                File.Copy(source, destination, overwrite: true);
                return;
            }
            catch (IOException) when (attempt < 9)
            {
                Thread.Sleep(350);
            }
        }
    }

    private static bool TryRunWingetPawnIo(TextWriter logOut)
    {
        try
        {
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = "winget",
                Arguments = "install --id namazso.PawnIO --exact --silent --accept-source-agreements --accept-package-agreements",
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (proc is null) return false;
            if (!proc.WaitForExit(90_000))
            {
                try { proc.Kill(); } catch { }
                return false;
            }
            return proc.ExitCode == 0;
        }
        catch (Exception ex)
        {
            logOut.WriteLine($"winget unavailable or failed: {ex.Message}");
            return false;
        }
    }

    private static void TryEnsurePawnIoRunning()
    {
        try
        {
            using var sc = new ServiceController("PawnIO");
            if (sc.Status != ServiceControllerStatus.Running)
            {
                sc.Start();
                sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(10));
            }
        }
        catch
        {
            // Ignore if kernel driver loads on demand
        }
    }

    private static string? NormalizeExePath(string? rawCommandLine)
    {
        if (string.IsNullOrWhiteSpace(rawCommandLine)) return null;
        var trimmed = rawCommandLine.Trim();
        if (trimmed.StartsWith('"'))
        {
            var endQuote = trimmed.IndexOf('"', 1);
            return endQuote > 1 ? trimmed[1..endQuote] : trimmed.Trim('"');
        }
        var spaceIdx = trimmed.IndexOf(".exe ", StringComparison.OrdinalIgnoreCase);
        return spaceIdx > 0 ? trimmed[..(spaceIdx + 4)] : trimmed;
    }

    private static void ApplyServiceDescription(IntPtr svc, string description)
    {
        var desc = new SERVICE_DESCRIPTION { lpDescription = description };
        var ptr = Marshal.AllocHGlobal(Marshal.SizeOf<SERVICE_DESCRIPTION>());
        try
        {
            Marshal.StructureToPtr(desc, ptr, false);
            ChangeServiceConfig2W(svc, SERVICE_CONFIG_DESCRIPTION, ptr);
        }
        finally
        {
            Marshal.DestroyStructure<SERVICE_DESCRIPTION>(ptr);
            Marshal.FreeHGlobal(ptr);
        }
    }

    private static void ApplyImmediateAutoStart(IntPtr svc)
    {
        var info = new SERVICE_DELAYED_AUTO_START_INFO { fDelayedAutostart = false };
        var ptr = Marshal.AllocHGlobal(Marshal.SizeOf<SERVICE_DELAYED_AUTO_START_INFO>());
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            ChangeServiceConfig2W(svc, SERVICE_CONFIG_DELAYED_AUTO_START_INFO, ptr);
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    private static void ApplyRestartRecoveryActions(IntPtr svc)
    {
        var actions = new[]
        {
            new SC_ACTION { Type = 1 /* SC_ACTION_RESTART */, Delay = 5_000 },
            new SC_ACTION { Type = 1 /* SC_ACTION_RESTART */, Delay = 15_000 },
            new SC_ACTION { Type = 1 /* SC_ACTION_RESTART */, Delay = 30_000 },
        };

        var actionSize = Marshal.SizeOf<SC_ACTION>();
        var actionsPtr = Marshal.AllocHGlobal(actionSize * actions.Length);
        var faPtr = Marshal.AllocHGlobal(Marshal.SizeOf<SERVICE_FAILURE_ACTIONS>());
        var flagPtr = Marshal.AllocHGlobal(Marshal.SizeOf<SERVICE_FAILURE_ACTIONS_FLAG>());

        try
        {
            for (var i = 0; i < actions.Length; i++)
            {
                Marshal.StructureToPtr(actions[i], actionsPtr + i * actionSize, false);
            }

            var fa = new SERVICE_FAILURE_ACTIONS
            {
                dwResetPeriod = 86_400,
                lpRebootMsg = null,
                lpCommand = null,
                cActions = (uint)actions.Length,
                lpsaActions = actionsPtr,
            };
            Marshal.StructureToPtr(fa, faPtr, false);
            ChangeServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS, faPtr);

            var flag = new SERVICE_FAILURE_ACTIONS_FLAG { fFailureActionsOnNonCrashFailures = true };
            Marshal.StructureToPtr(flag, flagPtr, false);
            ChangeServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, flagPtr);
        }
        finally
        {
            Marshal.FreeHGlobal(flagPtr);
            Marshal.FreeHGlobal(faPtr);
            Marshal.FreeHGlobal(actionsPtr);
        }
    }

    private static void GrantInteractiveUserStartStopRights(IntPtr svc)
    {
        QueryServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, null, 0, out var bytesNeeded);
        if (bytesNeeded == 0) return;

        var buffer = new byte[bytesNeeded];
        if (!QueryServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, buffer, bytesNeeded, out _))
        {
            return;
        }

        var sd = new RawSecurityDescriptor(buffer, 0);
        var dacl = sd.DiscretionaryAcl ?? new RawAcl(2, 1);
        var interactiveSid = new SecurityIdentifier(WellKnownSidType.InteractiveSid, null);
        var accessMask = (int)(SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS | SERVICE_INTERROGATE | SERVICE_START | SERVICE_STOP | READ_CONTROL);

        // Remove any prior matching ACE for InteractiveSid to stay idempotent
        for (var i = dacl.Count - 1; i >= 0; i--)
        {
            if (dacl[i] is CommonAce ace && ace.SecurityIdentifier == interactiveSid)
            {
                dacl.RemoveAce(i);
            }
        }

        dacl.InsertAce(
            dacl.Count,
            new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, accessMask, interactiveSid, isCallback: false, opaque: null)
        );
        sd.DiscretionaryAcl = dacl;

        var outBuffer = new byte[sd.BinaryLength];
        sd.GetBinaryForm(outBuffer, 0);
        SetServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, outBuffer);
    }

    private static bool QueryHasInteractiveStartStopRights(IntPtr svc)
    {
        QueryServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, null, 0, out var bytesNeeded);
        if (bytesNeeded == 0) return false;

        var buffer = new byte[bytesNeeded];
        if (!QueryServiceObjectSecurity(svc, DACL_SECURITY_INFORMATION, buffer, bytesNeeded, out _))
        {
            return false;
        }

        var sd = new RawSecurityDescriptor(buffer, 0);
        if (sd.DiscretionaryAcl is null) return false;

        var interactiveSid = new SecurityIdentifier(WellKnownSidType.InteractiveSid, null);
        var usersSid = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
        var requiredBits = (int)(SERVICE_START | SERVICE_STOP);

        foreach (var genericAce in sd.DiscretionaryAcl)
        {
            if (genericAce is CommonAce ace &&
                ace.AceQualifier == AceQualifier.AccessAllowed &&
                (ace.SecurityIdentifier == interactiveSid || ace.SecurityIdentifier == usersSid) &&
                (ace.AccessMask & requiredBits) == requiredBits)
            {
                return true;
            }
        }
        return false;
    }

    private static void QueryConfigDetails(IntPtr svc, out string startType, out string account, out string? binaryPath)
    {
        startType = "Unknown";
        account = "Unknown";
        binaryPath = null;

        QueryServiceConfigW(svc, IntPtr.Zero, 0, out var bytesNeeded);
        if (Marshal.GetLastWin32Error() != ERROR_INSUFFICIENT_BUFFER || bytesNeeded == 0)
        {
            return;
        }

        var ptr = Marshal.AllocHGlobal((int)bytesNeeded);
        try
        {
            if (!QueryServiceConfigW(svc, ptr, bytesNeeded, out _))
            {
                return;
            }

            var cfg = Marshal.PtrToStructure<QUERY_SERVICE_CONFIG>(ptr);
            startType = cfg.dwStartType switch
            {
                SERVICE_AUTO_START => "Automatic",
                SERVICE_DEMAND_START => "Manual",
                SERVICE_DISABLED => "Disabled",
                SERVICE_BOOT_START => "Boot",
                SERVICE_SYSTEM_START => "System",
                _ => $"Other({cfg.dwStartType})",
            };
            account = string.IsNullOrWhiteSpace(cfg.lpServiceStartName) ? "LocalSystem" : cfg.lpServiceStartName;
            binaryPath = cfg.lpBinaryPathName;
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    private static bool QueryHasRestartRecovery(IntPtr svc)
    {
        QueryServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS, IntPtr.Zero, 0, out var bytesNeeded);
        if (bytesNeeded == 0) return false;

        var ptr = Marshal.AllocHGlobal((int)bytesNeeded);
        try
        {
            if (!QueryServiceConfig2W(svc, SERVICE_CONFIG_FAILURE_ACTIONS, ptr, bytesNeeded, out _))
            {
                return false;
            }

            var fa = Marshal.PtrToStructure<SERVICE_FAILURE_ACTIONS>(ptr);
            if (fa.cActions == 0 || fa.lpsaActions == IntPtr.Zero)
            {
                return false;
            }

            var actionSize = Marshal.SizeOf<SC_ACTION>();
            for (var i = 0; i < fa.cActions; i++)
            {
                var action = Marshal.PtrToStructure<SC_ACTION>(fa.lpsaActions + i * actionSize);
                if (action.Type == 1 /* SC_ACTION_RESTART */)
                {
                    return true;
                }
            }
            return false;
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct QUERY_SERVICE_CONFIG
    {
        public uint dwServiceType;
        public uint dwStartType;
        public uint dwErrorControl;
        public string? lpBinaryPathName;
        public string? lpLoadOrderGroup;
        public uint dwTagId;
        public string? lpDependencies;
        public string? lpServiceStartName;
        public string? lpDisplayName;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SERVICE_DESCRIPTION
    {
        public string? lpDescription;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_DELAYED_AUTO_START_INFO
    {
        [MarshalAs(UnmanagedType.Bool)]
        public bool fDelayedAutostart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SC_ACTION
    {
        public int Type;
        public uint Delay;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SERVICE_FAILURE_ACTIONS
    {
        public uint dwResetPeriod;
        public string? lpRebootMsg;
        public string? lpCommand;
        public uint cActions;
        public IntPtr lpsaActions;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_FAILURE_ACTIONS_FLAG
    {
        [MarshalAs(UnmanagedType.Bool)]
        public bool fFailureActionsOnNonCrashFailures;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenSCManagerW(string? machineName, string? databaseName, uint dwAccess);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenServiceW(IntPtr hSCManager, string lpServiceName, uint dwDesiredAccess);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateServiceW(
        IntPtr hSCManager,
        string lpServiceName,
        string lpDisplayName,
        uint dwDesiredAccess,
        uint dwServiceType,
        uint dwStartType,
        uint dwErrorControl,
        string lpBinaryPathName,
        string? lpLoadOrderGroup,
        IntPtr lpdwTagId,
        string? lpDependencies,
        string? lpServiceStartName,
        string? lpPassword);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ChangeServiceConfigW(
        IntPtr hService,
        uint dwServiceType,
        uint dwStartType,
        uint dwErrorControl,
        string? lpBinaryPathName,
        string? lpLoadOrderGroup,
        IntPtr lpdwTagId,
        string? lpDependencies,
        string? lpServiceStartName,
        string? lpPassword,
        string? lpDisplayName);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ChangeServiceConfig2W(IntPtr hService, uint dwInfoLevel, IntPtr lpInfo);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceConfigW(IntPtr hService, IntPtr lpServiceConfig, uint cbBufSize, out uint pcbBytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceConfig2W(IntPtr hService, uint dwInfoLevel, IntPtr lpBuffer, uint cbBufSize, out uint pcbBytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceObjectSecurity(
        IntPtr hService,
        int dwSecurityInformation,
        byte[]? lpSecurityDescriptor,
        uint cbBufSize,
        out uint pcbBytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetServiceObjectSecurity(
        IntPtr hService,
        int dwSecurityInformation,
        byte[] lpSecurityDescriptor);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteService(IntPtr hService);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr hSCObject);
}
