# Cor3HwLogger Feature Showcase

**Cor3HwLogger** is a passive, always-on Windows hardware telemetry recorder and desktop dashboard. Once installed, a lightweight Windows Service quietly logs your PC's temperatures, clocks, loads, fan speeds, power draw, memory, and drive activity to a local SQLite database forever—so whenever you change a cooler, apply fresh thermal paste, clean dust filters, or notice a loud fan, you can open the app and immediately scroll back through months or years of history.

---

## At a Glance

- **Zero-effort daily recording:** Starts automatically with Windows (even before sign-in), survives sleep/resume, and uses negligible CPU in the background.
- **Keep everything forever:** All telemetry stays locally on your PC in `C:\ProgramData\Cor3HwLogger\cor3hwlogger.db` with no cloud account, no retention cutoffs, and no automatic deletion.
- **Instant multi-year charts:** Opens directly to your temperature history; SQL/Rust downsampling renders 1-year and multi-year views in milliseconds while keeping brief thermal spikes visible.
- **Trustworthy sensor selection:** Compare 1-second live sensor values side-by-side against HWiNFO or RTSS, toggle exactly what you want recorded, and hot-reload settings without restarting the service.
- **Self-contained setup & diagnostics:** Install, start, stop, repair, or uninstall the background service right from the app, backed by an 8-point health checklist.

---

## 1. Instant 24-Hour Thermal Overview

Launching Cor3HwLogger drops you straight into the **Graphs** tab with the last 24 hours of GPU and CPU temperatures—no setup required.

![24-Hour Thermal Overview](./graphs-24h.png)

- **Clean sleep & shutdown gaps:** When your PC is asleep or powered off (for example, between 4:00 AM and 6:00 AM above), Cor3HwLogger breaks the line cleanly instead of drawing misleading straight lines across offline hours.
- **Audit markers for config changes:** Dashed vertical markers show whenever your sample interval or logged sensor list was changed, keeping historical graphs easy to interpret.
- **Visible Range Summary:** The summary table below the chart continuously computes exact **Min**, **Avg**, **Max**, **Latest**, and sample counts for every active sensor in the currently viewed window.
- **Fast navigation:** Switch between `1 h`, `6 h`, `24 h`, `7 d`, `30 d`, `1 y`, `All`, or custom dates; drag across any chart to zoom into a specific gaming session, use `Ctrl + Wheel` to zoom, or `Shift + Wheel` to pan through time.

---

## 2. Multi-Year History That Never Hides Spikes

Traditional downsampling averages data points together and flattens short temperature spikes. Cor3HwLogger aggregates each time bucket into **min / avg / max** in Rust and draws a translucent **min–max spike envelope** around the average line.

![1-Year Thermal History with Spike Envelope](./graphs-yearly-history.png)

- **Compare hardware changes by eye:** Long-term views make before-and-after differences unmistakable—such as the sustained ~4.5 °C temperature drop visible starting in June after a cooler or thermal-paste upgrade, alongside gradual seasonal room-temperature shifts.
- **Peak spikes remain visible:** Even across nearly 1,000,000 samples per sensor in a 1-year window, brief thermal peaks (`89.5 °C` GPU Core, `101.0 °C` GPU Hot Spot, `90.2 °C` CPU `Tctl/Tdie`) remain preserved both visually in the shaded band and numerically in the summary table.

---

## 3. Synchronized Multi-Pane Hardware Views

Select sensors of different units—or click one-click presets like **Temperatures**, **GPU overview**, **CPU overview**, **Fans**, or **Disks**—and **Split Panes** stacks dedicated charts by unit (`MHz`, `RPM`, `%`, `W`, `MB`, `°C`) sharing one locked time axis.

![Synchronized Multi-Pane GPU Overview](./graphs-multi-pane.png)

- **Cross-metric correlation:** Hovering, zooming, or panning on any pane synchronizes the crosshair and time window across every stacked pane, making it effortless to line up a temperature rise with fan RPM ramp-up, GPU clock boost, and package power draw.
- **Preserved history for paused sensors:** Disabling a sensor stops new samples without ever deleting its past data—historical sensors remain selectable in the sidebar marked *not currently logged*.

---

## 4. Live Sensor Validation & Storage Control

Different monitoring tools sometimes label motherboard or CPU sensors differently. The **Sensors** tab lets you verify every sensor exposed by your hardware in real time before deciding what to log.

![Sensors Tab with 1-Second Live Feed and Storage Estimator](./sensors-live.png)

- **1-second live mode:** While the **Sensors** tab is open, the app signals the service via a lightweight heartbeat to stream live readings every ~1 second across all detected hardware—even sensors not currently enabled for database logging—then automatically drops back to low-overhead background cadence when you leave the tab.
- **Search, filter, sort, and bulk-toggle:** Filter by sensor kind (`Temperature`, `Load`, `Clock`, `Fan`, `Power`, `Memory`, `Throughput`, `Voltage`), sort by live value or name to match HWiNFO's list, copy raw identifiers, or toggle entire hardware groups at once.
- **Live SQLite growth estimator:** Adjusting the sample interval (`1–300 s`) or sensor toggles immediately updates the estimated daily and yearly disk footprint (for example, `28 sensors @ 5 s` ≈ `~7.4 MB/day`, `~2.6 GB/year`) and hot-reloads into the running service on **Apply**.

---

## 5. One-Click Service Management & Health Checklist

Cor3HwLogger runs as a normal unprivileged desktop app for everyday browsing and only prompts for Administrator permission when installing, repairing, or removing the Windows Service.

![Service Tab and 8-Point Health Checklist](./service-health.png)

- **8-point live health checklist:** Continuously verifies service registration, running state, automatic boot startup, `LocalSystem` account & crash-restart recovery, the signed **PawnIO** kernel driver prerequisite, strict `C:\ProgramData\Cor3HwLogger` file permissions, active sample flow, and SQLite database health—offering an inline **Fix** button whenever anything needs attention.
- **Persistent global status pill:** Every tab displays the live service state and last-sample age in the top-right corner so you always know telemetry is flowing.
- **Data-safe lifecycle:** Upgrades and service repairs preserve your database automatically, and **Uninstall** keeps all historical data in `C:\ProgramData\Cor3HwLogger` unless you explicitly opt in to deleting it.
