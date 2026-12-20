import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Radio,
  RotateCcw,
  Save,
  Search,
} from "lucide-react";
import { api } from "../api";
import type {
  DbSensorInfo,
  LiveSnapshot,
  ServiceHealthReport,
  TabKey,
} from "../types";
import {
  estimateStorageGrowth,
  formatAgeSeconds,
  formatSensorValue,
} from "../utils/format";

interface UnifiedSensorRow {
  identifier: string;
  hardware: string;
  hwType: string;
  name: string;
  kind: string;
  unit: string;
  value: number | null;
  recommendedDefault: boolean;
  missingFromLive: boolean;
  hasHistory: boolean;
}

type SortMode = "hardware" | "name" | "value-desc";

const KIND_FILTERS = [
  "All",
  "Enabled",
  "Temperature",
  "Load",
  "Clock",
  "Fan",
  "Power",
  "Memory",
  "Throughput",
  "Voltage",
] as const;

interface SensorsTabProps {
  health: ServiceHealthReport | null;
  onLiveUpdate: (snap: LiveSnapshot | null) => void;
  onNavigateTab: (tab: TabKey) => void;
}

export function SensorsTab({ health, onLiveUpdate, onNavigateTab }: SensorsTabProps) {
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [dbSensors, setDbSensors] = useState<DbSensorInfo[]>([]);
  const [draftInterval, setDraftInterval] = useState<number>(5);
  const [draftEnabled, setDraftEnabled] = useState<Set<string>>(new Set());
  const [initializedDraft, setInitializedDraft] = useState(false);

  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<(typeof KIND_FILTERS)[number]>("All");
  const [sortMode, setSortMode] = useState<SortMode>("hardware");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingSyncSinceMs, setPendingSyncSinceMs] = useState<number | null>(null);
  const [lastSyncedNotice, setLastSyncedNotice] = useState<string | null>(null);

  // Initial load of config.json + historical sensors + live.json
  const loadInitial = useCallback(async () => {
    try {
      const [cfg, hist, liveSnap] = await Promise.all([
        api.getConfig(),
        api.listSensors(),
        api.getLive(),
      ]);
      setDbSensors(hist);
      setLive(liveSnap);
      onLiveUpdate(liveSnap);

      if (!initializedDraft) {
        const interval =
          cfg.sampleIntervalSeconds ??
          liveSnap?.effectiveConfig.sampleIntervalSeconds ??
          5;
        setDraftInterval(interval);

        if (cfg.enabledSensors && cfg.enabledSensors.length > 0) {
          setDraftEnabled(new Set(cfg.enabledSensors));
        } else if (liveSnap) {
          setDraftEnabled(new Set(liveSnap.effectiveConfig.enabledSensors));
        }
        setInitializedDraft(true);
      }
    } catch (err) {
      setSaveError(String(err));
    }
  }, [initializedDraft, onLiveUpdate]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Touch live.heartbeat immediately and every 4s while Sensors tab is open, and poll live.json every 1s
  useEffect(() => {
    void api.touchHeartbeat().catch(() => {});
    const hbTimer = window.setInterval(() => {
      void api.touchHeartbeat().catch(() => {});
    }, 4_000);

    const pollTimer = window.setInterval(async () => {
      try {
        const snap = await api.getLive();
        setLive(snap);
        onLiveUpdate(snap);
      } catch {
        // Ignore transient read lock
      }
    }, 1_000);

    return () => {
      window.clearInterval(hbTimer);
      window.clearInterval(pollTimer);
    };
  }, [onLiveUpdate]);

  // Detect when the service picks up newly applied settings
  useEffect(() => {
    if (pendingSyncSinceMs === null || !live) return;
    const eff = live.effectiveConfig;
    const effSet = new Set(eff.enabledSensors);
    const sameCount = effSet.size === draftEnabled.size;
    const sameItems =
      sameCount && Array.from(draftEnabled).every((id) => effSet.has(id));
    if (eff.sampleIntervalSeconds === draftInterval && sameItems) {
      setPendingSyncSinceMs(null);
      setLastSyncedNotice(
        `Applied and confirmed by service (${eff.enabledSensors.length} sensors @ ${eff.sampleIntervalSeconds}s)`
      );
    }
  }, [live, pendingSyncSinceMs, draftEnabled, draftInterval]);

  // Merge live sensors + historical-only missing sensors
  const allRows = useMemo<UnifiedSensorRow[]>(() => {
    const dbSet = new Map<string, DbSensorInfo>();
    for (const s of dbSensors) {
      dbSet.set(s.identifier, s);
    }

    const out: UnifiedSensorRow[] = [];
    const seen = new Set<string>();

    if (live) {
      for (const s of live.sensors) {
        seen.add(s.identifier);
        out.push({
          identifier: s.identifier,
          hardware: s.hardware,
          hwType: s.hwType,
          name: s.name,
          kind: s.kind,
          unit: s.unit,
          value: s.value,
          recommendedDefault: s.recommendedDefault,
          missingFromLive: false,
          hasHistory: dbSet.has(s.identifier),
        });
      }
    }

    // Append sensors that were logged historically in SQLite but are not in live.json
    for (const hist of dbSensors) {
      if (!seen.has(hist.identifier)) {
        out.push({
          identifier: hist.identifier,
          hardware: hist.hardware,
          hwType: hist.hwType,
          name: hist.name,
          kind: hist.kind,
          unit: hist.unit,
          value: null,
          recommendedDefault: false,
          missingFromLive: true,
          hasHistory: true,
        });
      }
    }
    return out;
  }, [live, dbSensors]);

  // Baseline effective state for dirty comparison
  const baselineInterval = live?.effectiveConfig.sampleIntervalSeconds ?? 5;
  const baselineSet = useMemo(
    () => new Set(live?.effectiveConfig.enabledSensors ?? []),
    [live]
  );

  const isDirty = useMemo(() => {
    if (!initializedDraft) return false;
    if (draftInterval !== baselineInterval) return true;
    if (draftEnabled.size !== baselineSet.size) return true;
    for (const id of draftEnabled) {
      if (!baselineSet.has(id)) return true;
    }
    return false;
  }, [initializedDraft, draftInterval, baselineInterval, draftEnabled, baselineSet]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = allRows.filter((row) => {
      if (kindFilter === "Enabled" && !draftEnabled.has(row.identifier)) {
        return false;
      } else if (kindFilter === "Memory") {
        if (row.kind !== "Data" && row.kind !== "SmallData" && row.hwType !== "Memory") {
          return false;
        }
      } else if (kindFilter !== "All" && kindFilter !== "Enabled") {
        if (row.kind !== kindFilter) return false;
      }

      if (q) {
        return (
          row.name.toLowerCase().includes(q) ||
          row.hardware.toLowerCase().includes(q) ||
          row.kind.toLowerCase().includes(q) ||
          row.identifier.toLowerCase().includes(q)
        );
      }
      return true;
    });

    if (sortMode === "name") {
      return [...list].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sortMode === "value-desc") {
      return [...list].sort((a, b) => {
        const av = a.value ?? Number.NEGATIVE_INFINITY;
        const bv = b.value ?? Number.NEGATIVE_INFINITY;
        return bv - av;
      });
    }
    return list;
  }, [allRows, search, kindFilter, sortMode, draftEnabled]);

  const groupedByHardware = useMemo(() => {
    const m = new Map<string, UnifiedSensorRow[]>();
    for (const row of filteredRows) {
      const key = row.hardware;
      const arr = m.get(key) ?? [];
      arr.push(row);
      m.set(key, arr);
    }
    return Array.from(m.entries());
  }, [filteredRows]);

  const toggleOne = (id: string) => {
    setLastSyncedNotice(null);
    setDraftEnabled((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const setBulk = (ids: string[], enable: boolean) => {
    setLastSyncedNotice(null);
    setDraftEnabled((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (enable) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const resetToRecommendedDefaults = () => {
    setLastSyncedNotice(null);
    const defaults = allRows
      .filter((r) => r.recommendedDefault)
      .map((r) => r.identifier);
    setDraftEnabled(new Set(defaults));
    setDraftInterval(5);
  };

  const discardChanges = () => {
    setDraftInterval(baselineInterval);
    setDraftEnabled(new Set(baselineSet));
    setSaveError(null);
  };

  const handleApply = async () => {
    setSaving(true);
    setSaveError(null);
    setLastSyncedNotice(null);
    try {
      const clamped = Math.max(1, Math.min(300, Math.round(draftInterval || 5)));
      setDraftInterval(clamped);
      await api.saveConfig({
        schemaVersion: 1,
        sampleIntervalSeconds: clamped,
        enabledSensors: Array.from(draftEnabled).sort(),
      });
      if (serviceRunning) {
        setPendingSyncSinceMs(Date.now());
      } else {
        setLastSyncedNotice(
          "Saved to config.json. Start the service on the Service tab so collection begins."
        );
      }
    } catch (err) {
      setSaveError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const copyIdentifier = async (identifier: string) => {
    try {
      await navigator.clipboard.writeText(identifier);
      setCopiedId(identifier);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === identifier ? null : cur));
      }, 1500);
    } catch {
      // ignore
    }
  };

  const estimate = useMemo(
    () => estimateStorageGrowth(draftEnabled.size, draftInterval),
    [draftEnabled.size, draftInterval]
  );

  const liveAgeSec = live ? Math.max(0, (Date.now() - live.timestampMs) / 1000) : null;
  const liveFresh = liveAgeSec !== null && liveAgeSec < 8;
  const serviceRunning = health?.running ?? liveFresh;

  return (
    <div className="sensors-page">
      {/* Warning if service is stopped or missing */}
      {!serviceRunning && (
        <div className="alert-banner alert-warn">
          <div className="alert-row">
            <AlertTriangle size={16} />
            <span>
              The Cor3HwLogger background service is not currently running. Live sensor readings will
              not update and config changes will not take effect until the service is started.
            </span>
          </div>
          <button
            type="button"
            className="toolbar-btn"
            onClick={() => onNavigateTab("service")}
          >
            Manage Service
          </button>
        </div>
      )}

      {/* Warning if PawnIO kernel driver is missing */}
      {live && !live.driverStatus.driverRunning && (
        <div className="alert-banner alert-info">
          <div className="alert-row">
            <AlertTriangle size={15} />
            <span>{live.driverStatus.detail}</span>
          </div>
          <button
            type="button"
            className="toolbar-btn"
            onClick={() => onNavigateTab("service")}
          >
            Install Driver
          </button>
        </div>
      )}

      {live?.effectiveConfig.lastConfigError && (
        <div className="alert-banner alert-error">
          Service reported a config.json validation error (keeping previous config):{" "}
          {live.effectiveConfig.lastConfigError}
        </div>
      )}

      {saveError && <div className="alert-banner alert-error">{saveError}</div>}

      {/* Top Collection Settings + Storage Estimate + Apply Bar */}
      <div className="collection-control-card">
        <div className="control-block">
          <label className="control-label" htmlFor="sample-interval-input">
            Sample Interval (s)
          </label>
          <div className="interval-controls">
            <input
              id="sample-interval-input"
              type="number"
              min={1}
              max={300}
              value={draftInterval}
              onChange={(e) => {
                setLastSyncedNotice(null);
                setDraftInterval(Number(e.target.value));
              }}
              className="number-input"
            />
            {[1, 2, 5, 10, 30].map((sec) => (
              <button
                key={sec}
                type="button"
                className={`chip-btn ${draftInterval === sec ? "is-active" : ""}`}
                onClick={() => {
                  setLastSyncedNotice(null);
                  setDraftInterval(sec);
                }}
              >
                {sec}s
              </button>
            ))}
          </div>
        </div>

        <div className="control-block">
          <span className="control-label">Estimated SQLite Growth</span>
          <div className="storage-readout">
            <Database size={14} className="accent-icon" />
            <span className="mono strong-val">
              ~{estimate.mbPerDay < 1 ? estimate.mbPerDay.toFixed(2) : estimate.mbPerDay.toFixed(1)}{" "}
              MB/day
            </span>
            <span className="muted-sep">•</span>
            <span className="mono">
              ~{estimate.gbPerYear < 1 ? estimate.gbPerYear.toFixed(2) : estimate.gbPerYear.toFixed(1)}{" "}
              GB/year
            </span>
            <span className="muted-count">
              ({draftEnabled.size} sensors • ~{Math.round(estimate.rowsPerDay).toLocaleString()} rows/day)
            </span>
          </div>
        </div>

        <div className="apply-actions">
          {pendingSyncSinceMs !== null && (
            <span className="sync-status pending">Waiting for service reload…</span>
          )}
          {lastSyncedNotice && pendingSyncSinceMs === null && (
            <span className="sync-status synced">
              <CheckCircle2 size={14} />
              <span>{lastSyncedNotice}</span>
            </span>
          )}
          {isDirty && (
            <button type="button" className="secondary-btn" onClick={discardChanges}>
              Discard
            </button>
          )}
          <button
            type="button"
            className={`primary-btn ${!isDirty && pendingSyncSinceMs === null ? "is-subtle" : ""}`}
            disabled={saving}
            onClick={handleApply}
          >
            <Save size={14} />
            <span>{saving ? "Saving…" : isDirty ? "Apply Changes" : "Apply"}</span>
          </button>
        </div>
      </div>

      {/* Filter, Search, Sort & Bulk Toolbar */}
      <div className="sensors-toolbar">
        <div className="search-input-wrap wide">
          <Search size={14} className="search-icon" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by sensor name, hardware, kind, or LHM identifier..."
            className="compact-input"
          />
        </div>

        <div className="filter-pills">
          {KIND_FILTERS.map((kf) => (
            <button
              key={kf}
              type="button"
              className={`chip-btn ${kindFilter === kf ? "is-active" : ""}`}
              onClick={() => setKindFilter(kf)}
            >
              {kf}
            </button>
          ))}
        </div>

        <div className="bulk-toolbar-right">
          <button
            type="button"
            className="toolbar-btn"
            title="Cycle sort order (Hardware / Name / Live Value) to compare against HWiNFO"
            onClick={() =>
              setSortMode((m) =>
                m === "hardware" ? "name" : m === "name" ? "value-desc" : "hardware"
              )
            }
          >
            <ArrowUpDown size={13} />
            <span>
              Sort:{" "}
              {sortMode === "hardware"
                ? "Hardware"
                : sortMode === "name"
                  ? "Name"
                  : "Value ↓"}
            </span>
          </button>
          <button
            type="button"
            className="toolbar-btn"
            onClick={() =>
              setBulk(
                filteredRows.map((r) => r.identifier),
                true
              )
            }
          >
            Enable Shown
          </button>
          <button
            type="button"
            className="toolbar-btn"
            onClick={() =>
              setBulk(
                filteredRows.map((r) => r.identifier),
                false
              )
            }
          >
            Disable Shown
          </button>
          <button
            type="button"
            className="toolbar-btn"
            title="Restore recommended ~25-40 desktop telemetry sensors"
            onClick={resetToRecommendedDefaults}
          >
            <RotateCcw size={13} />
            <span>Recommended Defaults</span>
          </button>
          <button
            type="button"
            className="toolbar-btn"
            onClick={() =>
              setBulk(
                allRows.map((r) => r.identifier),
                true
              )
            }
          >
            Enable All
          </button>
        </div>
      </div>

      {/* Live Feed Status Strip */}
      <div className="live-feed-strip">
        <div className="live-indicator">
          <Radio size={13} className={liveFresh ? "pulse-green" : "muted-icon"} />
          <span>
            Live feed:{" "}
            {live
              ? `${live.sensors.length} hardware sensors • refreshed ${formatAgeSeconds(liveAgeSec)} (${live.liveModeActive ? "1s live mode" : `${live.effectiveConfig.sampleIntervalSeconds}s idle cadence`})`
              : "live.json not available yet"}
          </span>
        </div>
        <span className="muted-count">
          Showing {filteredRows.length} of {allRows.length} sensors • Service logging{" "}
          {live?.effectiveConfig.enabledSensors.length ?? 0} sensors @{" "}
          {live?.effectiveConfig.sampleIntervalSeconds ?? draftInterval}s
        </span>
      </div>

      {/* Sensor Table Grouped by Hardware (or flat when sorted by Name/Value) */}
      {allRows.length === 0 ? (
        <div className="empty-state-card">
          <h3>No Live or Historical Sensors Found</h3>
          <p>
            Start or install the Cor3HwLogger service on the Service tab so it can enumerate your
            hardware sensors and publish live readings.
          </p>
          <button
            type="button"
            className="primary-btn"
            onClick={() => onNavigateTab("service")}
          >
            Go to Service Tab
          </button>
        </div>
      ) : sortMode === "hardware" ? (
        <div className="hardware-groups-stack">
          {groupedByHardware.map(([hwName, rows]) => {
            const enabledInGroup = rows.filter((r) => draftEnabled.has(r.identifier)).length;
            return (
              <div key={hwName} className="hw-group-card">
                <div className="hw-group-header">
                  <div className="hw-group-title">
                    <span>{hwName}</span>
                    <span className="kind-pill">{rows[0]?.hwType}</span>
                    <span className="muted-count">
                      {enabledInGroup}/{rows.length} enabled
                    </span>
                  </div>
                  <div className="hw-group-actions">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() =>
                        setBulk(
                          rows.map((r) => r.identifier),
                          true
                        )
                      }
                    >
                      Enable group
                    </button>
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() =>
                        setBulk(
                          rows.map((r) => r.identifier),
                          false
                        )
                      }
                    >
                      Disable group
                    </button>
                  </div>
                </div>
                <SensorRowsTable
                  rows={rows}
                  showHardwareCol={false}
                  draftEnabled={draftEnabled}
                  effectiveSet={baselineSet}
                  copiedId={copiedId}
                  onToggle={toggleOne}
                  onCopy={copyIdentifier}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="hw-group-card">
          <SensorRowsTable
            rows={filteredRows}
            showHardwareCol={true}
            draftEnabled={draftEnabled}
            effectiveSet={baselineSet}
            copiedId={copiedId}
            onToggle={toggleOne}
            onCopy={copyIdentifier}
          />
        </div>
      )}
    </div>
  );
}

interface SensorRowsTableProps {
  rows: UnifiedSensorRow[];
  showHardwareCol: boolean;
  draftEnabled: Set<string>;
  effectiveSet: Set<string>;
  copiedId: string | null;
  onToggle: (identifier: string) => void;
  onCopy: (identifier: string) => void;
}

function SensorRowsTable({
  rows,
  showHardwareCol,
  draftEnabled,
  effectiveSet,
  copiedId,
  onToggle,
  onCopy,
}: SensorRowsTableProps) {
  return (
    <table className="dense-table sensors-table">
      <thead>
        <tr>
          <th style={{ width: 66 }}>Log</th>
          <th>Sensor Name</th>
          {showHardwareCol && <th>Hardware</th>}
          <th style={{ width: 115 }}>Kind</th>
          <th className="num-col" style={{ width: 135 }}>
            Live Value
          </th>
          <th>Identifier</th>
          <th style={{ width: 130 }}>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const enabled = draftEnabled.has(row.identifier);
          const activelyLogged = effectiveSet.has(row.identifier);
          return (
            <tr key={row.identifier} className={enabled ? "row-enabled" : ""}>
              <td>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  className={`toggle-switch ${enabled ? "is-on" : ""}`}
                  onClick={() => onToggle(row.identifier)}
                >
                  <span className="toggle-thumb" />
                </button>
              </td>
              <td>
                <div className="sensor-cell">
                  <span className="sensor-primary-name">{row.name}</span>
                  {row.recommendedDefault && (
                    <span className="badge-default" title="Included in recommended default sensor set">
                      default
                    </span>
                  )}
                </div>
              </td>
              {showHardwareCol && <td className="muted-cell">{row.hardware}</td>}
              <td>
                <span className="kind-pill">{row.kind}</span>
              </td>
              <td className="num-col mono live-val-cell">
                {formatSensorValue(row.value, row.unit, row.kind)}
              </td>
              <td className="mono id-cell">
                <span>{row.identifier}</span>
                <button
                  type="button"
                  className="copy-id-btn"
                  title="Copy sensor identifier"
                  onClick={() => onCopy(row.identifier)}
                >
                  {copiedId === row.identifier ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </td>
              <td>
                {row.missingFromLive ? (
                  <span className="badge-missing" title="Logged before, but no longer detected on current hardware">
                    Missing
                  </span>
                ) : activelyLogged ? (
                  <span className="badge-logging">Logging</span>
                ) : row.hasHistory ? (
                  <span className="badge-inactive">Paused (has history)</span>
                ) : (
                  <span className="muted-cell">Not logged</span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
