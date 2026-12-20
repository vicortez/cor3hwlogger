# Cor3HwLogger: Technical Deep Dive & Engineering Retrospective

This document is a complete technical guide to **Cor3HwLogger** for developers who want to understand how the system works under the hood, why each architectural and library decision was made, and what empirical lessons were uncovered while building, probing, benchmarking, and packaging V1/v0.2.

Companion documents:
- [cor3hwlogger-architecture.md](./cor3hwlogger-architecture.md) — Original V1 product specification and V2 parking lot.
- [release-process.md](./release-process.md) — Independent versioning, test/check suite, artifact generation, and GitHub release workflow.
- [showcase/showcase.md](./showcase/showcase.md) — Visual walkthrough of the user interface.
- [../shared/cli.md](../shared/cli.md) — Service CLI verbs, exit codes, and `status` JSON contract.

---

## 1. System Topology & Core Design Principles

Cor3HwLogger solves a deceptively tricky Windows systems problem: **reading low-level hardware registers (CPU SMU/MSR thermals, motherboard Super I/O fan headers, disk SMART attributes) requires kernel-driver access and `Administrator` / `LocalSystem` privileges, whereas a desktop dashboard should run as a normal unprivileged user and remain usable even when the collector is stopped.**

To keep the privilege boundary narrow and failure modes simple, the system is split into two strictly decoupled processes that share **no custom IPC, no sockets, and no named pipes**—only well-defined files inside `C:\ProgramData\Cor3HwLogger\`:

```mermaid
flowchart LR
  subgraph S0["Session 0 (LocalSystem)"]
    SVC["Cor3HwLogger.Service (.NET 8)<br/>LibreHardwareMonitorLib 0.9.6"]
    DRV["PawnIO Kernel Driver<br/>(namazso.PawnIO v2.2)"]
    SVC <-->|"IOCTL ring-0<br/>signed bytecode"| DRV
  end

  subgraph DATA["C:/ProgramData/Cor3HwLogger (NTFS ACL Boundary)"]
    DB[("cor3hwlogger.db<br/>SQLite WAL")]
    LIVE["live.json<br/>(atomic rename)"]
    CFG["config.json<br/>(Users-writable)"]
    HB["live.heartbeat<br/>(Users-writable)"]
  end

  subgraph USER["Interactive User Session (Unprivileged)"]
    RUST["Tauri v2 Rust Backend<br/>rusqlite (RO) + windows SCM"]
    UI["React 18 + TypeScript + uPlot"]
    UI <-->|"Tauri invoke()"| RUST
  end

  SVC -->|"Batched TX every N s"| DB
  SVC -->|"1s (live) or N s snapshot"| LIVE
  SVC -.->|"Untrusted validation + hot reload"| CFG
  SVC -.->|"Checks mtime < 15s"| HB

  RUST -->|"Read-only B-tree scan"| DB
  RUST -->|"Reads snapshot"| LIVE
  RUST -->|"In-place truncate/write"| CFG
  RUST -->|"Touches every 4s on Sensors tab"| HB
  RUST -.->|"Win32 SCM query (RO)<br/>ShellExecuteExW runas (fixed verbs)"| SVC
