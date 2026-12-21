import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import type {
  DataBounds,
  DbSensorInfo,
  LiveSnapshot,
  RangeSensorStat,
  SensorGraphProfile,
  SeriesResponse,
  TabKey,
  TimeTag,
} from "../types";
import {
  categorizeSensor,
  colorForIndex,
  DEFAULT_TAG_COLOR,
  formatAgeSeconds,
  formatLocalDateTime,
  formatSensorValue,
  formatTagBadgeTime,
  type HardwareCategory,
  hexToRgba,
  TAG_COLORS,
  toDateTimeLocalInput,
} from "../utils/format";
import { UPlotPane, type PaneSeriesItem } from "./UPlotPane";
import { ProfileManagerModal, type BuiltinProfileDef } from "./ProfileManagerModal";

const STORAGE_KEY_SELECTED = "cor3hwlogger.selectedSensors.v1";
const STORAGE_KEY_ACTIVE_PROFILE = "cor3hwlogger.activeProfile.v1";
const STORAGE_KEY_SPLIT = "cor3hwlogger.splitPanes.v1";
const STORAGE_KEY_SHOW_TAGS = "cor3hwlogger.showTags.v1";

const BUILTIN_PROFILES: readonly BuiltinProfileDef[] = [
  { id: "builtin:temperatures", presetKey: "temperatures", name: "Temperatures" },
  { id: "builtin:gpu", presetKey: "gpu", name: "GPU overview" },
  { id: "builtin:cpu", presetKey: "cpu", name: "CPU overview" },
  { id: "builtin:fans", presetKey: "fans", name: "Fans" },
  { id: "builtin:disks", presetKey: "disks", name: "Disks" },
] as const;

function areSensorSetsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  if (setB.size !== a.length) {
    const setA = new Set(a);
    if (setA.size !== setB.size) return false;
    for (const id of setA) {
      if (!setB.has(id)) return false;
    }
    return true;
  }
  for (const id of a) {
    if (!setB.has(id)) return false;
  }
  return true;
}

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
  const [showTags, setShowTags] = useState<boolean>(() => {
    return localStorage.getItem(STORAGE_KEY_SHOW_TAGS) !== "false";
  });
  const [tags, setTags] = useState<TimeTag[]>([]);
  const [profiles, setProfiles] = useState<SensorGraphProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY_ACTIVE_PROFILE) || null;
    } catch {
      return null;
    }
  });
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement | null>(null);

  const [tagModal, setTagModal] = useState<{
    id?: string;
    ts: number;
    label: string;
    note: string;
    color: string;
  } | null>(null);
  const [tagSaving, setTagSaving] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);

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

  const persistActiveProfile = useCallback((nextId: string | null) => {
    setActiveProfileId(nextId);
    try {
      if (nextId) {
        localStorage.setItem(STORAGE_KEY_ACTIVE_PROFILE, nextId);
      } else {
        localStorage.removeItem(STORAGE_KEY_ACTIVE_PROFILE);
      }
    } catch {
      // ignore
    }
  }, []);

  // Close custom profile dropdown on outside click or Escape
  useEffect(() => {
    if (!profileMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        profileMenuRef.current &&
        !profileMenuRef.current.contains(e.target as Node)
      ) {
        setProfileMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProfileMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [profileMenuOpen]);

  // Load sensor catalog, bounds, user time tags & custom graph profiles
  const loadCatalog = useCallback(async () => {
    try {
      const [sensors, b, loadedTags, loadedProfiles] = await Promise.all([
        api.listSensors(),
        api.getDataBounds(),
        api.listTags().catch(() => [] as TimeTag[]),
        api.listProfiles().catch(() => [] as SensorGraphProfile[]),
      ]);
      setDbSensors(sensors);
      setBounds(b);
      setTags(loadedTags);
      setProfiles(loadedProfiles);
      setActiveProfileId((prevId) => {
        if (!prevId) return null;
        if (prevId.startsWith("builtin:")) {
          const exists = BUILTIN_PROFILES.some((bp) => bp.id === prevId);
          if (!exists) {
            localStorage.removeItem(STORAGE_KEY_ACTIVE_PROFILE);
            return null;
          }
          return prevId;
        }
        const found = loadedProfiles.some((p) => p.id === prevId);
        if (!found) {
          localStorage.removeItem(STORAGE_KEY_ACTIVE_PROFILE);
          return null;
        }
        return prevId;
      });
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
      if (dateInputFocusedRef.current || tagModal !== null || profileModalOpen) return;
      isSilentRefreshRef.current = true;
      setRefreshTick((t) => t + 1);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [presetRange, tagModal, profileModalOpen]);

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

  const resolveProfileSensors = useCallback(
    (profileId: string): string[] | null => {
      const builtin = BUILTIN_PROFILES.find((bp) => bp.id === profileId);
      if (builtin) {
        return applySensorPreset(builtin.presetKey, dbSensors);
      }
      const custom = profiles.find((p) => p.id === profileId);
      if (!custom) return null;
      if (dbSensors.length === 0) return custom.sensors;
      const recorded = custom.sensors.filter((id) =>
        dbSensors.some((s) => s.identifier === id)
      );
      return recorded.length > 0 ? recorded : custom.sensors;
    },
    [dbSensors, profiles]
  );

  const activeCustomProfile = useMemo(() => {
    if (!activeProfileId || activeProfileId.startsWith("builtin:")) return null;
    return profiles.find((p) => p.id === activeProfileId) ?? null;
  }, [activeProfileId, profiles]);

  const handleSelectBuiltinProfile = (builtin: BuiltinProfileDef) => {
    setProfileMenuOpen(false);
    persistActiveProfile(builtin.id);
    updateSelection(applySensorPreset(builtin.presetKey, dbSensors));
  };

  const handleSelectCustomProfile = (profile: SensorGraphProfile) => {
    setProfileMenuOpen(false);
    persistActiveProfile(profile.id);
    const applicable =
      dbSensors.length > 0
        ? profile.sensors.filter((id) => dbSensors.some((s) => s.identifier === id))
        : profile.sensors;
    updateSelection(applicable.length > 0 ? applicable : profile.sensors);
  };

  const handleProfileSaved = useCallback(
    (saved: SensorGraphProfile, applyToGraph: boolean) => {
      setProfiles((prev) => {
        const next = prev.filter((p) => p.id !== saved.id);
        next.push(saved);
        next.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        return next;
      });

      if (applyToGraph || activeProfileId === saved.id) {
        persistActiveProfile(saved.id);
        const applicable =
          dbSensors.length > 0
            ? saved.sensors.filter((id) => dbSensors.some((s) => s.identifier === id))
            : saved.sensors;
        updateSelection(applicable.length > 0 ? applicable : saved.sensors);
      }

      if (applyToGraph) {
        setProfileModalOpen(false);
      }
    },
    [activeProfileId, dbSensors, persistActiveProfile]
  );

  const handleProfileDeleted = useCallback(
    (deletedId: string) => {
      setProfiles((prev) => prev.filter((p) => p.id !== deletedId));
      if (activeProfileId === deletedId) {
        persistActiveProfile(null);
      }
    },
    [activeProfileId, persistActiveProfile]
  );

  const resolveBuiltinSensors = useCallback(
    (presetKey: BuiltinProfileDef["presetKey"]) => applySensorPreset(presetKey, dbSensors),
    [dbSensors]
  );

  const toggleSensor = (id: string) => {
    const next = selectedIds.includes(id)
      ? selectedIds.filter((x) => x !== id)
      : [...selectedIds, id];
    updateSelection(next);
    if (activeProfileId) {
      const expected = resolveProfileSensors(activeProfileId);
      if (!expected || !areSensorSetsEqual(next, expected)) {
        persistActiveProfile(null);
      }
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

  const visibleRangeTags = useMemo(
    () =>
      tags.filter(
        (t) => t.ts >= effectiveWindow.fromMs && t.ts <= effectiveWindow.toMs
      ),
    [tags, effectiveWindow.fromMs, effectiveWindow.toMs]
  );

  const openAddTagModal = useCallback(
    (explicitTsMs?: number) => {
      const now = Date.now();
      const defaultTs =
        explicitTsMs ??
        (now >= effectiveWindow.fromMs && now <= effectiveWindow.toMs + 60_000
          ? now
          : Math.round((effectiveWindow.fromMs + effectiveWindow.toMs) / 2));
      setTagError(null);
      setTagModal({
        ts: defaultTs,
        label: "",
        note: "",
        color: DEFAULT_TAG_COLOR,
      });
    },
    [effectiveWindow.fromMs, effectiveWindow.toMs]
  );

  const openEditTagModal = useCallback((tag: TimeTag) => {
    setTagError(null);
    setTagModal({
      id: tag.id,
      ts: tag.ts,
      label: tag.label,
      note: tag.note,
      color: tag.color || DEFAULT_TAG_COLOR,
    });
  }, []);

  const handleSaveTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagModal) return;
    const trimmedLabel = tagModal.label.trim();
    if (!trimmedLabel) {
      setTagError("Please enter a tag name (e.g. Rocket League).");
      return;
    }
    setTagSaving(true);
    setTagError(null);
    try {
      const saved = await api.saveTag({
        id: tagModal.id ?? null,
        ts: Math.round(tagModal.ts),
        label: trimmedLabel,
        note: tagModal.note.trim(),
        color: tagModal.color,
      });
      setTags((prev) => {
        const next = prev.filter((t) => t.id !== saved.id);
        next.push(saved);
        next.sort((a, b) => a.ts - b.ts);
        return next;
      });
      setTagModal(null);
    } catch (err) {
      setTagError(String(err));
    } finally {
      setTagSaving(false);
    }
  };

  const handleDeleteTag = async (id: string) => {
    try {
      await api.deleteTag(id);
      setTags((prev) => prev.filter((t) => t.id !== id));
      setTagModal((cur) => (cur?.id === id ? null : cur));
    } catch (err) {
      setTagError(String(err));
    }
  };

  return (
    <div className="graphs-layout">
      {/* Left Sensor Picker Sidebar */}
      <aside className="picker-sidebar">
        <div className="picker-header">
          <div className="picker-title-row">
            <span className="section-label">Sensors</span>
            <span className="muted-count">{selectedIds.length} active</span>
          </div>
          <div className="preset-chips" ref={profileMenuRef}>
            {BUILTIN_PROFILES.map((bp) => {
              const isSelected = activeProfileId === bp.id;
              return (
                <button
                  key={bp.id}
                  type="button"
                  className={`chip-btn ${isSelected ? "is-active" : ""}`}
                  title={`Default profile: ${bp.name}`}
                  onClick={() => handleSelectBuiltinProfile(bp)}
                >
                  {bp.name}
                </button>
              );
            })}

            <button
              type="button"
              role="combobox"
              aria-expanded={profileMenuOpen}
              aria-haspopup="listbox"
              className={`chip-btn profile-combobox-pill ${activeCustomProfile ? "is-active" : ""}`}
              title={
                activeCustomProfile
                  ? `Custom profile: ${activeCustomProfile.name}`
                  : "Select or manage custom sensor graph profiles"
              }
              onClick={() => setProfileMenuOpen((open) => !open)}
            >
              <span className="profile-combobox-label">
                {activeCustomProfile ? activeCustomProfile.name : "Custom profiles"}
              </span>
              <ChevronDown
                size={12}
                className={`profile-combobox-chevron ${profileMenuOpen ? "is-open" : ""}`}
              />
            </button>

            {profileMenuOpen && (
              <div className="profile-dropdown-menu" role="listbox">
                <button
                  type="button"
                  className="profile-manage-option-btn"
                  onClick={() => {
                    setProfileMenuOpen(false);
                    setProfileModalOpen(true);
                  }}
                >
                  <SlidersHorizontal size={12} />
                  <span>Manage sensor graph profiles</span>
                </button>

                <div className="profile-dropdown-divider" />

                {profiles.length === 0 ? (
                  <div className="profile-dropdown-empty">
                    No custom profiles yet — click above to create one.
                  </div>
                ) : (
                  <div className="profile-dropdown-list">
                    {profiles.map((profile) => {
                      const isSelected = activeCustomProfile?.id === profile.id;
                      return (
                        <button
                          key={profile.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`profile-dropdown-option ${isSelected ? "is-selected" : ""}`}
                          onClick={() => handleSelectCustomProfile(profile)}
                        >
                          <span className="profile-option-name truncate">
                            {profile.name}
                          </span>
                          <span className="profile-option-meta">
                            {isSelected && (
                              <Check size={12} className="profile-option-check" />
                            )}
                            <span className="profile-option-count">
                              {profile.sensors.length}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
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
              className={`toolbar-btn ${showTags ? "is-active" : ""}`}
              title="Show or hide time tags on charts"
              onClick={() => {
                const next = !showTags;
                setShowTags(next);
                localStorage.setItem(STORAGE_KEY_SHOW_TAGS, String(next));
              }}
            >
              <Tag size={13} />
              <span>
                Tags{visibleRangeTags.length > 0 ? ` (${visibleRangeTags.length})` : ""}
              </span>
            </button>
            <button
              type="button"
              className="toolbar-btn tag-add-btn"
              title="Tag a timestamp on the graph (or double-click / right-click any point on a chart)"
              onClick={() => openAddTagModal()}
            >
              <Plus size={13} />
              <span>Tag Time</span>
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
                  tags={tags}
                  showTags={showTags}
                  onSelectRange={handleZoomOrPan}
                  onRequestAddTag={openAddTagModal}
                  onRequestEditTag={openEditTagModal}
                />
              ))}
            </div>

            <div className="chart-hint-bar">
              <span>
                Drag to zoom • Double-click or right-click chart to tag a time • Ctrl+Wheel zoom •
                Shift+Wheel pan • Shaded band shows min–max spikes ({seriesData ? `${(seriesData.bucketMs / 1000).toFixed(seriesData.bucketMs < 10_000 ? 1 : 0)}s bucket` : "raw"})
              </span>
              {bounds?.minTs && (
                <span>
                  DB history: {formatLocalDateTime(bounds.minTs)} →{" "}
                  {bounds.maxTs ? formatAgeSeconds((Date.now() - bounds.maxTs) / 1000) : "now"}
                </span>
              )}
            </div>

            {/* Tags in Visible Range Strip */}
            {visibleRangeTags.length > 0 && (
              <div className="tags-strip-card">
                <div className="tags-strip-header">
                  <span className="section-label">
                    Time Tags in Range ({visibleRangeTags.length})
                  </span>
                  <span className="muted-count">
                    Hover tag lines on the chart to inspect notes, or click a tag to edit
                  </span>
                </div>
                <div className="tags-strip-list">
                  {visibleRangeTags.map((tag) => {
                    const color = tag.color || DEFAULT_TAG_COLOR;
                    const span = Math.max(1, effectiveWindow.toMs - effectiveWindow.fromMs);
                    return (
                      <div
                        key={tag.id}
                        className="tag-strip-item"
                        style={{ borderColor: hexToRgba(color, 0.4) }}
                        title={
                          tag.note
                            ? `${tag.label} (${formatLocalDateTime(tag.ts)})\n${tag.note}`
                            : `${tag.label} (${formatLocalDateTime(tag.ts)})`
                        }
                      >
                        <button
                          type="button"
                          className="tag-strip-main"
                          onClick={() =>
                            handleZoomOrPan(tag.ts - 3600_000, tag.ts + 3600_000)
                          }
                        >
                          <span
                            className="tag-pin-dot"
                            style={{ backgroundColor: color }}
                          />
                          <span className="tag-strip-time mono">
                            {formatTagBadgeTime(tag.ts, span)}
                          </span>
                          <span className="tag-strip-label">{tag.label}</span>
                          {tag.note && (
                            <span className="tag-strip-note">— {tag.note}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="tag-strip-icon-btn"
                          title="Edit tag"
                          onClick={() => openEditTagModal(tag)}
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          type="button"
                          className="tag-strip-icon-btn danger"
                          title="Delete tag"
                          onClick={() => void handleDeleteTag(tag.id)}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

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

      {/* Add / Edit Time Tag Modal */}
      {tagModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!tagSaving) setTagModal(null);
          }}
        >
          <div className="modal-card tag-modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{tagModal.id ? "Edit Time Tag" : "Tag Timestamp on Graph"}</h3>
            <p>
              Mark an event (such as a game session, benchmark, or fan change) so you can hover
              over its marker on any chart to see what happened.
            </p>

            {tagError && <div className="alert-banner alert-error">{tagError}</div>}

            <form className="tag-modal-form" onSubmit={handleSaveTag}>
              <div className="tag-field">
                <label className="control-label" htmlFor="tag-time-input">
                  Timestamp
                </label>
                <div className="tag-time-row">
                  <input
                    id="tag-time-input"
                    type="datetime-local"
                    className="date-input tag-datetime-input"
                    value={toDateTimeLocalInput(tagModal.ts)}
                    onChange={(e) => {
                      const nextTs = new Date(e.target.value).getTime();
                      if (Number.isFinite(nextTs)) {
                        setTagModal((cur) => (cur ? { ...cur, ts: nextTs } : cur));
                      }
                    }}
                    required
                  />
                  <button
                    type="button"
                    className="toolbar-btn"
                    onClick={() =>
                      setTagModal((cur) => (cur ? { ...cur, ts: Date.now() } : cur))
                    }
                  >
                    Now
                  </button>
                </div>
              </div>

              <div className="tag-field">
                <label className="control-label" htmlFor="tag-label-input">
                  Tag Name
                </label>
                <input
                  id="tag-label-input"
                  type="text"
                  maxLength={80}
                  autoFocus
                  placeholder="e.g. Rocket League"
                  className="compact-input tag-text-input"
                  value={tagModal.label}
                  onChange={(e) =>
                    setTagModal((cur) => (cur ? { ...cur, label: e.target.value } : cur))
                  }
                  required
                />
              </div>

              <div className="tag-field">
                <label className="control-label" htmlFor="tag-note-input">
                  Note (optional)
                </label>
                <textarea
                  id="tag-note-input"
                  rows={3}
                  maxLength={1000}
                  placeholder="e.g. 1h ranked session, room warm / AC off..."
                  className="tag-textarea"
                  value={tagModal.note}
                  onChange={(e) =>
                    setTagModal((cur) => (cur ? { ...cur, note: e.target.value } : cur))
                  }
                />
              </div>

              <div className="tag-field">
                <span className="control-label">Marker Color</span>
                <div className="tag-color-row">
                  {TAG_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`tag-color-swatch ${tagModal.color === c ? "is-selected" : ""}`}
                      style={{ backgroundColor: c }}
                      aria-label={`Select color ${c}`}
                      onClick={() =>
                        setTagModal((cur) => (cur ? { ...cur, color: c } : cur))
                      }
                    />
                  ))}
                </div>
              </div>

              <div className="modal-actions tag-modal-actions">
                {tagModal.id && (
                  <button
                    type="button"
                    className="danger-outline-btn"
                    disabled={tagSaving}
                    onClick={() => void handleDeleteTag(tagModal.id!)}
                  >
                    <Trash2 size={13} />
                    <span>Delete</span>
                  </button>
                )}
                <div className="tag-modal-spacer" />
                <button
                  type="button"
                  className="secondary-btn"
                  disabled={tagSaving}
                  onClick={() => setTagModal(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="primary-btn" disabled={tagSaving}>
                  <Tag size={13} />
                  <span>{tagSaving ? "Saving…" : tagModal.id ? "Save Changes" : "Add Tag"}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manage Sensor Graph Profiles CRUD Modal */}
      {profileModalOpen && (
        <ProfileManagerModal
          profiles={profiles}
          builtinProfiles={BUILTIN_PROFILES}
          resolveBuiltinSensors={resolveBuiltinSensors}
          dbSensors={dbSensors}
          liveSnapshot={liveSnapshot}
          currentGraphSensors={selectedIds}
          activeProfileId={activeProfileId}
          onClose={() => setProfileModalOpen(false)}
          onProfileSaved={handleProfileSaved}
          onProfileDeleted={handleProfileDeleted}
        />
      )}
    </div>
  );
}
