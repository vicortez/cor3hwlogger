import { useCallback, useEffect, useState } from "react";
import { Activity, Cpu, LineChart, Server } from "lucide-react";
import { api } from "./api";
import { GraphsTab } from "./components/GraphsTab";
import { SensorsTab } from "./components/SensorsTab";
import { ServiceTab } from "./components/ServiceTab";
import type { LiveSnapshot, ServiceHealthReport, TabKey } from "./types";
import { formatAgeSeconds } from "./utils/format";

export function App() {
  const [activeTab, setActiveTab] = useState<TabKey>("graphs");
  const [health, setHealth] = useState<ServiceHealthReport | null>(null);
  const [loadingHealth, setLoadingHealth] = useState<boolean>(true);
  const [liveSnapshot, setLiveSnapshot] = useState<LiveSnapshot | null>(null);

  const refreshHealth = useCallback(async (silent = false) => {
    if (!silent) {
      setLoadingHealth(true);
    }
    try {
      const [h, live] = await Promise.all([
        api.serviceHealth(),
        api.getLive().catch(() => null),
      ]);
      setHealth(h);
      if (live) setLiveSnapshot(live);
    } catch {
      // Keep previous state on transient failure
    } finally {
      if (!silent) {
        setLoadingHealth(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshHealth(false);
    const interval = window.setInterval(() => {
      void refreshHealth(true);
    }, 6_000);
    return () => window.clearInterval(interval);
  }, [refreshHealth]);

  // Compute live sample age for the persistent header pill across all tabs
  const effectiveSampleAgeSec = (() => {
    if (liveSnapshot?.lastDbWriteMs) {
      return Math.max(0, (Date.now() - liveSnapshot.lastDbWriteMs) / 1000);
    }
    return health?.lastSampleAgeSeconds ?? null;
  })();

  const statusTone: "ok" | "warn" | "err" = !health
    ? "warn"
    : health.overallOk
      ? "ok"
      : health.running || health.dataFlowing
        ? "warn"
        : "err";

  const statusLabel = !health
    ? "Checking service…"
    : health.overallOk
      ? "Service OK"
      : !health.installed
        ? "Service Not Installed"
        : !health.running
          ? `Service ${health.state}`
          : "Attention Needed";

  return (
    <div className="app-shell">
      {/* Persistent Top Navigation + Global Service Health Indicator */}
      <header className="top-bar">
        <div className="brand-group">
          <Activity size={18} className="brand-icon" />
          <span className="brand-title">Cor3HwLogger</span>
        </div>

        <nav className="tab-nav" aria-label="Primary Tabs">
          <button
            type="button"
            className={`tab-btn ${activeTab === "graphs" ? "is-active" : ""}`}
            onClick={() => setActiveTab("graphs")}
          >
            <LineChart size={15} />
            <span>Graphs</span>
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === "sensors" ? "is-active" : ""}`}
            onClick={() => setActiveTab("sensors")}
          >
            <Cpu size={15} />
            <span>Sensors</span>
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === "service" ? "is-active" : ""}`}
            onClick={() => setActiveTab("service")}
          >
            <Server size={15} />
            <span>Service</span>
          </button>
        </nav>

        <button
          type="button"
          className={`global-status-pill tone-${statusTone}`}
          title="Click to open Service health checklist"
          onClick={() => setActiveTab("service")}
        >
          <span className="status-dot" />
          <span className="status-text">{statusLabel}</span>
          <span className="status-divider">•</span>
          <span className="status-age mono">
            Last sample: {formatAgeSeconds(effectiveSampleAgeSec)}
          </span>
        </button>
      </header>

      <main className="main-content">
        {activeTab === "graphs" && (
          <GraphsTab liveSnapshot={liveSnapshot} onNavigateTab={setActiveTab} />
        )}
        {activeTab === "sensors" && (
          <SensorsTab
            health={health}
            onLiveUpdate={setLiveSnapshot}
            onNavigateTab={setActiveTab}
          />
        )}
        {activeTab === "service" && (
          <ServiceTab
            health={health}
            loadingHealth={loadingHealth}
            onRefreshHealth={refreshHealth}
          />
        )}
      </main>
    </div>
  );
}
