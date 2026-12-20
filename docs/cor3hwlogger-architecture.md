# Cor3HwLogger: passive PC hardware logger + dashboard app

Hand-off document. Build a Windows background service that passively logs hardware sensors to SQLite, plus a Tauri desktop app that is the owner's **dashboard for that service**: it shows the history as graphs, lets the owner choose what is collected, and installs/manages/health-checks the service. Read the whole document first. **Only V1 is in scope for the initial build**; V2 is a parking lot of ideas that must not leak into V1. Verify the items in "Things to verify" against current docs instead of trusting this text.

## 1. Objective

Record hardware telemetry on a gaming desktop at all times, keep it forever, and make it trivial to open an app and scroll back through the graphs.

The core use case is simple: the owner scrolls through historical temperatures, then compares them by eye with the current temperatures, for example to see whether a new CPU cooler or fresh thermal paste made a difference. **The product is "record everything, show me graphs, and let me control what is recorded." Nothing more is required for V1.**

A second, equally important need: **the owner must be able to trust the data.** They will experiment with which sensors are collected and compare the readings against HWiNFO and RTSS in real time, to find which sensors match their baseline. The app must make that experiment easy.

Target machine:

- CPU: AMD, AM4 socket (Ryzen). Exact model detected at runtime.
- GPU: NVIDIA GeForce RTX 3060.
- OS: Windows 10/11. The PC is moved around, so the service must tolerate sleep/resume and sensors appearing or disappearing.
- Owner is a frontend developer (React/TypeScript), so the UI is React + TS.

### Metrics of interest (defaults; all adjustable in the app)

| Group | Metrics                                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------- |
| GPU   | temperature (core, plus hotspot/memory if exposed), core load %, memory used, core and memory clocks, fan (RPM and/or %), board power |
| CPU   | temperature (Tctl/Tdie, per-CCD if exposed), total load, per-core clocks, package power, CPU fan RPM                                  |
| Disks | temperature, active time %, read/write throughput, total bytes written where available                                                |
| Other | motherboard and chassis fan RPM, RAM usage, any other sensors LibreHardwareMonitor exposes                                            |

## 2. Scope

### V1 (this build)

1. **Background service** that starts with Windows and logs the enabled sensors to SQLite, forever, at one configurable interval.
2. **Graphs:** the app opens straight to a graph of historical data, with an easy way to pick sensors and scroll/zoom through time.
3. **Sensors tab:** see every sensor the hardware exposes with its live value, switch sensors on/off for logging, and change the sample interval.
4. **Service tab:** install, uninstall, start, stop and repair the service from the app, and a health checklist showing whether it is set up as expected (installed, running, starts at boot, writing data).
5. **Easy setup:** one installer for the app that bundles the service. After that, everything is done from the app.

### V2 (later, not part of V1)

Everything in section 10. In short: gaming-session detection, load-based adaptive sample rate, GPU throttle reasons (NVML), verdicts, session comparison and baselines, "setup" labels and ambient notes, rollups.

**Rule for V1:** do not build session detection, adaptive sampling, throttle analysis, verdicts, setup labels, annotations, comparison views or baselines. If something is not needed to record data, browse it, control what is recorded, or manage the service, leave it for V2. Keep the V1 schema small but do not paint V2 into a corner (timestamps in UTC epoch ms, sensors identified by stable identifiers, a schema version).

## 3. Architecture

```
 ┌──────────────────────────────┐          ┌────────────────────────────────┐
 │ Cor3HwLogger.Service (.NET 8)     │  SQLite  │ Cor3HwLogger.App (Tauri v2)         │
 │ Windows Service, LocalSystem  ├─────────►│ Rust backend + React/TS UI      │
 │                               │  (WAL)   │                                 │
 │ LibreHardwareMonitorLib       │          │ rusqlite READ-ONLY on the DB    │
 │ - logs ENABLED sensors        │ live.json│ reads live.json, config.json    │
 │ - publishes ALL sensors live  ├─────────►│ writes config.json only         │
 │ - hot-reloads config.json     │◄─────────┤ queries service state (SCM)     │
 │ - CLI verbs: install/start/...│ config   │ runs service verbs ELEVATED     │
 └──────────────────────────────┘ .json    └────────────────────────────────┘
        C:\ProgramData\Cor3HwLogger\  cor3hwlogger.db  config.json  live.json  logs\
```

