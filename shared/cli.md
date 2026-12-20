# Cor3HwLogger.Service CLI Contract

`Cor3HwLogger.Service.exe` runs as the Windows Service (`Cor3HwLogger`) when started without arguments by the Windows Service Control Manager (SCM). When invoked with a CLI verb, it performs management, diagnostic, or console development actions.

## Paths

- **Program install path:** `C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe`
- **Data directory:** `C:\ProgramData\Cor3HwLogger\`
  - `cor3hwlogger.db` — SQLite WAL database (written by service, read-only for Users)
  - `config.json` — Collection settings (Users-writable; validated as untrusted input)
  - `live.json` — Atomic snapshot of all live hardware sensors
  - `live.heartbeat` — Users-writable heartbeat file touched by the app when the Sensors tab is open
  - `available-sensors.json` — First-run hardware sensor dump for reference/ground-truth verification
  - `logs\` — Rolling service log files

## CLI Verbs

| Verb | Elevation Required | Description |
| :--- | :--- | :--- |
| `run [--data-dir <path>]` | Recommended (for ring-0 CPU/SuperIO sensors) | Run collector interactively in the console, printing ticks and writing `cor3hwlogger.db` and `live.json`. |
| `install [--no-user-start-stop]` | **Yes** | Idempotent install & repair: copies binary to `C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe`, registers service `Cor3HwLogger` (LocalSystem, Automatic start, restart-on-failure recovery), sets `C:\ProgramData\Cor3HwLogger\` ACLs (Users read folder, Users modify `config.json` and `live.heartbeat`), optionally grants Interactive Users start/stop permission on `Cor3HwLogger` (default on unless `--no-user-start-stop`), checks/installs kernel driver prerequisite if bundled or available, and starts the service. |
| `install-driver` | **Yes** | Installs the PawnIO kernel driver prerequisite (`winget install --id namazso.PawnIO --silent --accept-package-agreements --accept-source-agreements` or bundled installer if present) and starts the driver. |
| `uninstall [--delete-data]` | **Yes** | Stops and unregisters the `Cor3HwLogger` service and removes `C:\Program Files\Cor3HwLogger\`. Preserves `C:\ProgramData\Cor3HwLogger\` unless `--delete-data` is explicitly passed. |
| `start` | No (if Interactive user SDDL granted) / Yes otherwise | Starts the `Cor3HwLogger` Windows service and waits up to 20 s for `Running` state. |
| `stop` | No (if Interactive user SDDL granted) / Yes otherwise | Stops the `Cor3HwLogger` Windows service and waits up to 20 s for `Stopped` state. |
| `restart` | No (if Interactive user SDDL granted) / Yes otherwise | Stops (if running) and starts the `Cor3HwLogger` Windows service. |
| `status [--data-dir <path>]` | No | Prints a machine-readable JSON health report to `stdout` and exits with `0`. |
| `version` | No | Prints the service semantic version string and exits with `0`. |

## Exit Codes

| Code | Name | Meaning |
| :--- | :--- | :--- |
| `0` | `Ok` | Action completed successfully. |
| `1` | `GeneralError` | Unexpected runtime error (details written to stderr / log). |
| `2` | `InvalidArguments` | Unknown verb or invalid flag. |
| `3` | `ElevationRequired` | Command modifies system/service state and process is not elevated. |
| `4` | `ServiceNotInstalled` | `start`, `stop`, or `restart` invoked when `Cor3HwLogger` is not registered. |
| `5` | `ServiceTimeoutOrScmError` | Service failed to reach target state within timeout or SCM rejected control. |
| `6` | `FileOrAclError` | Failed to copy service binary or apply directory/file ACLs. |
| `7` | `DriverInstallError` | Kernel driver prerequisite installation failed. |

## `status` JSON Output Shape

```json
{
  "serviceName": "Cor3HwLogger",
  "serviceVersion": "0.1.0",
  "installed": true,
  "state": "Running",
  "startType": "Automatic",
  "account": "LocalSystem",
  "binaryPath": "C:\\Program Files\\Cor3HwLogger\\Cor3HwLogger.Service.exe",
  "expectedBinaryPath": "C:\\Program Files\\Cor3HwLogger\\Cor3HwLogger.Service.exe",
  "binaryPathMatches": true,
  "recoveryConfigured": true,
  "userStartStopGranted": true,
  "driverKind": "PawnIO",
  "driverPresent": true,
  "driverRunning": true,
  "driverDetail": "PawnIO service registered and running.",
  "dataDir": "C:\\ProgramData\\Cor3HwLogger",
  "aclsOk": true,
  "aclDetail": "Data directory readable; config.json and live.heartbeat writable by Users.",
  "databaseExists": true,
  "databaseWritable": true,
  "databaseSizeBytes": 8388608,
  "firstSampleMs": 1734600000000,
  "lastSampleMs": 1734620000000,
  "lastSampleAgeSeconds": 2.4,
  "sampleIntervalSeconds": 5,
  "dataFlowing": true
}
```
