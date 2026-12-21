export type HardwareCategory = "GPU" | "CPU" | "Disks" | "Fans" | "Other";

export function categorizeSensor(hwType: string, kind: string): HardwareCategory {
  if (hwType === "GpuNvidia" || hwType === "GpuAmd" || hwType === "GpuIntel") {
    return "GPU";
  }
  if (hwType === "Cpu") {
    return "CPU";
  }
  if (hwType === "Storage") {
    return "Disks";
  }
  if (kind === "Fan" || hwType === "Cooler") {
    return "Fans";
  }
  return "Other";
}

export const SERIES_PALETTE = [
  "#22d3ee", // cyan
  "#f97316", // orange
  "#34d399", // emerald
  "#a78bfa", // violet
  "#fb7185", // rose
  "#facc15", // amber
  "#60a5fa", // blue
  "#4ade80", // green
  "#f472b6", // pink
  "#38bdf8", // sky
  "#fb923c", // light orange
  "#c084fc", // purple
];

export function colorForIndex(idx: number): string {
  return SERIES_PALETTE[idx % SERIES_PALETTE.length];
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const num = parseInt(clean, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function formatSensorValue(value: number | null | undefined, unit: string, kind?: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }

  // Format raw B/s throughput legibly
  if (unit === "B/s" || kind === "Throughput") {
    const abs = Math.abs(value);
    if (abs >= 1024 * 1024 * 1024) {
      return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
    }
    if (abs >= 1024 * 1024) {
      return `${(value / (1024 * 1024)).toFixed(2)} MB/s`;
    }
    if (abs >= 1024) {
      return `${(value / 1024).toFixed(1)} KB/s`;
    }
    return `${Math.round(value)} B/s`;
  }

  if (kind === "Fan" || unit === "RPM") {
    return `${Math.round(value)} RPM`;
  }

  if (kind === "Clock" || unit === "MHz") {
    return `${Math.round(value)} MHz`;
  }

  if (kind === "Voltage" || unit === "V") {
    return `${value.toFixed(3)} V`;
  }

  const formatted = Math.abs(value) >= 100 ? value.toFixed(1) : value.toFixed(2).replace(/\.?0+$/, "");
  return unit ? `${formatted} ${unit}` : formatted;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatAgeSeconds(ageSeconds: number | null | undefined): string {
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(ageSeconds)) {
    return "no samples";
  }
  if (ageSeconds < 1) return "<1s ago";
  if (ageSeconds < 60) return `${Math.round(ageSeconds)}s ago`;
  if (ageSeconds < 3600) return `${Math.floor(ageSeconds / 60)}m ${Math.round(ageSeconds % 60)}s ago`;
  if (ageSeconds < 86400) return `${(ageSeconds / 3600).toFixed(1)}h ago`;
  return `${(ageSeconds / 86400).toFixed(1)}d ago`;
}

export function formatLocalDateTime(epochMs: number | null | undefined): string {
  if (!epochMs) return "—";
  return new Date(epochMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function toDateTimeLocalInput(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const TAG_COLORS = [
  "#38bdf8", // sky
  "#34d399", // emerald
  "#f97316", // orange
  "#a78bfa", // violet
  "#fb7185", // rose
  "#facc15", // amber
];

export const DEFAULT_TAG_COLOR = TAG_COLORS[0];

export function formatTagBadgeTime(epochMs: number, spanMs: number): string {
  const d = new Date(epochMs);
  const hm = d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (spanMs <= 36 * 3600_000) {
    return hm;
  }
  const md = d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  return `${md}, ${hm}`;
}

export interface StorageEstimate {
  rowsPerDay: number;
  mbPerDay: number;
  gbPerYear: number;
}

/**
 * Estimates SQLite growth per Section 4.5:
 * enabled_sensors * (86400 / interval_seconds) rows/day at ~16 bytes/row.
 */
export function estimateStorageGrowth(enabledCount: number, intervalSeconds: number): StorageEstimate {
  const safeInterval = Math.max(1, intervalSeconds);
  const rowsPerDay = enabledCount * (86400 / safeInterval);
  const bytesPerDay = rowsPerDay * 16;
  const mbPerDay = bytesPerDay / (1024 * 1024);
  const gbPerYear = (bytesPerDay * 365.25) / (1024 * 1024 * 1024);
  return { rowsPerDay, mbPerDay, gbPerYear };
}