Key decisions:

- **No custom IPC.** Communication is through files in `C:\ProgramData\Cor3HwLogger\`: the service writes `cor3hwlogger.db` and `live.json`; the app writes `config.json`. (If Claude Code finds a named pipe clearly better for the live feed, it may use one, as long as the app still works read-only on history when the service is stopped.)
- **SQLite in WAL mode** (`journal_mode=WAL`, `synchronous=NORMAL`) so the app can read while the service writes. The app opens the database **read-only**.
- **Service runs as LocalSystem** (LibreHardwareMonitor loads a kernel driver and needs admin). The app runs as a normal user and only elevates, via a UAC prompt, for service install/uninstall/start/stop actions.
- **Permissions:** `C:\ProgramData\Cor3HwLogger\` is readable by Users; only `config.json` is writable by Users (granted by the installer). **The service treats `config.json` as untrusted input:** validate against a schema, clamp the interval to its allowed range, accept only sensor identifiers (never paths, commands or anything executed), ignore unknown fields, and keep the last good config if the file is invalid.
- **C# for the collector** (LibreHardwareMonitorLib is a .NET NuGet package), **Rust + React/TS for the app.**

## 4. V1 component: Cor3HwLogger.Service

.NET 8 Worker Service using `Microsoft.Extensions.Hosting.WindowsServices` (`UseWindowsService()`), published self-contained, single file.

### 4.1 Collection

- One `Computer` object with CPU, GPU, storage, motherboard (Super I/O fans) and memory enabled. `Open()` once; each tick `Update()` hardware and sub-hardware and read sensors.
- Sensors are identified by LibreHardwareMonitor's stable `Identifier` string (for example `/gpu-nvidia/0/temperature/0`). Persist the identifier, not the display name. Note identifiers can shift if hardware changes (for example a second GPU), so the Sensors tab must show sensors that were logged before but are no longer detected.
- Skip `null` readings (never write zeros).
- Catch and log exceptions per hardware item so one bad sensor does not stop collection. Re-enumerate hardware after resume from sleep.
- **Which sensors are logged is decided by `config.json`** (`enabledSensors`). On first run, with no config, enable a sensible default set (about 25-40: temperatures, loads, clocks, fans, power, disk temperature/activity, per the table in section 1). The owner adjusts from the app.
- Disabling a sensor stops logging it but **never deletes its history.**

### 4.2 Sample interval

- **One interval for everything** (V1 has no game detection and no adaptive rate). Configurable in `config.json` (`sampleIntervalSeconds`), default **5 s**, allowed range roughly 1-300 s.
- Changes apply by hot reload, without restarting the service.
- Charts must cope with the interval having changed over time and with gaps (PC off or asleep).

### 4.3 Live feed for the Sensors tab

The owner needs to compare values against HWiNFO/RTSS, so the app needs live values for **all** sensors, including ones not being logged.

- Each tick, the service atomically rewrites `live.json` (write temp file, then rename) with the current value of every sensor it can read: identifier, hardware, name, kind, unit, value, and whether it is currently enabled for logging. Include a timestamp so the app can detect staleness.
- **Live mode:** while the Sensors tab is open the app needs about 1 s updates, regardless of the logging interval. Suggested mechanism: the app touches a heartbeat file (for example `live.heartbeat`) every few seconds; while the heartbeat is fresh (under about 15 s old) the service refreshes `live.json` every 1 s, and otherwise falls back to the normal interval. Logging to the database always follows `sampleIntervalSeconds`, never the live rate. This keeps CPU use low when the app is closed.

### 4.4 Config and its history

`config.json` (indicative):

```json
{
  "schemaVersion": 1,
  "sampleIntervalSeconds": 5,
  "enabledSensors": ["/gpu-nvidia/0/temperature/0", "/amdcpu/0/temperature/2"]
}
```

- If `enabledSensors` is absent, use the default set. The service reports the effective config back (for example in `live.json`) so the app can show what is actually applied.
- Whenever the service applies a new config, insert a row into `config_change` (see section 6) with the timestamp and the effective interval and sensor list. This keeps the history interpretable ("temperature X was not being logged before March").

### 4.5 Storage and retention

- **Keep all data forever.** No retention job, no deletion, no rollup that deletes raw rows.
- Write each tick as one batched transaction, not one transaction per row. Checkpoint the WAL periodically.
- Growth is roughly `enabled sensors × (86400 / interval seconds)` rows per day at about 16 bytes per row. Example: 30 sensors at 5 s is about 520k rows/day, roughly 8 MB/day or 3 GB/year if the PC is on around the clock; 10 s halves that. The Sensors tab should show this estimate live as sensors and interval change.

### 4.6 CLI verbs (used by the app, the installer and humans)

`Cor3HwLogger.Service.exe` runs as the service when started by the Service Control Manager, and otherwise accepts verbs:

- `run`: run in the console (development; prints readings).
- `install`: register the service (name `Cor3HwLogger`), automatic start, run as LocalSystem, recovery actions to restart on failure, create `C:\ProgramData\Cor3HwLogger\` with the right ACLs (including Users-writable `config.json`), install any driver prerequisite LibreHardwareMonitorLib needs, start it. Idempotent, so it doubles as `repair` (fixes start type, recovery, ACLs, binary path).
- `uninstall`: stop and remove the service and program files, **keeping the data folder** unless `--delete-data` is passed.
- `start`, `stop`, `restart`.
- `status`: print a machine-readable (JSON) health report: installed, state, start type, account, binary path, recovery configured, driver present, ACLs ok, last sample age, database writable.
- Verbs that change system state require elevation and must fail with a clear message and exit code if not elevated. Exit codes are documented so the app can show a precise error.
- Optional (ask during install, default on for a single-user PC): grant interactive users permission to start/stop this one service (service security descriptor), so day-to-day start/stop from the app needs no UAC prompt. Install/uninstall/repair always need elevation.
- Upgrades: stop the service, replace the binary, start it again, no data loss. The app bundles the service binary; installing from the app must handle a newer bundled version replacing an older installed one.
- Logging: rolling files in `C:\ProgramData\Cor3HwLogger\logs\` and the Windows Event Log.

## 5. V1 component: Cor3HwLogger.App (Tauri v2)

React + TypeScript + Vite frontend, Rust backend, dense, clean, dark-mode-first UI. Three tabs: **Graphs** (default), **Sensors**, **Service**. A small status indicator (service OK / problem, last sample age) is visible on every tab.

### 5.1 Graphs tab

Goal: launch the app and see a useful graph immediately, with no setup. Default: **last 24 hours, GPU temperature and CPU temperature on one chart.**

- **Chart view** (uPlot): one or more panes sharing one time axis, for example temperatures, loads, clocks, fans. Hover shows exact values for all visible series.
- **Sensor picker** grouped by hardware (GPU, CPU, Disks, Fans, Other), including sensors that have history but are no longer enabled (marked "not currently logged"). A few presets ("Temperatures", "GPU overview", "CPU overview", "Fans", "Disks"). Remember the last selection.
- **Time navigation:** range presets (1 h, 6 h, 24 h, 7 d, 30 d, 1 y, all), custom date range, drag-to-zoom, pan/scroll through time, "jump to now". When viewing a "last N" range, auto-refresh every few seconds.
- **Spikes stay visible:** downsample to roughly 500-2000 points per series by bucketing and showing **min/avg/max per bucket** (line for avg, light band for min-max).
- **Visible-range readout:** small table of min / avg / max per visible sensor for the current range.
- Optionally mark on the time axis where `config_change` events happened (sensor set or interval changed).

### 5.2 Sensors tab (collection control and data validation)

Purpose: let the owner experiment with what is collected and verify it against HWiNFO and RTSS.

- A searchable, filterable list or tree of **every sensor the service can read**, grouped by hardware, showing: name, kind (temperature, load, clock, fan, power, ...), unit, identifier, **live value** (about 1 s refresh while the tab is open), and a **"log this sensor" toggle**.
- Bulk actions: enable/disable all in a hardware group or of a kind (for example all temperatures), reset to the recommended default set, enable all.
- Show which sensors are currently logged and, for sensors that were logged before but are no longer detected, flag them as missing.
- **Sample interval** control (number input with the allowed range), applied by saving to `config.json`.
- **Storage estimate:** live "about X MB/day, Y GB/year" for the current selection and interval.
- Changes are applied with a clear "Apply" action and the app shows when the service has picked them up (via the effective config reported back). Show an error if the service is not running, since changes will not take effect.
- Nice to have: sort by live value or by name to line sensors up against HWiNFO's list; copy a sensor's identifier.

### 5.3 Service tab (install, manage, health)

- **Health checklist**, each item green/red with a one-line explanation and, where fixable, a **Fix** button:
  1. Service installed
  2. Service running
  3. Start type is Automatic (starts on boot)
  4. Runs as LocalSystem, binary path points to the expected file, recovery actions set
  5. Driver prerequisite present (as LibreHardwareMonitorLib requires)
  6. Data folder and config permissions correct
  7. Data is flowing: last sample is newer than about 3 × the interval
  8. Database writable by the service, size and first-sample date shown
- **Actions:** Install / Repair, Uninstall (with a "keep data" default and a separate explicit "also delete data" option behind a confirmation), Start, Stop, Restart. Show the service version and the bundled version, and offer Update when they differ.
- Reading state needs no elevation: query the Service Control Manager directly (the Rust `windows` crate; avoid parsing `sc.exe` output, which is locale-dependent), and run `Cor3HwLogger.Service.exe status` or read the DB/live.json for the data-flow checks. If an unprivileged query is denied on this system, fall back to a `status` call and say so.
- State-changing actions run the service exe's CLI verbs **elevated** (Rust `ShellExecuteExW` with the `runas` verb), wait for the exit code, then refresh the checklist. Only fixed verbs with fixed arguments are ever run elevated: never pass user-typed strings to an elevated process.
- If elevation is declined, show it as "cancelled", not an error.

### 5.4 App backend notes

- Rust backend with `rusqlite` (feature `bundled`), connection opened read-only.
- Downsampling happens in SQL/Rust, never in the frontend. Bucket `ts` by `(ts - from) / bucket_ms`, aggregate `min/avg/max` per bucket per sensor. The `(sensor_id, ts)` primary key makes range scans cheap; verify with a synthetic multi-year dataset.
- Tauri commands, roughly: `list_sensors`, `get_series`, `get_range_stats`, `get_data_bounds`, `get_live`, `get_config`, `save_config`, `touch_heartbeat`, `service_health`, `service_action(verb)`.
- Convert UTC timestamps to local time in the UI.
- Handle the database missing or locked, or the service being stopped, with a clear message, not a crash.

## 6. V1 data model (SQLite)

```sql
PRAGMA user_version = 1;

