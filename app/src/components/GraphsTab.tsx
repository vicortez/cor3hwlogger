import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Layers,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { api } from "../api";
import type {
  DataBounds,
  DbSensorInfo,
  LiveSnapshot,
  RangeSensorStat,
  SeriesResponse,
  TabKey,
} from "../types";
import {
  categorizeSensor,
  colorForIndex,
  formatAgeSeconds,
  formatLocalDateTime,
  formatSensorValue,
  type HardwareCategory,
  toDateTimeLocalInput,
} from "../utils/format";
import { UPlotPane, type PaneSeriesItem } from "./UPlotPane";

const STORAGE_KEY_SELECTED = "cor3hwlogger.selectedSensors.v1";
const STORAGE_KEY_SPLIT = "cor3hwlogger.splitPanes.v1";

type RangePresetKey = "1h" | "6h" | "24h" | "7d" | "30d" | "1y" | "all" | "custom";

const RANGE_PRESETS: { key: Exclude<RangePresetKey, "custom" | "all">; label: string; ms: number }[] = [
  { key: "1h", label: "1 h", ms: 3600_000 },
  { key: "6h", label: "6 h", ms: 6 * 3600_000 },
  { key: "24h", label: "24 h", ms: 24 * 3600_000 },
  { key: "7d", label: "7 d", ms: 7 * 86400_000 },
  { key: "30d", label: "30 d", ms: 30 * 86400_000 },
  { key: "1y", label: "1 y", ms: 365 * 86400_000 },
];

function selectDefaultSensors(sensors: DbSensorInfo[]): string[] {
  if (sensors.length === 0) return [];

  // Default per Section 5.1: GPU temperature and CPU temperature on one chart
  const gpuTemp =
    sensors.find(
      (s) =>
        s.kind === "Temperature" &&
        categorizeSensor(s.hwType, s.kind) === "GPU" &&
        /core/i.test(s.name)
    ) ??
    sensors.find((s) => s.kind === "Temperature" && categorizeSensor(s.hwType, s.kind) === "GPU");

  const cpuTemp =
    sensors.find(
      (s) => s.kind === "Temperature" && s.hwType === "Cpu" && /tctl/i.test(s.name)
    ) ??
    sensors.find(
      (s) =>
        s.kind === "Temperature" &&
        s.hwType === "Cpu" &&
        /(tdie|package)/i.test(s.name)
    ) ??
    sensors.find((s) => s.kind === "Temperature" && s.hwType === "Cpu");

  const picks: string[] = [];
  if (gpuTemp) picks.push(gpuTemp.identifier);
  if (cpuTemp) picks.push(cpuTemp.identifier);

  if (picks.length > 0) return picks;

  // Fallback if no temperature sensors were logged yet (e.g. PawnIO missing on CPU + iGPU)
  const fallback = sensors.slice(0, 2).map((s) => s.identifier);
  return fallback;
}

function applySensorPreset(preset: string, sensors: DbSensorInfo[]): string[] {
  switch (preset) {
    case "temperatures":
      return sensors
        .filter((s) => s.kind === "Temperature")
        .slice(0, 10)
        .map((s) => s.identifier);
    case "gpu":
      return sensors
        .filter((s) => categorizeSensor(s.hwType, s.kind) === "GPU")
        .filter((s) => ["Temperature", "Load", "Clock", "Power", "Fan", "SmallData"].includes(s.kind))
        .slice(0, 10)
        .map((s) => s.identifier);
    case "cpu":
      return sensors
        .filter((s) => s.hwType === "Cpu")
        .filter((s) =>
          s.kind === "Temperature" ||
          s.kind === "Power" ||
          (s.kind === "Load" && /total|max/i.test(s.name)) ||
          (s.kind === "Clock" && /average/i.test(s.name))
        )
        .slice(0, 10)
        .map((s) => s.identifier);
    case "fans":
      return sensors
        .filter((s) => s.kind === "Fan" || (s.kind === "Control" && /fan/i.test(s.name)))
        .map((s) => s.identifier);
    case "disks":
      return sensors
        .filter((s) => s.hwType === "Storage")
        .map((s) => s.identifier);
    default:
      return selectDefaultSensors(sensors);
  }
}

