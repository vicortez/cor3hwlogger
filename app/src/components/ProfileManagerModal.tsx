import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Lock,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import type { DbSensorInfo, LiveSnapshot, SensorGraphProfile } from "../types";
import { categorizeSensor, type HardwareCategory } from "../utils/format";

export interface BuiltinProfileDef {
  id: string;
  presetKey: "temperatures" | "gpu" | "cpu" | "fans" | "disks";
  name: string;
}

interface CatalogSensorItem {
  identifier: string;
  name: string;
  hardware: string;
  hwType: string;
  kind: string;
  unit: string;
}

interface ProfileManagerModalProps {
  profiles: SensorGraphProfile[];
  builtinProfiles: readonly BuiltinProfileDef[];
  resolveBuiltinSensors: (presetKey: BuiltinProfileDef["presetKey"]) => string[];
  dbSensors: DbSensorInfo[];
  liveSnapshot: LiveSnapshot | null;
  currentGraphSensors: string[];
  activeProfileId: string | null;
  onClose: () => void;
  onProfileSaved: (saved: SensorGraphProfile, applyToGraph: boolean) => void;
  onProfileDeleted: (deletedId: string) => void;
}

export function ProfileManagerModal({
  profiles,
  builtinProfiles,
  resolveBuiltinSensors,
  dbSensors,
  liveSnapshot,
  currentGraphSensors,
  activeProfileId,
  onClose,
  onProfileSaved,
  onProfileDeleted,
}: ProfileManagerModalProps) {
  const initialCustomProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? null,
    // Intentionally evaluated once on mount so the form doesn't reset mid-edit
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const [editingId, setEditingId] = useState<string | null>(
    initialCustomProfile ? initialCustomProfile.id : null
  );
  const [draftName, setDraftName] = useState<string>(
    initialCustomProfile ? initialCustomProfile.name : ""
  );
  const [draftSensors, setDraftSensors] = useState<string[]>(
    initialCustomProfile ? [...initialCustomProfile.sensors] : [...currentGraphSensors]
  );
  const [sensorSearch, setSensorSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedBanner, setSavedBanner] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  const catalogSensors = useMemo<CatalogSensorItem[]>(() => {
    const byId = new Map<string, CatalogSensorItem>();
    for (const s of dbSensors) {
      byId.set(s.identifier, {
        identifier: s.identifier,
        name: s.name,
        hardware: s.hardware,
        hwType: s.hwType,
        kind: s.kind,
        unit: s.unit,
      });
    }
    if (liveSnapshot?.sensors) {
      for (const s of liveSnapshot.sensors) {
        if (!byId.has(s.identifier)) {
          byId.set(s.identifier, {
            identifier: s.identifier,
            name: s.name,
            hardware: s.hardware,
            hwType: s.hwType,
            kind: s.kind,
            unit: s.unit,
          });
        }
      }
    }
    for (const savedId of draftSensors) {
      if (!byId.has(savedId)) {
        byId.set(savedId, {
          identifier: savedId,
          name: savedId,
          hardware: "Unrecorded sensor identifier",
          hwType: "Other",
          kind: "Sensor",
          unit: "",
        });
      }
    }
    return Array.from(byId.values());
  }, [dbSensors, liveSnapshot, draftSensors]);

  const groupedSensors = useMemo(() => {
    const q = sensorSearch.trim().toLowerCase();
    const groups: Record<HardwareCategory, CatalogSensorItem[]> = {
      GPU: [],
      CPU: [],
      Disks: [],
      Fans: [],
      Other: [],
    };
    for (const s of catalogSensors) {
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
  }, [catalogSensors, sensorSearch]);

  const filteredFlatSensors = useMemo(() => {
    return (["GPU", "CPU", "Disks", "Fans", "Other"] as HardwareCategory[]).flatMap(
      (cat) => groupedSensors[cat]
    );
  }, [groupedSensors]);

  const draftSelectedSet = useMemo(() => new Set(draftSensors), [draftSensors]);

  const startCreateNew = (seedSensors?: string[], seedName = "") => {
    setEditingId(null);
    setDraftName(seedName);
    setDraftSensors(seedSensors ? [...seedSensors] : [...currentGraphSensors]);
    setError(null);
    setSavedBanner(null);
    setConfirmDeleteId(null);
  };

  const selectForEdit = (profile: SensorGraphProfile) => {
    setEditingId(profile.id);
    setDraftName(profile.name);
    setDraftSensors([...profile.sensors]);
    setError(null);
    setSavedBanner(null);
    setConfirmDeleteId(null);
  };

  const toggleDraftSensor = (identifier: string) => {
    setSavedBanner(null);
    setDraftSensors((prev) =>
      prev.includes(identifier)
        ? prev.filter((x) => x !== identifier)
        : [...prev, identifier]
    );
  };

  const handleSave = async (applyToGraph: boolean) => {
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      setError("Please enter a profile name.");
      return;
    }
    if (draftSensors.length === 0) {
      setError("Select at least one sensor for this profile.");
      return;
    }

    setSaving(true);
    setError(null);
    setSavedBanner(null);
    try {
      const saved = await api.saveProfile({
        id: editingId,
        name: trimmedName,
        sensors: draftSensors,
      });
      setEditingId(saved.id);
      setDraftName(saved.name);
      setDraftSensors([...saved.sensors]);
      setConfirmDeleteId(null);
      setSavedBanner(editingId ? "Changes saved" : "Profile created");
      onProfileSaved(saved, applyToGraph);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setSaving(true);
    setError(null);
    setSavedBanner(null);
    try {
      await api.deleteProfile(id);
      onProfileDeleted(id);
      setConfirmDeleteId(null);
      if (editingId === id) {
        const remaining = profiles.filter((p) => p.id !== id);
        if (remaining.length > 0) {
          selectForEdit(remaining[0]);
        } else {
          startCreateNew();
        }
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="modal-card profile-modal-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="profile-modal-header">
          <div className="profile-modal-title-group">
            <div className="profile-modal-title-row">
              <SlidersHorizontal size={16} className="accent-icon" />
              <h3>Manage Sensor Graph Profiles</h3>
            </div>
            <p>
              Create, update, or delete custom sensor selections for one-click switching on the
              Graphs tab.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            title="Close"
            disabled={saving}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="profile-modal-body">
          {/* Left column: Custom + Built-in Profiles List */}
          <div className="profile-modal-sidebar">
            <div className="profile-sidebar-top">
              <span className="section-label">Custom Profiles ({profiles.length})</span>
              <button
                type="button"
                className="fix-btn profile-new-btn"
                disabled={saving}
                onClick={() => startCreateNew()}
              >
                <Plus size={12} />
                <span>New</span>
              </button>
            </div>

            <div className="profile-sidebar-scroll">
              {profiles.length === 0 ? (
                <div className="profile-sidebar-empty">
                  No custom profiles yet. Enter a name on the right and click{" "}
                  <strong>Create Profile</strong>.
                </div>
              ) : (
                <div className="profile-sidebar-list">
                  {profiles.map((p) => {
                    const isEditing = editingId === p.id;
                    const isActive = activeProfileId === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`profile-list-item ${isEditing ? "is-editing" : ""}`}
                        onClick={() => selectForEdit(p)}
                      >
                        <div className="profile-list-item-main">
                          <span className="profile-list-name truncate">{p.name}</span>
                          {isActive && <span className="badge-logging">Active</span>}
                        </div>
                        <div className="profile-list-item-sub">
                          <span>
                            {p.sensors.length} sensor{p.sensors.length === 1 ? "" : "s"}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="profile-builtin-section">
                <div className="profile-builtin-header">
                  <span className="section-label">Default Profiles</span>
                  <span className="muted-count">Read-only</span>
                </div>
                {builtinProfiles.map((bp) => {
                  const resolved = resolveBuiltinSensors(bp.presetKey);
                  return (
                    <div key={bp.id} className="profile-builtin-item">
                      <div className="profile-builtin-info">
                        <Lock size={11} className="profile-lock-icon" />
                        <span className="truncate">{bp.name}</span>
                      </div>
                      <button
                        type="button"
                        className="profile-copy-btn"
                        title={`Duplicate "${bp.name}" as a new custom profile`}
                        onClick={() => startCreateNew(resolved, `${bp.name} Custom`)}
                      >
                        <Copy size={11} />
                        <span>Copy</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Right column: Profile Editor Form */}
          <form
            className="profile-modal-editor"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave(false);
            }}
          >
            <div className="profile-editor-header">
              <span className="section-label">
                {editingId ? "Edit Custom Profile" : "New Custom Profile"}
              </span>
              {savedBanner && (
                <span className="profile-saved-pill">
                  <Check size={11} />
                  <span>{savedBanner}</span>
                </span>
              )}
            </div>

            {error && <div className="alert-banner alert-error">{error}</div>}

            <div className="tag-field">
              <label className="control-label" htmlFor="profile-name-input">
                Profile Name
              </label>
              <input
                id="profile-name-input"
                type="text"
                maxLength={60}
                autoFocus
                placeholder="e.g. Gaming Thermal + Power"
                className="compact-input tag-text-input"
                value={draftName}
                onChange={(e) => {
                  setSavedBanner(null);
                  setDraftName(e.target.value);
                }}
              />
            </div>

            <div className="profile-sensors-toolbar">
              <div className="profile-sensors-title-row">
                <span className="control-label">
                  Sensors ({draftSensors.length} selected)
                </span>
                <div className="profile-quick-actions">
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={currentGraphSensors.length === 0}
                    onClick={() => {
                      setSavedBanner(null);
                      setDraftSensors([...currentGraphSensors]);
                    }}
                    title="Replace selection with sensors currently checked on the Graphs tab"
                  >
                    Use current graph ({currentGraphSensors.length})
                  </button>
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={filteredFlatSensors.length === 0}
                    onClick={() => {
                      setSavedBanner(null);
                      setDraftSensors((prev) => {
                        const next = new Set(prev);
                        for (const s of filteredFlatSensors) next.add(s.identifier);
                        return Array.from(next);
                      });
                    }}
                  >
                    Add shown
                  </button>
                  <button
                    type="button"
                    className="chip-btn"
                    disabled={draftSensors.length === 0}
                    onClick={() => {
                      setSavedBanner(null);
                      setDraftSensors([]);
                    }}
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="search-input-wrap">
                <Search size={13} className="search-icon" />
                <input
                  type="text"
                  value={sensorSearch}
                  onChange={(e) => setSensorSearch(e.target.value)}
                  placeholder="Filter available sensors by name, hardware, or kind..."
                  className="compact-input"
                />
              </div>
            </div>

            <div className="profile-sensors-list">
              {catalogSensors.length === 0 ? (
                <div className="empty-sidebar-msg">
                  No sensors available yet. Start the collector service or inspect live sensors
                  first.
                </div>
              ) : filteredFlatSensors.length === 0 ? (
                <div className="empty-sidebar-msg">
                  No sensors match &ldquo;{sensorSearch}&rdquo;.
                </div>
              ) : (
                (["GPU", "CPU", "Disks", "Fans", "Other"] as HardwareCategory[]).map((cat) => {
                  const list = groupedSensors[cat];
                  if (list.length === 0) return null;
                  return (
                    <div key={cat} className="picker-group">
                      <div className="picker-group-header">
                        <span>{cat}</span>
                        <span className="muted-count">{list.length}</span>
                      </div>
                      {list.map((sensor) => {
                        const checked = draftSelectedSet.has(sensor.identifier);
                        return (
                          <label
                            key={sensor.identifier}
                            className={`picker-item ${checked ? "is-selected" : ""}`}
                            title={`${sensor.hardware} • ${sensor.identifier}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleDraftSensor(sensor.identifier)}
                            />
                            <span
                              className={`profile-checkbox-indicator ${checked ? "is-checked" : ""}`}
                            >
                              {checked && <Check size={10} />}
                            </span>
                            <div className="picker-item-body">
                              <div className="picker-item-top">
                                <span className="picker-sensor-name">{sensor.name}</span>
                                <span className="picker-sensor-kind">
                                  {sensor.unit || sensor.kind}
                                </span>
                              </div>
                              <div className="picker-item-sub">
                                <span className="truncate">{sensor.hardware}</span>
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

            <div className="modal-actions profile-editor-footer">
              {editingId && (
                <>
                  {confirmDeleteId === editingId ? (
                    <div className="profile-delete-confirm">
                      <button
                        type="button"
                        className="danger-solid-btn"
                        disabled={saving}
                        onClick={() => void handleDelete(editingId)}
                      >
                        <Trash2 size={13} />
                        <span>Confirm Delete</span>
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        disabled={saving}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Keep
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="danger-outline-btn"
                      disabled={saving}
                      onClick={() => setConfirmDeleteId(editingId)}
                    >
                      <Trash2 size={13} />
                      <span>Delete</span>
                    </button>
                  )}
                </>
              )}

              <div className="tag-modal-spacer" />

              <button
                type="button"
                className="secondary-btn"
                disabled={saving}
                onClick={onClose}
              >
                Close
              </button>
              <button
                type="button"
                className="primary-btn is-subtle"
                disabled={saving}
                onClick={() => void handleSave(true)}
              >
                <span>Save &amp; Apply</span>
              </button>
              <button type="submit" className="primary-btn" disabled={saving}>
                <span>
                  {saving
                    ? "Saving…"
                    : editingId
                      ? "Save Changes"
                      : "Create Profile"}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