```

### Key Architectural Invariants

1. **Zero-IPC historical resilience:** Because `Cor3HwLogger.App` reads `cor3hwlogger.db` directly via `rusqlite` in read-only mode, browsing multi-year history works identically whether the Windows Service is running, stopped, or uninstalled.
2. **One-way trust boundary:** `LocalSystem` never trusts `C:\ProgramData\Cor3HwLogger\config.json`. Even though `config.json` is writable by standard users so toggling sensors requires no UAC prompt, the service treats it as hostile input—enforcing byte-size caps, JSON nesting limits, numeric clamping, and strict identifier regex validation, and retaining the last known-good configuration on any error.
3. **Strict V1 scope with V2-ready storage:** No session detection, adaptive sampling, or rollups exist in V1, but timestamps are 64-bit UTC Unix epoch milliseconds (`INTEGER`), sensors are keyed by stable LibreHardwareMonitor path identifiers, configuration mutations are recorded in `config_change`, and migrations are versioned via `PRAGMA user_version = 1`.

---

## 2. Exploration, Ground-Truth Probing & Rejected False Leads

Several critical design details were discovered during initial build exploration on the target machine (`VIC-PC2`: **AMD Ryzen 7 5800X3D**, **NVIDIA GeForce RTX 3060**, Windows 10/11 x64) rather than assumed from documentation.

### 2.1 Toolchain Provisioning & Framework Pinning

- **User-local .NET 8 SDK discovery:** Initial probing showed `C:\Program Files\dotnet\dotnet.exe` had `.NET 8.0.34` runtimes installed (`Microsoft.NETCore.App` and `Microsoft.WindowsDesktop.App`), but **zero SDKs**. Rather than requiring system-wide elevation just to compile, we provisioned `.NET SDK 8.0.428` locally into `%USERPROFILE%\.dotnet` via Microsoft's `dotnet-install.ps1` and taught `resolveDotnetExe()` in `scripts/dev-service.mjs` to probe `DOTNET_EXE`, `%USERPROFILE%\.dotnet\dotnet.exe` (verifying `--list-sdks` is non-empty), and finally `PATH`.
- **Rust toolchain pinning:** The machine's active default `rustc` was `1.76.0`, which is below Tauri v2's `>= 1.77.2` minimum, while `rustup toolchain list` revealed `1.99.1-x86_64-pc-windows-msvc` was already installed locally. Adding `rust-toolchain.toml` (`channel = "1.99.1"`) in `app/src-tauri/` and `tools/seed-db/`—backed by automatic version detection in `scripts/build-all.mjs`—made builds deterministic without mutating the developer's global default Rust toolchain.
- **`net8.0-windows` & NuGet version trap:** Running unpinned `dotnet add package` resolved `Microsoft.Extensions.Hosting.WindowsServices` `11.0.1` (targeting `.NET 10+`), triggering `NU1605` package downgrade errors against `8.0.1`. We pinned `Microsoft.Extensions.*`, `Microsoft.Data.Sqlite`, and `System.ServiceProcess.ServiceController` to `8.0.*` and targeted `net8.0-windows` across all three `.csproj` files so Windows ACLs, `ServiceController`, and EventLog APIs compile with zero `CA1416` platform warnings.

### 2.2 Reflecting on `LibreHardwareMonitorLib 0.9.6` vs. Search Hallucinations

Initial web searches for `LibreHardwareMonitorLib 0.9.6` and `PawnIO` returned code snippets claiming the library exposed `LibreHardwareMonitor.KernelDriver.HardwareDriver.Kind = HardwareDriverKind.PawnIo` and `Computer.IsCoolerEnabled = true`.

Instead of trusting external summaries, we inspected the actual NuGet package binary (`runtimes/win-x64/lib/net8.0/LibreHardwareMonitorLib.dll`, 1.21 MB vs. the 350 KB reference assembly) via .NET reflection (`Assembly.LoadFrom`, `GetManifestResourceNames()`, `GetExportedTypes()`) and its accompanying `LibreHardwareMonitorLib.xml` documentation:

1. **No `HardwareDriver.Kind` namespace exists.** `LibreHardwareMonitorLib 0.9.6` embeds **12 compiled PawnIO bytecode modules** directly as assembly manifest resources:
   - `AMDFamily0F.bin`, `AMDFamily10.bin`, `AMDFamily17.bin`, `RyzenSMU.bin`
   - `IntelMSR.bin`
   - `IsaBridgeEC.bin`, `LpcACPIEC.bin`, `LpcCrOSEC.bin`, `LpcIO.bin`
   - `SmbusI801.bin`, `SmbusNCT6793.bin`, `SmbusPIIX4.bin`
2. **Public `LibreHardwareMonitor.PawnIo.PawnIo` API:** Reflection revealed static properties `PawnIo.IsInstalled` (`bool`), `PawnIo.Version` (`System.Version`), and `PawnIo.IsLoaded` (`bool`). Testing them in an unprivileged process confirmed `PawnIo.IsInstalled` safely checks installation status without throwing `UnauthorizedAccessException`.
3. **No `Computer.IsCoolerEnabled` property exists:** Hardware coolers are enumerated under `IsControllerEnabled = true`.
4. **PawnIO installer flags & distribution:** Inspecting `winget show --id namazso.PawnIO` verified PawnIO `2.2.0` (`PawnIO_setup.exe`, SHA-256 `1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032`, `Offline Distribution Supported: true`). Its silent CLI flags are `-install -silent` (not NSIS `/S`), returning Win32 DOS error codes `0` (`ERROR_SUCCESS`) or `3010` (`ERROR_SUCCESS_REBOOT_REQUIRED`).

### 2.3 Four Hardware Quirks Discovered by Probing the Real Machine

Running `node scripts/dev-service.mjs run --ticks 2` on the target desktop produced a 107-sensor, 1,191-line `available-sensors.json` dump. Inspecting every line of that dump uncovered four concrete hardware quirks:

| Discovery on `VIC-PC2` | Root Cause in `LibreHardwareMonitorLib 0.9.6` | How Cor3HwLogger Solves It |
| :--- | :--- | :--- |
| **Duplicate identifier `/gpu-nvidia/0/load/3` on RTX 3060** | LHM emits `/gpu-nvidia/0/load/3` twice on NVIDIA GPUs: once for `"GPU Bus"` (NVAPI) and once for `"GPU Memory"` (NVML). Without disambiguation, React keys collide, `sensor.name` flips every tick, and `INSERT OR REPLACE` overwrites samples. | `LhmHardwareReader.DisambiguateIdentifier()` tracks seen IDs per pass and appends a deterministic slug (`"/gpu-nvidia/0/load/3-gpu-memory"`), which still conforms to `ConfigValidator`'s identifier regex. |
| **Bogus `0 °C`, `0 W`, `0 MHz`, and `1.55 V` on Ryzen 7 5800X3D without PawnIO** | When ring-0 SMU/MSR reads fail (driver missing or unprivileged), `Amd17Cpu` reads raw `0` registers instead of returning `null`—computing `0 °C` for `Core (Tctl/Tdie)`, `0 W` for `Package`, `0 MHz` for effective clocks, and `1.55 V` for `Core VID` (`1.55 - 0.00625 * 0`). Recording `0 °C` would permanently corrupt historical `min–max` chart bands. Meanwhile, `GPU Fan 1 = 0 RPM` at 37 °C idle is a **real physical zero** (zero-RPM fan stop). | `LhmHardwareReader.SanitizeReading()` checks `ring0Available` (`DriverPresent && DriverRunning && IsElevated`). When `false`, CPU `Temperature`, `Power`, `Clock`, and `Voltage` readings are converted to `null` (skipped by SQLite), while valid `0 RPM` GPU fan-stop and `0 %` load readings are preserved. Impossible `Clock <= 0` glitches are always suppressed. |
| **`Virtual Memory` (`/vram/*`) mixed into `HardwareType.Memory`** | LHM exposes two `Memory` hardware nodes: `Total Memory` (`/ram/*`, physical RAM) and `Virtual Memory` (`/vram/*`, Windows commit limit/pagefile—not GPU VRAM). | `SensorUnitsAndDefaults.IsRecommendedDefault()` explicitly excludes `/vram/` and `"Virtual"` hardware names so defaults track physical RAM (`Memory Used` + `Memory %`). |
| **Missing `Storage` SMART & `SuperIO` fans in unprivileged dumps** | Opening `\\.\PhysicalDriveN` for NVMe/SMART temperatures and reading Super I/O chips requires Administrator rights. An initial unprivileged console probe wrote an incomplete `available-sensors.json`. | `LiveFeedWriter.WriteFirstRunAvailableSensorsIfMissing()` records `isElevated` and `driverStatus.driverRunning` inside `available-sensors.json`, and automatically upgrades the dump once when the service first runs elevated with PawnIO active. |

A fifth subtlety surfaced visually when capturing dashboard screenshots: alphabetical ordering placed `CCD1 (Tdie)` ahead of `Core (Tctl/Tdie)` on Ryzen CPUs, so a single regex `/(tctl|tdie|package)/i` matched `CCD1 (Tdie)` first on initial launch. Splitting `selectDefaultSensors()` in `GraphsTab.tsx` to match `/tctl/i` before `/(tdie|package)/i` guaranteed Ryzen's primary `Core (Tctl/Tdie)` sensor is always prioritized.

---

## 3. Technology Stack & Library Rationale

| Layer | Library / API | Version | Why It Was Chosen (and Alternatives Rejected) |
| :--- | :--- | :--- | :--- |
| **Hardware Telemetry** | `LibreHardwareMonitorLib` + `PawnIO` | `0.9.6` / `2.2.0` | Standard open-source sensor library for Windows `.NET`; `0.9.6` replaces vulnerable/Defender-blocked `WinRing0.sys` with signed scriptable `PawnIO` modules. |
| **Service Host** | `Microsoft.Extensions.Hosting.WindowsServices` | `8.0.1` | Native `.NET 8` `BackgroundService` integration with Windows SCM (`WindowsServiceHelpers.IsWindowsService()`), allowing one `.exe` to serve both Session-0 SCM execution and interactive CLI verbs. |
| **Service SQLite** | `Microsoft.Data.Sqlite` | `8.0.11` | Lightweight ADO.NET wrapper over `e_sqlite3`. Opened as a single long-lived connection with **`Pooling = false`** so closing `SqliteStore` immediately releases file locks during service stop/uninstall. |
| **Service Logging** | `Serilog` (`File` + `Console` + `EventLog`) | `8.0.0` / `6.0.0` / `4.0.0` | Daily rolling logs in `C:\ProgramData\Cor3HwLogger\logs\cor3hwlogger-.log` (14-day retention, 10 MB cap, `shared: true`) plus Windows Application Event Log entries for Session-0 startup/fatal diagnostics. |
| **Sleep / Resume** | Win32 `powrprof.dll` (`PowerRegisterSuspendResumeNotification`) | Win32 ABI | `Microsoft.Win32.SystemEvents.PowerModeChanged` relies on a hidden WinForms HWND message pump that **does not run in Session 0 services** (and failed compilation without extra WinForms/SystemEvents dependencies). `DEVICE_NOTIFY_CALLBACK` works directly in Session 0 without a window handle, backed up by monotonic-vs-wall-clock jump detection. |
| **Service SCM & ACLs** | Win32 `advapi32.dll` P/Invoke + `System.Security.AccessControl` | Win32 ABI | Avoids shelling out to `sc.exe` or `icacls.exe`, whose text outputs are localized on non-English Windows installations. Gives exact Win32 error codes and direct binary manipulation of service failure actions and SDDL DACLs. |
| **Desktop Shell** | `Tauri` | `2.2` (`2.13` resolved) | Tiny native WebView2 footprint (~34 MB single installer even with the self-contained `.NET 8` service bundled inside), strong Rust systems access, and built-in NSIS packaging hooks. |
| **App SQLite** | `rusqlite` (`features = ["bundled"]`) | `0.32` | Compiles modern SQLite C amalgamation directly into the Rust binary (independent of host DLLs), supporting read-only WAL shared-memory mapping (`SQLITE_SHM_RDONLY`) and prepared statement caching. |
| **App Win32 / UAC** | `windows` crate | `0.58` | Official Microsoft Rust bindings for `OpenSCManagerW`, `QueryServiceStatus`, `QueryServiceConfigW`, `QueryServiceConfig2W`, and `ShellExecuteExW` (`runas` elevation with process wait handle). Note: `SHELLEXECUTEINFOW` embeds an `HKEY` field, so `Win32_System_Registry` must be enabled alongside `Win32_UI_Shell`. |
| **Charts** | `uPlot` | `1.6.31` | Immediate-mode HTML5 Canvas time-series engine (~45 KB). Unlike SVG/DOM chart libraries (Recharts, Victory) or heavy canvas wrappers, `uPlot` renders thousands of bucketed points + custom `min–max` bands across 6 synchronized panes at 60 fps with sub-millisecond in-place `setData` redraws. |
| **UI & Icons** | `React` + `TypeScript` + `Vite` + `lucide-react` | `18.3` / `5.7` / `6.4` | Fast strict-typed frontend (~86 KB gzipped total production bundle including React, uPlot, and icons). |
| **Build & Dev Bridge** | `Node.js` (`node:sqlite`, `node:zlib`, `node:crypto`) | `24.0+` | Repo convention uses Node v24 `.mjs` scripts (no PowerShell build scripts). Node v24's built-in `node:sqlite` (`DatabaseSync`) also powers a zero-dependency Vite dev middleware so the React UI can be developed in standard Chrome/Edge DevTools outside Tauri. |

---

## 4. Collector Service Internals (`service/`)

The `.NET 8` solution (`service/Cor3HwLogger.sln`) is divided into:
- **`Cor3HwLogger.Core`**: Hardware abstraction (`IHardwareReader`, `LhmHardwareReader`), untrusted config validation (`ConfigValidator`), default sensor heuristics (`SensorUnitsAndDefaults`), SQLite WAL storage (`SqliteStore`), atomic live snapshot & heartbeat handling (`LiveFeedWriter`), collection loop (`CollectorEngine`), and Win32 SCM/ACL/driver installer (`ServiceAdministration`).
- **`Cor3HwLogger.Service`**: CLI verb router (`Program.cs`) and `BackgroundService` host (`CollectorWorker` in `Worker.cs`).
- **`Cor3HwLogger.Tests`**: 14 xUnit unit and integration tests (`Cor3HwLoggerCoreTests.cs`).

### 4.1 Dual-Cadence Collection Loop (`CollectorEngine.cs`)

A key conflict in hardware monitoring is that **database logging wants a relaxed cadence** (e.g., every `5 s`–`30 s` to keep CPU usage near zero and disk growth predictable), whereas **interactive sensor validation against HWiNFO/RTSS wants `~1 s` live updates** across *all* sensors—including disabled ones.

`CollectorEngine.RunAsync` resolves this using an event-driven sleep loop coordinated by a `FileSystemWatcher` and a `SemaphoreSlim(0, 1)` (`_wakeSignal`):

1. **Database write schedule (`nextSampleMonoMs`):** Tracked on the monotonic clock (`Environment.TickCount64`), never the wall clock, so NTP adjustments or DST shifts cannot stall or double-fire database ticks. Database commits **strictly** follow `sampleIntervalSeconds`, never the 1-second live rate.
2. **Heartbeat-driven 1-second live mode:** `LiveFeedWriter.IsLiveModeActive` checks `C:\ProgramData\Cor3HwLogger\live.heartbeat`. While the **Sensors** tab is open in the app, the frontend touches `live.heartbeat` every `4 s`. As long as `(utcNow - heartbeatMtimeUtc) <= 15 s`, `liveModeActive` is `true` and the loop sleeps at most `1000 ms` between `live.json` refreshes.
3. **Zero-wakeup idle sleep & instant `<50 ms` wakeup:** When the **Sensors** tab is closed (`liveModeActive == false`), the engine sleeps for the full remaining `msUntilDbSample` (up to `60 s` chunks). However, `FileSystemWatcher` watches `C:\ProgramData\Cor3HwLogger\` for writes to `config.json` or `live.heartbeat` and signals `_wakeSignal` (followed by a `35 ms` settle debounce). Consequently:
   - When the app is closed, the service performs **zero intermediate wakeups** between sample ticks.
   - The instant the user opens the **Sensors** tab or clicks **Apply**, the service wakes within `~35–50 ms`, reloads `config.json` or enters `1 s` live mode, and rewrites `live.json` immediately.

### 4.2 Atomic `live.json` & Effective Config Echo

`LiveFeedWriter.WriteLiveAtomically` serializes `LiveSnapshot` to `live.json.tmp.<pid>`, flushes the stream, and calls `File.Move(tmpPath, livePath, overwrite: true)` with a 5-attempt exponential retry (`15 ms * attempt`) in case the desktop app briefly holds `live.json` open while reading.

`live.json` includes an `effectiveConfig` block (`sampleIntervalSeconds`, `enabledSensors`, `appliedAtMs`, `usingDefaultSensors`, `lastConfigError`). When the user clicks **Apply** on the Sensors tab, the UI watches `effectiveConfig` in subsequent `live.json` snapshots until the service echoes back the exact interval and sensor set—giving genuine end-to-end confirmation that `LocalSystem` hot-reloaded the change.

### 4.3 Untrusted `config.json` Security Validation (`ConfigValidator.cs`)

Because `config.json` is writable by unprivileged local users and parsed by a `LocalSystem` service, `ConfigValidator` enforces seven layers of defense:

1. **Pre-allocation size check:** Rejects any file `> 256 KB` (`262,144` bytes) via `FileInfo.Length` and `FileStream.Length` before allocating a buffer.
2. **Concurrent-write retry:** Because `Cor3HwLogger.App` truncates and writes `config.json` in-place (see §5.2), `ValidateFile` retries up to 3 times (`40 ms` backoff) if it observes a transient `0`-byte window mid-save.
3. **JSON parser hardening:** Strips UTF-8 BOM if present and parses with `JsonDocumentOptions { MaxDepth = 8, CommentHandling = Skip, AllowTrailingCommas = true }` to block deeply nested stack/allocation attacks.
4. **Schema version check:** Rejects any `schemaVersion != 1`.
5. **Interval clamping:** Requires numeric `sampleIntervalSeconds` (rejecting strings/objects/NaN) and clamps integers/floats to `[1, 300]` (default `5`).
6. **Identifier allowlist regex:** `enabledSensors` (capped at `2048` items, deduplicated) must contain only strings of length `3..128` matching `^/[a-zA-Z0-9._-]+(/[a-zA-Z0-9._-]+)+$` with explicit rejection of `/../` or `/./` traversal tokens. File paths, shell metacharacters, colons, and backslashes are impossible.
7. **Last-known-good fallback & audit deduplication:** If validation fails, `CollectorEngine` logs a warning, populates `effectiveConfig.lastConfigError` for the UI, and **continues logging with its previous valid config**. When a valid config *does* change, `CollectorEngine` compares it against `SqliteStore.TryGetLatestConfigChange()` before inserting into `config_change`, preventing duplicate audit rows across service restarts or machine reboots.

### 4.4 Sleep/Resume & Fault Isolation

Hardware sensors frequently vanish or throw transient I/O exceptions during PCIe power transitions, USB drive disconnects, or Windows Modern Standby / S3 sleep:
- In `LhmHardwareReader.CollectHardwareRecursive`, every `hardware.Update()`, `sensor.Value` read, and `hardware.SubHardware` traversal is wrapped in its own `try/catch` so a single misbehaving sensor or drive never aborts the rest of the tick.
- `CollectorWorker` registers a Session-0-compatible kernel power callback via `PowerRegisterSuspendResumeNotification(DEVICE_NOTIFY_CALLBACK, ...)` listening for `PBT_APMRESUMEAUTOMATIC` (`0x0012`) and `PBT_APMRESUMESUSPEND` (`0x0007`). In parallel, `CollectorEngine` compares ` wallDeltaMs - monoDeltaMs > 30,000 ms` on every wakeup. Either signal calls `LhmHardwareReader.Reenumerate()`, cleanly closing and reopening LibreHardwareMonitor's `Computer` instance so resumed sensors re-bind properly.

---

## 5. SQLite WAL Storage, Windows ACLs & Multi-Year Query Engineering

### 5.1 Schema & Storage Footprint (`shared/migrations/001_v1_init.sql`)

```sql
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS sensor (
  id          INTEGER PRIMARY KEY,
  identifier  TEXT NOT NULL UNIQUE,   -- e.g. /gpu-nvidia/0/temperature/0
  hardware    TEXT NOT NULL,          -- "NVIDIA GeForce RTX 3060"
  hw_type     TEXT NOT NULL,          -- GpuNvidia | Cpu | Storage | SuperIO | Memory ...
  name        TEXT NOT NULL,          -- "GPU Core"
  kind        TEXT NOT NULL,          -- Temperature | Load | Clock | Fan | Power ...
  unit        TEXT NOT NULL           -- "°C" | "%" | "MHz" | "RPM" | "W" | "GB" | "MB" | "B/s"
);

CREATE TABLE IF NOT EXISTS sample (
  sensor_id   INTEGER NOT NULL REFERENCES sensor(id),
  ts          INTEGER NOT NULL,       -- UTC Unix epoch milliseconds
  value       REAL    NOT NULL,
  PRIMARY KEY (sensor_id, ts)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_sample_ts ON sample(ts);

CREATE TABLE IF NOT EXISTS config_change (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  interval_s  INTEGER NOT NULL,
  sensors     TEXT NOT NULL           -- JSON array of enabled identifiers
);
```

Why **`WITHOUT ROWID`** on `sample`?
- A standard SQLite table stores a hidden 64-bit `rowid` B-tree plus a separate secondary unique index B-tree for `(sensor_id, ts)`—doubling write amplification and disk usage (~35–45 bytes/row).
- Declaring `PRIMARY KEY (sensor_id, ts) WITHOUT ROWID` turns the table itself into a single **clustered B-tree sorted first by `sensor_id`, then by `ts` ascending**. Each sample occupies roughly **16–20 bytes on disk** (including `idx_sample_ts` overhead), and every chart query for a given sensor across `[from_ms, to_ms]` becomes a contiguous sequential leaf-page scan!
- `sensor` rows are created lazily the first time a sensor is enabled or logged (`EnsureSensorRowLocked`), keeping `sensor` clean of disabled clutter while preserving historical rows forever if a sensor is later disabled or hardware is swapped.
- All readings for a tick are written in **one single SQLite transaction** using a prepared statement, with a passive `PRAGMA wal_checkpoint(PASSIVE)` every 60 batches.

### 5.2 The Windows SQLite WAL + Read-Only Directory Gotcha

Combining **SQLite WAL mode** (`PRAGMA journal_mode = WAL`) with **strict NTFS least-privilege permissions** on Windows involves a subtle trap that causes `SQLITE_CANTOPEN` or `SQLITE_READONLY` if not engineered carefully:

1. **The NTFS permission boundary:** By design, `C:\ProgramData\Cor3HwLogger\` disables inherited permissive `C:\ProgramData` write rules (`SetAccessRuleProtection(isProtected: true, preserveInheritance: false)`). `SYSTEM` and `Administrators` get `FullControl`, while `BUILTIN\Users` gets only **`ReadAndExecute`** on the directory—preventing unprivileged processes from deleting or replacing `cor3hwlogger.db` or `live.json`.
2. **Why single-file writes must truncate in-place:** `ConfigureDataDirectoryAndAcls()` pre-creates `config.json` and `live.heartbeat` during `install` and attaches explicit `Read | Write | Synchronize` ACEs for `BUILTIN\Users` onto those two files. Because `Users` lack `CreateFiles` on the parent directory, `Cor3HwLogger.App` (`app/src-tauri/src/files.rs`) opens `config.json` and `live.heartbeat` with `OpenOptions::new().write(true).create(true).truncate(true)` (writing in-place) rather than creating a temporary sibling file and renaming it.
3. **Why WAL readers care about `-shm`:** Normally, SQLite WAL readers coordinate with writers by memory-mapping `cor3hwlogger.db-shm`. On Windows (`winShmMap` in SQLite 3.22+), when an unprivileged `SQLITE_OPEN_READ_ONLY` reader gets `ERROR_ACCESS_DENIED` opening `cor3hwlogger.db-shm` for read/write, SQLite automatically falls back to a read-only shared-memory mapping (`SQLITE_SHM_RDONLY`)—**provided `cor3hwlogger.db-wal` and `cor3hwlogger.db-shm` already exist on disk** (which is always true while `Cor3HwLogger.Service` is running!).
4. **What happens when the service stops?** If the service simply ran `PRAGMA wal_checkpoint(TRUNCATE)` and closed the DB, SQLite would delete `-wal` and `-shm` *while leaving bytes 18 and 19 of the `cor3hwlogger.db` file header set to `2` (WAL mode)*. An unprivileged user opening `cor3hwlogger.db` in a read-only directory while the service is stopped would then fail because SQLite sees the WAL header flag and tries to create a new `-shm` file in a folder where `Users` cannot create files!
5. **Our two-part solution:**
   - **Graceful shutdown (`SqliteStore.Dispose`):** Executes `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;` right before closing the connection (switching back to `WAL` on next service start). That flushes every frame into `cor3hwlogger.db` and resets header bytes 18–19 to `1`, so any standard read-only SQLite connection works cleanly while the service is stopped.
   - **Hard-crash fallback (`db::open_readonly` in Rust & `SqliteStore.InspectHealth` in C#):** Opens with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` and immediately probes `PRAGMA user_version;`. If mapping `-shm` fails (e.g., power loss left header bytes `2` without `-shm`), it seamlessly retries using a read-only immutable URI (`file:<path>?mode=ro&immutable=1` with `SQLITE_OPEN_URI`), ensuring historical graphs always open even after an unclean OS crash.

### 5.3 Sub-Millisecond Extremity Seeks & Zero-Temp-Table Streaming Downsampling

On a multi-year database (tens of millions of rows), naive SQL queries stall for 5–20 seconds. Three specific optimizations in `app/src-tauri/src/db.rs` keep every dashboard query well under `250 ms`:

1. **Split scalar subqueries for global bounds (`query_data_bounds`):**
   In SQLite's query planner, writing `SELECT MIN(ts), MAX(ts) FROM sample;` in a single `SELECT` list **disables SQLite's min/max B-tree extremity optimization** and forces a full scan of `idx_sample_ts`! Splitting them into independent scalar subqueries:
   ```sql
   SELECT
     (SELECT MIN(ts) FROM sample),
     (SELECT MAX(ts) FROM sample),
     (SELECT COUNT(*) FROM sensor);
   ```
   executes two single `O(log N)` B-tree edge seeks (`< 0.2 ms` warm, `19.1 ms` cold on a 1.15 GB database).
2. **Correlated clustered seeks for sensor catalog (`query_sensors`):**
   Instead of `SELECT sensor_id, MIN(ts), MAX(ts) FROM sample GROUP BY sensor_id` (which scans every row in `sample`), `query_sensors` runs correlated `ORDER BY ts ASC LIMIT 1` and `ORDER BY ts DESC LIMIT 1` subqueries per `sensor` row—performing `2 × sensor_count` `O(log N)` seeks on the `WITHOUT ROWID` `(sensor_id, ts)` primary key in `< 1 ms`.
3. **Single-pass Rust streaming bucketer (`query_series`):**
   Instead of asking SQLite to construct a temporary `GROUP BY (ts - ?2) / ?4` B-tree over millions of rows, `query_series` computes `bucket_ms = ceil((to_ms - from_ms) / max_buckets).max(1000)` (default `1200–1400` buckets) and streams `(ts, value)` directly in clustered primary-key order:
   ```sql
   SELECT ts, value
   FROM sample
   WHERE sensor_id = ?1 AND ts >= ?2 AND ts <= ?3
   ORDER BY ts ASC;
   ```
   Because rows emerge from the B-tree already sorted by `ts`, a tight `O(N)` loop in Rust accumulates `min`, `sum / count` (`avg`), and `max` per bucket `b_idx = (ts - from_ms) / bucket_ms` with zero heap/temp-table overhead.

#### Empirical Benchmark (`tools/seed-db`, 3-Year / 30-Sensor / 31.54M-Row / 1.15 GB WAL Database)

| Query | Rows Scanned | Output Buckets | Latency | Spike Preserved? |
| :--- | ---: | ---: | ---: | :--- |
| `get_data_bounds` (cold cache) | 2 B-tree leaves | — | **19.1 ms** | — |
| `get_series` — **24 hours** (GPU + CPU temp) | 1,920 | 934 | **0.3 ms** | Yes (`66.1 °C`) |
| `get_series` — **1 year** (GPU + CPU temp) | 700,800 | 1,660 | **77.1 ms** | Yes (`89.5 °C`) |
| `get_series` — **All time / 3 years** (GPU + CPU temp) | 2,102,400 | 2,800 | **211.4 ms** | Yes (`89.5 °C`) |

---

## 6. How the Tauri App Bundles, Installs & Manages the Service

### 6.1 Packaging & Independent App / Service Versioning

`scripts/build-all.mjs` orchestrates the end-to-end build:
1. Runs `dotnet publish` on `Cor3HwLogger.Service.csproj` (`Release`, `win-x64`, `--self-contained true`, `PublishSingleFile=true`, `IncludeNativeLibrariesForSelfExtract=true`, `EnableCompressionInSingleFile=true`) into `dist/service-publish/`.
2. Copies `Cor3HwLogger.Service.exe` into `app/src-tauri/resources/service/Cor3HwLogger.Service.exe` (which `tauri.conf.json` bundles under `resources/service/* -> service/`), and also writes a standalone release asset `dist/artifacts/Cor3HwLogger.Service_<serviceVersion>_win-x64.exe` + `.sha256` for headless users.
3. Runs `tauri build` to produce the NSIS installer `dist/installers/Cor3HwLogger_<appVersion>_x64-setup.exe`.

**Why App and Service versions are decoupled (`app` at `0.2.0`, `service` at `0.1.0`):**
- UI changes happen far more frequently than collector changes. Forcing a UAC prompt and service restart on every UI release would create unnecessary friction.
- When `Cor3HwLogger.Service.exe install` runs, it copies itself to **`C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe`** and registers the Windows Service against *that* path—completely separate from the Tauri app's `$INSTDIR`.
- During early exploration we initially added `net stop "Cor3HwLogger"` to `app/src-tauri/nsis/installer-hooks.nsh` (`NSIS_HOOK_PREINSTALL`), then realized stopping the service during an app-only installer upgrade was both unnecessary (no file lock exists in `$INSTDIR`) and counterproductive (it left the service stopped until opened). Removing that stop from `installer-hooks.nsh` means double-clicking a new app installer upgrades the desktop app seamlessly in place while background logging never misses a single sample!
- On the **Service** tab, `service_mgr.rs` queries `Cor3HwLogger.Service.exe version` on both the installed binary (`C:\Program Files\Cor3HwLogger\Cor3HwLogger.Service.exe`) and the app's bundled resource binary, compares them with `parse_semver()`, and displays **Update to vX.Y.Z** **only when `bundled > installed`** (never offering a downgrade if an older app build is opened).

### 6.2 Service Installation & Security Descriptor Flow (`ServiceAdministration.cs`)

When the user clicks **Install Service** (or runs `Cor3HwLogger.Service.exe install` as Administrator), `ServiceAdministration.InstallOrRepair` executes an idempotent 6-step pipeline (meaning `install`, `repair`, and `update` all share the exact same self-healing code path):

```mermaid
sequenceDiagram
  participant UI as ServiceTab.tsx
  participant Rust as service_mgr.rs (Unprivileged)
  participant UAC as Windows ShellExecuteExW (runas)
  participant CLI as Cor3HwLogger.Service.exe (Elevated)
  participant SCM as Windows SCM & NTFS

  UI->>Rust: invoke("service_action", { verb: "install" })
  Rust->>UAC: ShellExecuteExW(bundledExe, "install", SEE_MASK_NOCLOSEPROCESS)
  alt User declines UAC prompt (ERROR_CANCELLED = 1223)
    UAC-->>Rust: Err(1223)
    Rust-->>UI: { outcome: "cancelled" } (neutral notice, not error)
  else User approves UAC prompt
    UAC->>CLI: Launch elevated process
    CLI->>SCM: Stop existing Cor3HwLogger service if running
    CLI->>SCM: Copy binary -> C:/Program Files/Cor3HwLogger/Cor3HwLogger.Service.exe
    CLI->>SCM: Create C:/ProgramData/Cor3HwLogger + protected NTFS ACLs + config.json & live.heartbeat
    CLI->>SCM: Install/start PawnIO driver (bundled -> winget -> SHA256-verified HTTPS)
    CLI->>SCM: CreateServiceW / ChangeServiceConfigW (LocalSystem, Automatic, immediate auto-start)
    CLI->>SCM: ChangeServiceConfig2W (SC_ACTION_RESTART @ 5s/15s/30s + InteractiveSid start/stop DACL)
    CLI->>SCM: StartService & wait for Running (<= 25s)
    CLI-->>Rust: Exit code 0 (CliExitCode.Ok)
    Rust->>Rust: WaitForSingleObject + GetExitCodeProcess
    Rust-->>UI: { outcome: "ok", exitCode: 0 }
    UI->>Rust: invoke("service_health") -> 8/8 checks green
  end
```

Notable Win32 details inside `ServiceAdministration.cs`:
- **Crash recovery:** `ApplyRestartRecoveryActions` configures `SERVICE_FAILURE_ACTIONS` (`5 s`, `15 s`, `30 s` `SC_ACTION_RESTART`, `86,400 s` reset period) **and** sets `SERVICE_FAILURE_ACTIONS_FLAG` (`fFailureActionsOnNonCrashFailures = true`) so SCM restarts the collector even on non-zero clean exit codes, not only unhandled exceptions.
- **Immediate boot start:** `ApplyImmediateAutoStart` sets `SERVICE_DELAYED_AUTO_START_INFO = false` so telemetry recording begins right at Windows boot before anyone signs in, rather than waiting 2 minutes after boot.
- **UAC-free day-to-day Start/Stop:** `GrantInteractiveUserStartStopRights` reads the service's security descriptor via `QueryServiceObjectSecurity(DACL_SECURITY_INFORMATION)`, inserts an idempotent `AccessAllowed` ACE for `WellKnownSidType.InteractiveSid` (`S-1-5-4`) granting `SERVICE_START | SERVICE_STOP | SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG | SERVICE_INTERROGATE`, and writes it back with `SetServiceObjectSecurity`.
  Correspondingly, when the user clicks **Start**, **Stop**, or **Restart** in the app, `execute_service_action` in `service_mgr.rs` **tries running the verb unprivileged first** (`CREATE_NO_WINDOW`). If the interactive SDDL ACE is present, it succeeds immediately with **zero UAC prompt**; only if it returns exit code `3` (`ElevationRequired`) does Rust fall through to `ShellExecuteExW` (`runas`)!
- **Strict elevated-argument allowlist:** `execute_service_action` maps incoming verb tokens through a compile-time Rust `match` statement to fixed static argument strings (`"install"`, `"install-driver"`, `"uninstall"`, `"uninstall --delete-data"`, `"start"`, `"stop"`, `"restart"`). User-supplied text is never interpolated into an elevated process command line.

### 6.3 Unprivileged Health Inspection (`service_mgr.rs`)

Reading the 8-item **Service & Storage Health Checklist** requires zero elevation:
1. Rust opens the local Service Control Manager directly via `OpenSCManagerW(null, null, SC_MANAGER_CONNECT)` and queries both `Cor3HwLogger` and `PawnIO` using `OpenServiceW(..., SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS)`, `QueryServiceStatus`, `QueryServiceConfigW`, and `QueryServiceConfig2W(SERVICE_CONFIG_FAILURE_ACTIONS)`—avoiding `sc.exe` text parsing completely.
2. It augments the SCM state by invoking `Cor3HwLogger.Service.exe status --data-dir <dir>` unprivileged (`CREATE_NO_WINDOW`) to evaluate `PawnIo.IsInstalled` and verify the exact NTFS ACL rules on `C:\ProgramData\Cor3HwLogger\`, `config.json`, and `live.heartbeat`, plus `db::query_data_bounds` to confirm that `lastSampleAgeSeconds <= max(15s, 3 * interval + 3s)`. If direct SCM access is ever restricted by group policy, it transparently falls back to the `status` JSON report and notes the fallback in the UI.
3. All blocking SQLite, SCM, and `WaitForSingleObject` calls run inside `tauri::async_runtime::spawn_blocking` (`app/src-tauri/src/lib.rs`) so the WebView2 UI thread never stalls during UAC prompts or multi-year disk scans.

---

## 7. Frontend Dashboard Architecture & Rendering Mechanics (`app/src/`)

### 7.1 Synchronized Multi-Pane `uPlot` Charts (`UPlotPane.tsx` & `GraphsTab.tsx`)

- **Unit-aware pane splitting:** Graphing `4,450 MHz` CPU clocks on the same Y-axis as `38 °C` temperatures flattens temperatures into an unreadable line at the bottom. When **Split Panes** is active (default), `GraphsTab` partitions selected series by `kind:unit` into vertically stacked `UPlotPane` instances that share a single `uPlot.sync("cor3hwlogger-shared-time")` cursor key and identical `[fromMs / 1000, toMs / 1000]` X-scales.
- **Timeline alignment & offline gap breaking:** `buildAlignedData()` merges timestamps across all series in a pane and inspects adjacent points. Whenever `t[i] - t[i - 1] > max(bucketMs * 3.5, 45_000 ms)` (PC asleep, powered off, or service paused), it injects a synthetic midpoint slot filled with `null` values (`spanGaps: false`), cleanly breaking both the average stroke and the shaded `min–max` polygon across offline periods.
- **Custom canvas `min–max` spike envelope:** Instead of polluting `uPlot` with 3× series per sensor (`min`, `avg`, `max`), each sensor registers **one** `avg` series in `uPlot` while a `hooks.drawSeries` canvas pass clips to `u.bbox` and fills a translucent `rgba(color, 0.18)` polygon tracing `max` forward and `min` backward across each contiguous non-null segment. `computeYScaleBounds()` expands the Y-axis domain to `[globalMin, globalMax]` (+8% headroom) so narrow high-amplitude spikes are never clipped off the top of the canvas.
- **Resolution-refining drag zoom:** Dragging horizontally across any chart intercepts `hooks.setSelect`, converts pixel coordinates via `u.posToVal(..., "x")`, and updates `[fromMs, toMs]` in `GraphsTab`—immediately re-querying SQLite so zooming from a 1-year view (`~6 hour` buckets) into a 1-hour evening session seamlessly sharpens into raw `5 s` resolution.

### 7.2 Eliminating Scroll Resets & Flicker During Auto-Refresh

During live testing of stacked multi-pane views (such as the 6-pane **GPU overview**), we encountered and solved a classic reactive chart bug: **every 5-second auto-refresh tick reset `.graphs-main`'s vertical scroll position back to the top.**

**Root cause diagnosis:**
- `UPlotPane`'s initial `useEffect` depended on `[aligned, items, fromMs, toMs, ...]`. Every 5 seconds, `refreshTick` shifted `[fromMs, toMs]` forward and produced a new `aligned` object, causing React to run effect cleanup (`plot.destroy(); el.innerHTML = "";`) before creating `new uPlot(...)`. Across 6 stacked `210 px` panes, destroying the canvases momentarily collapsed `1,260 px` of content height to `0 px`, forcing Chromium/WebView2 to clamp `.graphs-main.scrollTop` to `0`!

**Four-part engineering fix:**
1. **Structural lifecycle isolation (`seriesStructureKey`):** `UPlotPane` now splits lifecycle management into two effects. **Effect 1** (which creates/destroys `new uPlot`) depends *only* on `[seriesStructureKey, unit, kind]` where `seriesStructureKey = items.map(i => `${i.series.identifier}:${i.color}`).join("|")`. All dynamic values (`aligned`, `items`, `fromMs`, `toMs`, `height`, `configChanges`, `showConfigMarkers`) are read by `uPlot` hooks through mutable `useRef`s.
2. **Batched in-place updates with cursor preservation:** **Effect 2** runs on data/time updates and calls `plot.batch(...)` on the existing canvas instance—updating `plot.setData(...)`, `plot.setScale("x", ...)`, and `plot.setScale("y", ...)` in sub-millisecond time with **zero DOM mutations**. Because `uPlot.setData()` resets `plot.cursor.left` by default, Effect 2 snapshots `plot.cursor.left / top` beforehand and restores `plot.setCursor({ left, top }, false)` + `hoverIdx` inside the batch so even an active hover crosshair and readout under a stationary mouse stay locked in place while new samples stream in.
3. **Locked CSS container geometry & `overflow-anchor: none`:** `.uplot-host` sets explicit inline `height` and `minHeight` matching the pane height (so even toggling sensor checkboxes never collapses height to `0 px`), and `.graphs-main`, `.sensors-page`, `.service-page`, and `.picker-list` set `overflow-anchor: none` in `styles.css` to prevent browser scroll-anchoring jumps.
4. **Silent background polling & input focus guards:** `GraphsTab` (`isSilentRefreshRef`) and `App` (`refreshHealth(silent = true)`) suppress loading-spinner state flips during background 5s/6s polling, memoize `currentlyEnabledSet` by joined string key so `App` health polls don't re-render the sidebar, and pause auto-refresh ticks while either `<input type="datetime-local">` holds focus (`dateInputFocusedRef`).

### 7.3 Zero-Dependency Browser Dev Bridge (`app/vite.dev-bridge.ts`)

Because Cor3HwLogger's UI is standard React + TypeScript, we wanted `npm run dev` to work not only inside `tauri dev`, but also directly in Chrome/Edge at `http://localhost:1420` for rapid CSS/chart inspection and automated headless browser testing (since Windows WebView2 uses DirectComposition, which causes traditional Win32 `PrintWindow` window-handle captures to render black frames unless foreground focus is hijacked).

- Outside Tauri, `window.__TAURI_INTERNALS__` is `undefined`, causing `@tauri-apps/api/core`'s `invoke()` to throw.
- In `app/src/api.ts`, `callBackend()` checks `if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window))` and routes commands to `POST /__dev_api/<cmd>`. During production builds (`vite build` / `tauri build`), Vite statically replaces `import.meta.env.DEV` with `false` and tree-shakes the entire fallback branch out of the bundle.
- In `app/vite.dev-bridge.ts`, the `cor3hwloggerBrowserDevBridge` Vite plugin (`apply: "serve"`) services `/__dev_api/*` directly against `COR3HWLOGGER_DATA_DIR` (or `C:\ProgramData\Cor3HwLogger`) using **Node.js v24's built-in `node:sqlite` (`DatabaseSync`)**—requiring zero extra `npm` native dependencies.
- *Implementation lesson:* Node v24's `node:sqlite` binds array parameters strictly sequentially to positional `?` placeholders rather than reusing numbered SQLite `?2` / `?4` indices; mirroring Rust's simple 3-parameter query (`WHERE sensor_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC`) and streaming the bucket loop in JavaScript made the dev bridge both faster and 100% behaviorally identical to `app/src-tauri/src/db.rs`.

---

## 8. Repository Map for Contributors

```text
cor3hwlogger/
├── docs/
│   ├── cor3hwlogger-architecture.md   # V1 product & architecture specification (+ V2 parking lot)
│   ├── technical-deep-dive.md         # This developer internals & engineering retrospective
│   ├── release-process.md             # Independent app/service release checklist
│   └── showcase/                      # User-facing feature overview & dashboard screenshots
├── shared/
│   ├── migrations/001_v1_init.sql     # V1 SQLite WAL schema (PRAGMA user_version = 1)
│   ├── config.schema.json             # JSON Schema for C:\ProgramData\Cor3HwLogger\config.json
│   ├── live.schema.json               # JSON Schema for C:\ProgramData\Cor3HwLogger\live.json
│   └── cli.md                         # Service CLI verbs, exit codes (0–7), and status JSON shape
├── service/
│   ├── Cor3HwLogger.sln
│   ├── src/Cor3HwLogger.Core/             # CollectorEngine, LhmHardwareReader, SqliteStore, ConfigValidator,
│   │                                  # SensorUnitsAndDefaults, LiveFeedWriter, ServiceAdministration
│   ├── src/Cor3HwLogger.Service/          # Program.cs CLI router + Worker.cs Session-0 BackgroundService
│   └── tests/Cor3HwLogger.Tests/          # xUnit security, schema, hot-reload, and sanitization tests
├── app/
│   ├── src/                           # React + TypeScript UI (App, GraphsTab, UPlotPane, SensorsTab, ServiceTab)
│   ├── src-tauri/                     # Tauri v2 Rust backend (db.rs, files.rs, service_mgr.rs, lib.rs)
│   │   └── nsis/installer-hooks.nsh   # NSIS lifecycle hooks (non-disruptive in-place app upgrades)
│   └── vite.dev-bridge.ts             # Dev-only Node v24 node:sqlite bridge for browser previewing
├── tools/
│   └── seed-db/                       # High-speed Rust synthetic multi-year DB generator & query benchmark
└── scripts/
    ├── dev-service.mjs                # Node v24 wrapper for service CLI verbs, build, and xUnit tests
    └── build-all.mjs                  # Publishes service, stages resources, builds NSIS installer & SHA-256 artifacts
```