interface GraphsTabProps {
  liveSnapshot: LiveSnapshot | null;
  onNavigateTab: (tab: TabKey) => void;
}

export function GraphsTab({ liveSnapshot, onNavigateTab }: GraphsTabProps) {
  const [dbSensors, setDbSensors] = useState<DbSensorInfo[]>([]);
  const [bounds, setBounds] = useState<DataBounds | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_SELECTED);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }
    return [];
  });

  const [presetRange, setPresetRange] = useState<RangePresetKey>("24h");
  const [customWindow, setCustomWindow] = useState<{ fromMs: number; toMs: number }>(() => {
    const now = Date.now();
    return { fromMs: now - 24 * 3600_000, toMs: now };
  });
  const [pickerSearch, setPickerSearch] = useState("");
  const [splitPanes, setSplitPanes] = useState<boolean>(() => {
    return localStorage.getItem(STORAGE_KEY_SPLIT) !== "false";
  });
  const [showConfigMarkers, setShowConfigMarkers] = useState(true);

  const [seriesData, setSeriesData] = useState<SeriesResponse | null>(null);
  const [rangeStats, setRangeStats] = useState<RangeSensorStat[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const isSilentRefreshRef = useRef(false);
  const dateInputFocusedRef = useRef(false);

  // Compute effective [fromMs, toMs]
  const effectiveWindow = useMemo(() => {
    const now = Date.now();
    if (presetRange === "custom") {
      return customWindow;
    }
    if (presetRange === "all") {
      if (bounds?.minTs && bounds?.maxTs) {
        const pad = Math.max(5_000, Math.round((bounds.maxTs - bounds.minTs) * 0.01));
        return { fromMs: bounds.minTs, toMs: Math.max(bounds.maxTs + pad, bounds.minTs + 60_000) };
      }
      return { fromMs: now - 24 * 3600_000, toMs: now };
    }
    const found = RANGE_PRESETS.find((p) => p.key === presetRange);
    const span = found ? found.ms : 24 * 3600_000;
    return { fromMs: now - span, toMs: now };
  }, [presetRange, customWindow, bounds, refreshTick]);

  // Load sensor catalog & bounds
  const loadCatalog = useCallback(async () => {
    try {
      const [sensors, b] = await Promise.all([api.listSensors(), api.getDataBounds()]);
      setDbSensors(sensors);
      setBounds(b);
      setSelectedIds((prev) => {
        const validPrev = prev.filter((id) => sensors.some((s) => s.identifier === id));
        if (validPrev.length > 0) return validPrev;
        const defaults = selectDefaultSensors(sensors);
        if (defaults.length > 0) {
          localStorage.setItem(STORAGE_KEY_SELECTED, JSON.stringify(defaults));
        }
        return defaults;
      });
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  // Auto-refresh every 5 seconds when viewing a relative "last N" preset (silently in-place)
  useEffect(() => {
    if (presetRange === "custom") return;
    const timer = window.setInterval(() => {
      if (dateInputFocusedRef.current) return;
      isSilentRefreshRef.current = true;
      setRefreshTick((t) => t + 1);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [presetRange]);

  // Fetch downsampled series & range stats whenever selection or time window changes
  useEffect(() => {
    let cancelled = false;
    const silent = isSilentRefreshRef.current;
    isSilentRefreshRef.current = false;

    async function runQuery() {
      if (selectedIds.length === 0) {
        setSeriesData(null);
        setRangeStats([]);
        setLoading(false);
        return;
      }
      if (!silent) {
        setLoading(true);
      }
      try {
        const [seriesResp, statsResp] = await Promise.all([
          api.getSeries(selectedIds, effectiveWindow.fromMs, effectiveWindow.toMs, 1400),
          api.getRangeStats(selectedIds, effectiveWindow.fromMs, effectiveWindow.toMs),
        ]);
        if (!cancelled) {
          setSeriesData(seriesResp);
          setRangeStats(statsResp);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(String(err));
        }
      } finally {
        if (!cancelled && !silent) {
          setLoading(false);
        }
      }
    }
    void runQuery();
    return () => {
      cancelled = true;
    };
  }, [selectedIds, effectiveWindow.fromMs, effectiveWindow.toMs]);

  const updateSelection = (next: string[]) => {
    setSelectedIds(next);
    try {
      localStorage.setItem(STORAGE_KEY_SELECTED, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const toggleSensor = (id: string) => {
    if (selectedIds.includes(id)) {
      updateSelection(selectedIds.filter((x) => x !== id));
    } else {
      updateSelection([...selectedIds, id]);
    }
  };

  const handleZoomOrPan = useCallback((newFromMs: number, newToMs: number) => {
    setPresetRange("custom");
    setCustomWindow({ fromMs: newFromMs, toMs: newToMs });
  }, []);

  const panWindow = (direction: -1 | 1) => {
    const span = Math.max(30_000, effectiveWindow.toMs - effectiveWindow.fromMs);
    const delta = Math.round(span * 0.5 * direction);
    handleZoomOrPan(effectiveWindow.fromMs + delta, effectiveWindow.toMs + delta);
  };

  const jumpToNow = () => {
    if (presetRange === "custom") {
      const span = Math.max(60_000, customWindow.toMs - customWindow.fromMs);
      const now = Date.now();
      setCustomWindow({ fromMs: now - span, toMs: now });
      setPresetRange("24h");
    } else {
      setRefreshTick((t) => t + 1);
    }
  };

  const enabledSensorsKey = liveSnapshot
    ? liveSnapshot.effectiveConfig.enabledSensors.join("\n")
    : null;

  const currentlyEnabledSet = useMemo(() => {
    if (enabledSensorsKey === null) return null;
    return new Set(enabledSensorsKey ? enabledSensorsKey.split("\n") : []);
  }, [enabledSensorsKey]);

  // Color assignment map across selected sensors
  const colorMap = useMemo(() => {
    const m = new Map<string, string>();
    selectedIds.forEach((id, idx) => {
      m.set(id, colorForIndex(idx));
    });
    return m;
  }, [selectedIds]);

  // Group dbSensors for sidebar picker
  const groupedPickerSensors = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    const groups: Record<HardwareCategory, DbSensorInfo[]> = {
      GPU: [],
      CPU: [],
      Disks: [],
      Fans: [],
      Other: [],
    };
    for (const s of dbSensors) {
      if (
        q &&
        !s.name.toLowerCase().includes(q) &&
        !s.hardware.toLowerCase().includes(q) &&
        !s.kind.toLowerCase().includes(q) &&
        !s.identifier.toLowerCase().includes(q)
      ) {
        continue;
      }
      groups[categorizeSensor(s.hwType, s.kind)].push(s);
    }
    return groups;
  }, [dbSensors, pickerSearch]);

  // Build chart panes (split by Kind+Unit when splitPanes is enabled, otherwise 1 shared pane)
  const panes = useMemo(() => {
    if (!seriesData || seriesData.series.length === 0) return [];
    if (!splitPanes) {
      const first = seriesData.series[0];
      return [
        {
          key: "combined",
          title: "Combined Telemetry",
          unit: seriesData.series.every((s) => s.unit === first.unit) ? first.unit : "",
          kind: first.kind,
          items: seriesData.series.map((s) => ({
            series: s,
            color: colorMap.get(s.identifier) ?? colorForIndex(0),
          })),
        },
      ];
    }

    const byGroup = new Map<
      string,
      { key: string; title: string; unit: string; kind: string; items: PaneSeriesItem[] }
    >();
    for (const s of seriesData.series) {
      const key = `${s.kind}:${s.unit}`;
      let entry = byGroup.get(key);
      if (!entry) {
        entry = {
          key,
          title: s.kind,
          unit: s.unit,
          kind: s.kind,
          items: [],
        };
        byGroup.set(key, entry);
      }
      entry.items.push({
        series: s,
        color: colorMap.get(s.identifier) ?? colorForIndex(0),
      });
    }
    return Array.from(byGroup.values());
  }, [seriesData, splitPanes, colorMap]);

  const statsMap = useMemo(() => {
    const m = new Map<string, RangeSensorStat>();
    for (const st of rangeStats) {
      m.set(st.identifier, st);
    }
    return m;
  }, [rangeStats]);

  const sensorById = useMemo(() => {
    const m = new Map<string, DbSensorInfo>();
    for (const s of dbSensors) {
      m.set(s.identifier, s);
    }
    return m;
  }, [dbSensors]);

  const noDatabaseYet = bounds !== null && (!bounds.databaseExists || bounds.sensorCount === 0);

  return (
    <div className="graphs-layout">
      {/* Left Sensor Picker Sidebar */}
      <aside className="picker-sidebar">
        <div className="picker-header">
          <div className="picker-title-row">
            <span className="section-label">Sensors</span>
            <span className="muted-count">{selectedIds.length} active</span>
          </div>
          <div className="preset-chips">
            <button
              type="button"
              className="chip-btn"
              onClick={() => updateSelection(applySensorPreset("temperatures", dbSensors))}
            >
              Temperatures
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => updateSelection(applySensorPreset("gpu", dbSensors))}
            >
              GPU overview
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => updateSelection(applySensorPreset("cpu", dbSensors))}
            >
              CPU overview
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => updateSelection(applySensorPreset("fans", dbSensors))}
            >
              Fans
            </button>
            <button
              type="button"
              className="chip-btn"
              onClick={() => updateSelection(applySensorPreset("disks", dbSensors))}
            >
              Disks
            </button>
          </div>
          <div className="search-input-wrap">
            <Search size={13} className="search-icon" />
            <input
              type="text"
              value={pickerSearch}
              onChange={(e) => setPickerSearch(e.target.value)}
              placeholder="Filter recorded sensors..."
              className="compact-input"
            />
          </div>
        </div>

        <div className="picker-list">
          {dbSensors.length === 0 ? (
            <div className="empty-sidebar-msg">
              No recorded sensors in SQLite yet. Install/start the service on the Service tab or configure sensors on the Sensors tab.
            </div>
          ) : (
            (["GPU", "CPU", "Disks", "Fans", "Other"] as HardwareCategory[]).map((cat) => {
              const list = groupedPickerSensors[cat];
              if (list.length === 0) return null;
              return (
                <div key={cat} className="picker-group">
                  <div className="picker-group-header">
                    <span>{cat}</span>
                    <span className="muted-count">{list.length}</span>
                  </div>
                  {list.map((sensor) => {
                    const checked = selectedIds.includes(sensor.identifier);
                    const color = colorMap.get(sensor.identifier);
                    const notCurrentlyLogged =
                      currentlyEnabledSet !== null && !currentlyEnabledSet.has(sensor.identifier);

                    return (
                      <label
                        key={sensor.identifier}
                        className={`picker-item ${checked ? "is-selected" : ""}`}
                        title={`${sensor.hardware} • ${sensor.identifier}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSensor(sensor.identifier)}
                        />
                        <span
                          className="picker-swatch"
                          style={{
                            backgroundColor: checked ? color : "transparent",
                            borderColor: checked ? color : "#475569",
                          }}
                        />
                        <div className="picker-item-body">
                          <div className="picker-item-top">
                            <span className="picker-sensor-name">{sensor.name}</span>
                            <span className="picker-sensor-kind">{sensor.unit || sensor.kind}</span>
                          </div>
                          <div className="picker-item-sub">
                            <span className="truncate">{sensor.hardware}</span>
                            {notCurrentlyLogged && (
                              <span className="badge-inactive" title="Historical data preserved, but not currently enabled for logging">
                                not currently logged
                              </span>
                            )}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Main Graph & Readout Workspace */}
      <section className="graphs-main">
        {/* Time Navigation Toolbar */}
        <div className="time-toolbar">
          <div className="range-preset-group">
            {RANGE_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                className={`toolbar-btn ${presetRange === p.key ? "is-active" : ""}`}
                onClick={() => setPresetRange(p.key)}
              >
                {p.label}
              </button>
            ))}
            <button
              type="button"
              className={`toolbar-btn ${presetRange === "all" ? "is-active" : ""}`}
              onClick={() => setPresetRange("all")}
            >
              All
            </button>
          </div>

          <div className="custom-date-group">
            <input
              type="datetime-local"
              className="date-input"
              value={toDateTimeLocalInput(effectiveWindow.fromMs)}
              onFocus={() => {
                dateInputFocusedRef.current = true;
              }}
              onBlur={() => {
                dateInputFocusedRef.current = false;
              }}
              onChange={(e) => {
                const ts = new Date(e.target.value).getTime();
                if (Number.isFinite(ts) && ts < effectiveWindow.toMs) {
                  handleZoomOrPan(ts, effectiveWindow.toMs);
                }
              }}
            />
            <span className="muted-sep">→</span>
            <input
              type="datetime-local"
              className="date-input"
              value={toDateTimeLocalInput(effectiveWindow.toMs)}
              onFocus={() => {
                dateInputFocusedRef.current = true;
              }}
              onBlur={() => {
                dateInputFocusedRef.current = false;
              }}
              onChange={(e) => {
                const ts = new Date(e.target.value).getTime();
                if (Number.isFinite(ts) && ts > effectiveWindow.fromMs) {
                  handleZoomOrPan(effectiveWindow.fromMs, ts);
                }
              }}
            />
          </div>

          <div className="nav-action-group">
            <button
              type="button"
              className="icon-btn"
              title="Pan backward 50%"
              onClick={() => panWindow(-1)}
            >
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Pan forward 50%"
              onClick={() => panWindow(1)}
            >
              <ChevronRight size={15} />
            </button>
            <button
              type="button"
              className="toolbar-btn"
              title="Jump to live window"
              onClick={jumpToNow}
            >
              <RotateCcw size={13} />
              <span>Now</span>
            </button>
            <button
              type="button"
              className={`toolbar-btn ${splitPanes ? "is-active" : ""}`}
              title="Split panes by sensor kind/unit"
              onClick={() => {
                const next = !splitPanes;
                setSplitPanes(next);
                localStorage.setItem(STORAGE_KEY_SPLIT, String(next));
              }}
            >
              <Layers size={13} />
              <span>Split Panes</span>
            </button>
            <button
              type="button"
              className={`toolbar-btn ${showConfigMarkers ? "is-active" : ""}`}
              title="Show dashed vertical markers where collection settings changed"
              onClick={() => setShowConfigMarkers((v) => !v)}
            >
              <SlidersHorizontal size={13} />
              <span>Config Marks</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Refresh data"
              onClick={() => {
                void loadCatalog();
                setRefreshTick((t) => t + 1);
              }}
            >
              <RefreshCw size={14} className={loading ? "spin" : ""} />
            </button>
          </div>
        </div>

        {error && <div className="alert-banner alert-error">{error}</div>}

        {noDatabaseYet ? (
          <div className="empty-state-card">
            <h3>No Historical Telemetry Yet</h3>
            <p>
              The SQLite database does not contain recorded samples yet. Install and start the
              background collector service to begin logging hardware sensors automatically.
            </p>
            <div className="empty-state-actions">
              <button
                type="button"
                className="primary-btn"
                onClick={() => onNavigateTab("service")}
              >
                Open Service Setup
              </button>
              <button
                type="button"
                className="secondary-btn"
                onClick={() => onNavigateTab("sensors")}
              >
                Inspect Live Sensors
              </button>
            </div>
          </div>
        ) : selectedIds.length === 0 ? (
          <div className="empty-state-card">
            <h3>Select Sensors to Graph</h3>
            <p>Pick one or more sensors or click a preset in the left sidebar.</p>
          </div>
        ) : (
          <>
            <div className="panes-stack">
              {panes.map((pane) => (
                <UPlotPane
                  key={pane.key}
                  title={pane.title}
                  unit={pane.unit}
                  kind={pane.kind}
                  items={pane.items}
                  fromMs={effectiveWindow.fromMs}
                  toMs={effectiveWindow.toMs}
                  bucketMs={seriesData?.bucketMs ?? 5_000}
                  height={panes.length === 1 ? 390 : panes.length === 2 ? 250 : 210}
                  configChanges={seriesData?.configChanges ?? []}
                  showConfigMarkers={showConfigMarkers}
                  onSelectRange={handleZoomOrPan}
                />
              ))}
            </div>

            <div className="chart-hint-bar">
              <span>
                Drag horizontally on any chart to zoom • Ctrl+Wheel to zoom • Shift+Wheel to pan •
                Shaded band shows min–max spike envelope ({seriesData ? `${(seriesData.bucketMs / 1000).toFixed(seriesData.bucketMs < 10_000 ? 1 : 0)}s bucket` : "raw"})
              </span>
              {bounds?.minTs && (
                <span>
                  DB history: {formatLocalDateTime(bounds.minTs)} →{" "}
                  {bounds.maxTs ? formatAgeSeconds((Date.now() - bounds.maxTs) / 1000) : "now"}
                </span>
              )}
            </div>

            {/* Visible-Range Readout Table */}
            <div className="stats-card">
              <div className="stats-card-header">
                <span className="section-label">Visible Range Summary</span>
                <span className="muted-count">
                  {formatLocalDateTime(effectiveWindow.fromMs)} —{" "}
                  {formatLocalDateTime(effectiveWindow.toMs)}
                </span>
              </div>
              <table className="dense-table">
                <thead>
                  <tr>
                    <th>Sensor</th>
                    <th>Hardware</th>
                    <th className="num-col">Min</th>
                    <th className="num-col">Avg</th>
                    <th className="num-col">Max</th>
                    <th className="num-col">Latest</th>
                    <th className="num-col">Samples</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedIds.map((id) => {
                    const meta = sensorById.get(id);
                    const st = statsMap.get(id);
                    if (!meta) return null;
                    const color = colorMap.get(id) ?? "#22d3ee";
                    return (
                      <tr key={id}>
                        <td>
                          <div className="sensor-cell">
                            <span className="legend-dot" style={{ backgroundColor: color }} />
                            <span>{meta.name}</span>
                            <span className="kind-pill">{meta.kind}</span>
                          </div>
                        </td>
                        <td className="muted-cell">{meta.hardware}</td>
                        <td className="num-col mono">
                          {formatSensorValue(st?.min, meta.unit, meta.kind)}
                        </td>
                        <td className="num-col mono">
                          {formatSensorValue(st?.avg, meta.unit, meta.kind)}
                        </td>
                        <td className="num-col mono strong-val">
                          {formatSensorValue(st?.max, meta.unit, meta.kind)}
                        </td>
                        <td className="num-col mono">
                          {formatSensorValue(st?.latest, meta.unit, meta.kind)}
                        </td>
                        <td className="num-col mono muted-cell">
                          {(st?.count ?? 0).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
