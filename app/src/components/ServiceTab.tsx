import { useState } from "react";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  HardDrive,
  Play,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Square,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import { api } from "../api";
import type { ServiceActionResult, ServiceHealthReport } from "../types";
import {
  formatAgeSeconds,
  formatBytes,
  formatLocalDateTime,
} from "../utils/format";

interface ServiceTabProps {
  health: ServiceHealthReport | null;
  loadingHealth: boolean;
  onRefreshHealth: () => Promise<void>;
}

export function ServiceTab({
  health,
  loadingHealth,
  onRefreshHealth,
}: ServiceTabProps) {
  const [busyVerb, setBusyVerb] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<ServiceActionResult | null>(null);
  const [showUninstallModal, setShowUninstallModal] = useState(false);
  const [confirmDeleteData, setConfirmDeleteData] = useState(false);

  const runAction = async (verb: string) => {
    setBusyVerb(verb);
    setLastResult(null);
    try {
      const res = await api.serviceAction(verb);
      setLastResult(res);
      await onRefreshHealth();
    } catch (err) {
      setLastResult({
        outcome: "error",
        verb,
        exitCode: null,
        message: String(err),
      });
    } finally {
      setBusyVerb(null);
    }
  };

  const handleConfirmUninstall = async () => {
    const verb = confirmDeleteData ? "uninstall-delete-data" : "uninstall-keep-data";
    setShowUninstallModal(false);
    setConfirmDeleteData(false);
    await runAction(verb);
  };

  const installed = health?.installed ?? false;
  const running = health?.running ?? false;

  return (
    <div className="service-page">
      {/* Top Action & Version Summary Card */}
      <div className="service-hero-card">
        <div className="service-hero-left">
          <div className="service-title-row">
            <ShieldCheck
              size={22}
              className={health?.overallOk ? "status-icon-ok" : "status-icon-warn"}
            />
            <div>
              <h2 className="service-heading">Cor3HwLogger Windows Service</h2>
              <p className="service-subheading">
                Runs as <code>LocalSystem</code> at Windows boot • Stores SQLite WAL telemetry in{" "}
                <code>C:\ProgramData\Cor3HwLogger\cor3hwlogger.db</code>
              </p>
            </div>
          </div>

          <div className="version-badges-row">
            <span className="meta-pill">
              State: <strong>{health?.state ?? "Checking…"}</strong>
            </span>
            <span className="meta-pill">
              Installed version: <strong>{health?.installedVersion ?? "Not installed"}</strong>
            </span>
            <span className="meta-pill">
              Bundled version: <strong>{health?.bundledVersion ?? "—"}</strong>
            </span>
            {health?.databaseExists && (
              <span className="meta-pill">
                <HardDrive size={12} />
                <span>
                  DB: <strong>{formatBytes(health.databaseSizeBytes)}</strong> (since{" "}
                  {formatLocalDateTime(health.firstSampleMs)})
                </span>
              </span>
            )}
            {health?.usedStatusCliFallback && (
              <span className="meta-pill">Queried via status helper fallback</span>
            )}
          </div>
        </div>

        <div className="service-hero-actions">
          {health?.updateAvailable && (
            <button
              type="button"
              className="primary-btn"
              disabled={busyVerb !== null}
              onClick={() => runAction("update")}
            >
              <ArrowUpCircle size={15} />
              <span>
                {busyVerb === "update"
                  ? "Updating…"
                  : `Update to v${health.bundledVersion}`}
              </span>
            </button>
          )}

          <button
            type="button"
            className={installed ? "secondary-btn" : "primary-btn"}
            disabled={busyVerb !== null}
            onClick={() => runAction(installed ? "repair" : "install")}
          >
            <Wrench size={14} />
            <span>
              {busyVerb === "install" || busyVerb === "repair"
                ? "Running Setup…"
                : installed
                  ? "Repair Service"
                  : "Install Service"}
            </span>
          </button>

          <button
            type="button"
            className="secondary-btn"
            disabled={busyVerb !== null || !installed || running}
            onClick={() => runAction("start")}
          >
            <Play size={14} />
            <span>{busyVerb === "start" ? "Starting…" : "Start"}</span>
          </button>

          <button
            type="button"
            className="secondary-btn"
            disabled={busyVerb !== null || !installed || !running}
            onClick={() => runAction("stop")}
          >
            <Square size={14} />
            <span>{busyVerb === "stop" ? "Stopping…" : "Stop"}</span>
          </button>

          <button
            type="button"
            className="secondary-btn"
            disabled={busyVerb !== null || !installed}
            onClick={() => runAction("restart")}
          >
            <RotateCw size={14} />
            <span>{busyVerb === "restart" ? "Restarting…" : "Restart"}</span>
          </button>

          <button
            type="button"
            className="danger-outline-btn"
            disabled={busyVerb !== null || !installed}
            onClick={() => {
              setConfirmDeleteData(false);
              setShowUninstallModal(true);
            }}
          >
            <Trash2 size={14} />
            <span>Uninstall</span>
          </button>

          <button
            type="button"
            className="icon-btn"
            title="Refresh health checklist"
            disabled={loadingHealth || busyVerb !== null}
            onClick={() => void onRefreshHealth()}
          >
            <RefreshCw size={14} className={loadingHealth ? "spin" : ""} />
          </button>
        </div>
      </div>

      {/* Action Outcome Banner (note: cancelled UAC is shown neutrally, not as an error) */}
      {lastResult && (
        <div
          className={`alert-banner ${
            lastResult.outcome === "ok"
              ? "alert-ok"
              : lastResult.outcome === "cancelled"
                ? "alert-neutral"
                : "alert-error"
          }`}
        >
          <div className="alert-row">
            {lastResult.outcome === "ok" ? (
              <CheckCircle2 size={16} />
            ) : (
              <AlertCircle size={16} />
            )}
            <span>
              {lastResult.outcome === "cancelled"
                ? "Cancelled: Administrator elevation prompt was declined."
                : lastResult.message}
            </span>
          </div>
        </div>
      )}

      {/* 8-Item Health Checklist */}
      <div className="checklist-card">
        <div className="checklist-header">
          <span className="section-label">Service & Storage Health Checklist</span>
          <span className="muted-count">
            {health
              ? `${health.checks.filter((c) => c.ok).length} / ${health.checks.length} checks green • Last sample: ${formatAgeSeconds(health.lastSampleAgeSeconds)}`
              : "Inspecting Windows Service Control Manager…"}
          </span>
        </div>

        <div className="checklist-list">
          {(health?.checks ?? []).map((item) => (
            <div
              key={item.id}
              className={`checklist-row ${item.ok ? "is-ok" : "is-problem"}`}
            >
              <div className="checklist-status-icon">
                {item.ok ? (
                  <CheckCircle2 size={18} className="status-icon-ok" />
                ) : (
                  <XCircle size={18} className="status-icon-err" />
                )}
              </div>
              <div className="checklist-body">
                <div className="checklist-title">{item.title}</div>
                <div className="checklist-detail">{item.detail}</div>
              </div>
              {!item.ok && item.fixAction && (
                <button
                  type="button"
                  className="fix-btn"
                  disabled={busyVerb !== null}
                  onClick={() => runAction(item.fixAction!)}
                >
                  {busyVerb === item.fixAction
                    ? "Working…"
                    : item.fixLabel ?? "Fix"}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Uninstall Confirmation Modal */}
      {showUninstallModal && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Uninstall Cor3HwLogger Service</h3>
            <p>
              This will stop and unregister the background <code>Cor3HwLogger</code> Windows service and
              remove <code>C:\Program Files\Cor3HwLogger</code>.
            </p>
            <p className="modal-safe-note">
              By default, all your historical SQLite graphs and settings in{" "}
              <code>C:\ProgramData\Cor3HwLogger</code> are <strong>kept intact</strong>.
            </p>

            <label className="danger-checkbox-row">
              <input
                type="checkbox"
                checked={confirmDeleteData}
                onChange={(e) => setConfirmDeleteData(e.target.checked)}
              />
              <span>
                Also permanently delete all historical telemetry data in{" "}
                <code>C:\ProgramData\Cor3HwLogger</code> (cannot be undone)
              </span>
            </label>

            <div className="modal-actions">
              <button
                type="button"
                className="secondary-btn"
                onClick={() => {
                  setShowUninstallModal(false);
                  setConfirmDeleteData(false);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={confirmDeleteData ? "danger-solid-btn" : "primary-btn"}
                onClick={handleConfirmUninstall}
              >
                {confirmDeleteData
                  ? "Uninstall & Delete All Data"
                  : "Uninstall (Keep Historical Data)"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
