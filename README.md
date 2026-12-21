# Cor3HwLogger

Passive Windows hardware telemetry collector service (`.NET 8` + `LibreHardwareMonitorLib 0.9.6`) and desktop graphing/management dashboard (`Tauri v2` + `Rust` + `React` + `uPlot`).

## Quick Start (Install & Setup)

1. Run the bundled installer from `dist/installers/` (`Cor3HwLogger_0.1.0_x64-setup.exe`).
2. Launch **Cor3HwLogger** and open the **Service** tab.
3. Click **Install Service** and approve the single Administrator (UAC) prompt.
   - Registers the `Cor3HwLogger` Windows Service (`LocalSystem`, `Automatic` boot start, automatic crash-restart recovery).
   - Creates `C:\ProgramData\Cor3HwLogger\` with strict ACLs (Users have read-only access to the folder and SQLite database; only `config.json` and `live.heartbeat` are writable by Users).
   - Installs/starts the **PawnIO** signed kernel driver prerequisite (`namazso.PawnIO`) so AMD Ryzen CPU thermal/power sensors and motherboard Super I/O fan headers can be read safely without legacy `WinRing0`.
   - Grants interactive users start/stop rights on the `Cor3HwLogger` service so routine Start/Stop from the dashboard needs no UAC prompt.
4. Open the **Sensors** tab to inspect 1-second live readings alongside HWiNFO/RTSS, toggle which sensors are logged, and adjust the global sample interval (default `5 s`).
5. Open the **Graphs** tab (default view) to browse historical temperatures, loads, clocks, fans, power, and storage activity with `min/avg/max` spike-preserving downsampling.

## Where Data Lives & How to Back It Up

All runtime files live in **`C:\ProgramData\Cor3HwLogger\`**:

| Path                             | Owner / Access                                                     | Purpose                                                            |
| :------------------------------- | :----------------------------------------------------------------- | :----------------------------------------------------------------- |
| `cor3hwlogger.db` (+ `-wal`, `-shm`) | Written by `Cor3HwLogger` service (`LocalSystem`); read-only for Users | SQLite WAL database keeping all historical samples forever         |
| `config.json`                    | Written by `Cor3HwLogger.App`; validated as untrusted input by service | Sample interval (`1–300 s`) and enabled sensor identifiers         |
| `live.json`                      | Atomically rewritten by service                                    | Current values of every hardware sensor + effective applied config |
| `live.heartbeat`                 | Touched by `Cor3HwLogger.App` while Sensors tab is open                | Switches `live.json` refresh to `1 s` for 15 seconds               |
| `available-sensors.json`         | Written on first run by service                                    | Ground-truth hardware sensor dump                                  |
| `logs\cor3hwlogger-*.log`            | Written by service                                                 | Daily rolling diagnostic logs (+ Windows Application Event Log)    |

User-created **graph time tags** (timestamp labels & notes) and **custom sensor graph profiles** are stored separately in **`%APPDATA%\com.cor3.cor3hwlogger\tags.json`** and **`%APPDATA%\com.cor3.cor3hwlogger\profiles.json`** so tagging and profile management work immediately without Administrator privileges or modifying service permissions. Include `tags.json` and `profiles.json` alongside `cor3hwlogger.db` when backing up your history.

### Backing Up Your History

- **Simplest backup:** Stop the service from the **Service** tab (which checkpoints all WAL frames cleanly into `cor3hwlogger.db`), then copy `C:\ProgramData\Cor3HwLogger\cor3hwlogger.db` and `C:\ProgramData\Cor3HwLogger\config.json` anywhere you like, and start the service again.
- **Online backup (without stopping the service):** Use `sqlite3 "C:\ProgramData\Cor3HwLogger\cor3hwlogger.db" ".backup backup.db"`, or copy `cor3hwlogger.db` together with `cor3hwlogger.db-wal` at the same instant.

## Uninstalling

- From the **Service** tab, click **Uninstall**:
  - **Default (safe):** Stops and removes the `Cor3HwLogger` Windows service and `C:\Program Files\Cor3HwLogger\`, while **preserving** `C:\ProgramData\Cor3HwLogger\` so your historical database is never lost.
  - **Delete data (explicit opt-in):** Check _"Also permanently delete all historical telemetry data"_ in the confirmation dialog (or pass `--delete-data` on the CLI) to remove `C:\ProgramData\Cor3HwLogger\`.
- Then uninstall the **Cor3HwLogger** desktop app normally from Windows _Installed Apps_.

## Kernel Driver Prerequisite (`PawnIO`)

`LibreHardwareMonitorLib 0.9.6` uses **PawnIO** (`namazso.PawnIO`) rather than `WinRing0`.

- If PawnIO is **installed and running**: all sensors work, including AMD Ryzen SMU temperatures (`Core (Tctl/Tdie)`, `CCD`), CPU package power, effective core clocks, and motherboard Super I/O fan speeds.
- If PawnIO is **missing**: the service still runs without crashing and records NVIDIA GPU telemetry (temperatures, hotspot, clocks, fan RPM/%, power, VRAM), disk SMART/throughput, physical RAM, and OS CPU load, while suppressing uninitialized ring-0 CPU zero readings (`0 °C` / `0 W` / `0 MHz`) so bogus zeros never pollute `cor3hwlogger.db`. Use **Install Driver** on the **Service** tab (or `Cor3HwLogger.Service.exe install-driver` elevated) to install PawnIO.

## Development & Build Scripts

Requires **Node.js v24+**, **.NET 8 SDK**, and **Rust 1.78+ (1.99+ configured via `rust-toolchain.toml`)**.

```bash
# Run .NET unit & integration tests
node scripts/dev-service.mjs test

# Run collector interactively in the console against a local dev directory
node scripts/dev-service.mjs run --data-dir ./dist/dev-data

# Check machine-readable JSON service status
node scripts/dev-service.mjs status

# Generate a synthetic multi-year SQLite database (e.g. 3 years, 30 sensors) & benchmark queries
cargo run --manifest-path tools/seed-db/Cargo.toml --release -- --out dist/synthetic.db --days 1095 --sensors 30 --benchmark

# Full production build: publishes Cor3HwLogger.Service.exe, stages it into Tauri resources, and builds the NSIS installer
node scripts/build-all.mjs
```