CREATE TABLE sensor (
  id          INTEGER PRIMARY KEY,
  identifier  TEXT NOT NULL UNIQUE,   -- LHM identifier, e.g. /gpu-nvidia/0/temperature/0
  hardware    TEXT NOT NULL,          -- "NVIDIA GeForce RTX 3060"
  hw_type     TEXT NOT NULL,          -- Cpu | GpuNvidia | Storage | Motherboard | ...
  name        TEXT NOT NULL,          -- "GPU Core"
  kind        TEXT NOT NULL,          -- Temperature | Load | Clock | Fan | Power | Data | Throughput | ...
  unit        TEXT NOT NULL
);

CREATE TABLE sample (
  sensor_id   INTEGER NOT NULL REFERENCES sensor(id),
  ts          INTEGER NOT NULL,       -- unix epoch milliseconds, UTC
  value       REAL    NOT NULL,
  PRIMARY KEY (sensor_id, ts)
) WITHOUT ROWID;

CREATE INDEX idx_sample_ts ON sample(ts);

CREATE TABLE config_change (          -- audit trail of applied collection settings
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,       -- unix epoch ms, UTC
  interval_s  INTEGER NOT NULL,
  sensors     TEXT NOT NULL           -- JSON array of enabled identifiers
);
```

The service owns the schema and runs migrations at startup (keyed on `PRAGMA user_version`). The app only reads. A `sensor` row is created the first time a sensor is enabled (or seen), so disabled-and-never-logged sensors do not clutter the table.

## 7. V1 milestones

Order matters: the Sensors tab comes before long-term logging so the owner can validate the data against HWiNFO/RTSS early.

1. **M1: Collector.** Service code runnable from the console (`run`): enumerates sensors, reads `config.json` (hot reload), logs enabled sensors at the configured interval, writes `live.json`, writes the first-run available-sensors dump, handles sleep/resume. Writes `config_change` rows.
2. **M2: Service host and CLI.** Real Windows service mode and the verbs `install`, `uninstall`, `start`, `stop`, `restart`, `status` with documented exit codes. Starts at boot with nobody logged in, restarts on failure, driver prerequisite handled.
3. **M3: App shell + Sensors tab.** Live values for all sensors, enable/disable toggles, bulk actions, interval control, storage estimate, Apply/effective-config feedback. At this point the owner can start comparing with HWiNFO/RTSS.
4. **M4: Graphs tab.** Default 24 h temperature chart, sensor picker and presets, time navigation, min/avg/max downsampling, range readout.
5. **M5: Service tab.** Health checklist, install/repair/uninstall/start/stop/restart through elevated verbs, version/update handling, status indicator on every tab.
6. **M6: Packaging and hardening.** Single Tauri installer that bundles the service exe so a fresh machine only needs that installer, then everything else from the app. Performance check on a large synthetic database. Short README (install, uninstall, where data lives, how to back it up).

## 8. V1 acceptance criteria

- On a fresh Windows machine, installing the app and clicking Install in the Service tab results in a running, auto-starting service (one UAC prompt), with all health checks green.
- After a reboot with nobody logged in, the service is running and writing samples.
- Sampling follows the configured single interval (default 5 s) and a change in the Sensors tab takes effect without restarting the service.
- Disabling a sensor stops new samples for it but all its history remains graphable. Data is never deleted automatically, and uninstalling keeps the data unless explicitly told otherwise.
- The Sensors tab lists every sensor the hardware exposes with a live value updating about once per second, and the owner can toggle logging per sensor and in bulk.
- With the service stopped, uninstalled or misconfigured, the Service tab says exactly what is wrong; each fixable item has a working Fix button.
- Opening the app shows the last 24 h of GPU and CPU temperature within about 1-2 seconds, with no configuration.
- The owner can pick other sensors, zoom, pan back to the first sample and read exact values on hover.
- A 1-year and an "all time" view of a multi-year synthetic database (about 3 years, 30 sensors) loads in a few seconds and still shows temperature spikes (min/max band).
- The app never needs elevation to view data, and only elevates for install/uninstall/repair (and for start/stop unless the optional permission was granted).
- A malformed or hostile `config.json` cannot crash the service or make it do anything other than log sensors.
- Service CPU use is negligible (well under 1% on average, including live mode while the Sensors tab is open) and database growth matches the estimate in 4.5.
- No V2 features are present.

## 9. Suggested repository layout

The folder organization for this project can be decided freely, within the conventions below. The tree is illustrative: file names are examples only, and only the folder names matter.

```
cor3hwlogger/
├── docs/
├── shared/                      the only things the two sides must agree on
│   ├── config.schema.json       shape of config.json
│   ├── live.schema.json         shape of live.json
│   ├── cli.md                   service verbs and exit codes
│   └── migrations/              SQL migration files (V1 schema)
├── service/                     .NET 8 solution
│   ├── Cor3HwLogger.sln
│   ├── src/
│   │   ├── Cor3HwLogger.Core/       sensors, storage, config, adaptive logic later (V2)
│   │   └── Cor3HwLogger.Service/    worker host + CLI verbs
│   └── tests/
│       └── Cor3HwLogger.Tests/
├── app/                         Tauri v2 project
│   ├── package.json
│   ├── vite.config.ts
│   ├── src/                     React + TS
│   └── src-tauri/               Rust backend, tauri.conf.json
├── tools/
│   └── seed-db/                 generates a synthetic multi-month database
├── scripts/
│   ├── build-all.mjs            runs dotnet publish, copies the output into
│   │                            app/src-tauri/resources/service/, then runs the Tauri build
│   └── dev-service.mjs          thin wrapper around the service verbs
│                                (run, install, uninstall, start, stop, status) for development
└── dist/                        build output
```

### Conventions

- All source code goes in a `src` folder (for example `app/src`, `service/src`).
- Script files that do not directly belong to the service or app source code go in `scripts/`. These scripts are written in Node.js and target Node v24.0. No PowerShell scripts.

## 10. V2 (parking lot, do not build in V1)

Keep these in mind only so V1 does not block them.

- **Gaming-session detection.** The service runs in session 0 and cannot see the foreground window, so use per-process GPU usage (performance counters `GPU Engine(*)\Utilization Percentage`, where instance names contain `pid_<n>`, or NVML process queries). Start a session when one non-excluded process holds GPU load above a threshold for about 60 s; end it after a few minutes below. Configurable exclude list (`dwm.exe`, browsers, Discord) and known-game list. Tables: `session`, `session_summary` (avg/p95/max temps, loads, clocks, power, percentage of time throttled, computed at session end).
- **Adaptive sample rate.** Faster sampling while gaming or under load, slower when idle (the owner suggested 5 s in game and 20 s idle), driven by a load threshold with a hold time, or by session state.
- **GPU throttle reasons (RTX 3060).** LibreHardwareMonitor does not appear to expose NVIDIA's throttle-reason bitmask. Read it via NVML (`nvml.dll`, shipped with the driver) through a minimal P/Invoke wrapper, store the raw bitmask as a pseudo-sensor, decode in the app. Fallback: infer from temperature at limit with clocks dropping, or power at the limit.
- **CPU throttling (Ryzen).** No simple flag; derive from high Tctl/Tdie with effective clock below boost under load, and package power at its limit. Record raw inputs and derive flags later.
- **Verdicts.** "GPU-bound" if GPU core load is at or near 100% most of the time; "headroom" if GPU load sits well below that while no single CPU core is saturated and FPS is not capped. Present as heuristics with an explanation.
- **Setups and notes.** `setup` table (labels such as "stock cooler, old paste", with a start timestamp) and `annotation` table (ambient room temperature, free-text notes), written by the app via a narrow write path.
- **Compare view.** Overlay two sessions or two setups for the same game aligned at start, with ambient-adjusted deltas (temperature minus ambient) and fan-speed comparison. Valid comparisons need the same game, scene and settings, similar duration, and a known ambient temperature.
- **Baselines.** Rolling idle baseline and per-game load baseline, filterable by setup.
- **Rollups for speed.** Optional `sample_1m` (min/avg/max per minute) maintained alongside raw data to speed up multi-year queries. Never delete the raw data.
- **FPS/frametime import** (for example from CapFrameX) to correlate with sensors.

## 11. Things to verify (do not assume)

- Current LibreHardwareMonitorLib version, target framework, and which kernel driver it needs for AMD CPU temperature, power and clocks on current Windows builds (recent versions are reported to use PawnIO rather than WinRing0). Document the install step and how the service behaves if the driver is missing.
- Exactly which sensors LibreHardwareMonitor exposes for this RTX 3060 (hotspot/memory temperature, fan RPM vs percent, board power) and this Ryzen (Tctl/Tdie, per-core clocks, package power, CCD temperatures). Treat the first-run sensor dump as ground truth. Expect that some LibreHardwareMonitor values will differ from HWiNFO/RTSS in naming, offsets or scaling; the Sensors tab exists so the owner can find the closest match.
- Whether disk temperature, active time and total host writes are available for the installed drives. If not, note it and consider reading SMART separately.
- Whether a non-elevated process can query the service's state and config through the Service Control Manager on current Windows 10/11 (it normally can for read-only queries), and whether granting interactive users start/stop rights through the service security descriptor works reliably.
- The cleanest way to run a Tauri app's helper process elevated on Windows (`ShellExecuteExW` with `runas`, waiting for the exit code), and Tauri v2 capabilities/permissions for reading `C:\ProgramData` and writing `config.json`.
- Whether the bundled-service-in-the-app-installer approach (NSIS or MSI via Tauri) handles upgrades cleanly (service stopped before files are replaced).
- Behaviour across sleep/resume, fast startup and hardware changes.

## 12. Alternatives considered

- **HWiNFO CSV logging:** the CLI auto-start logging switch is Pro-only, and raw CSV is awkward to browse.
- **OhmGraphite + Prometheus/Grafana:** fully scriptable with good dashboards, but needs several services and no in-app control of the collected sensors. Remains the fallback if the custom collector proves too much work.
- **LibreHardwareMonitor GUI + its web server:** no CLI, poll-based, and no storage.
