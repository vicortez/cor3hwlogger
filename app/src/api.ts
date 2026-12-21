import { invoke } from "@tauri-apps/api/core";
import type {
  AppConfig,
  DataBounds,
  DbSensorInfo,
  LiveSnapshot,
  RangeSensorStat,
  SaveProfileInput,
  SaveTagInput,
  SensorGraphProfile,
  SeriesResponse,
  ServiceActionResult,
  ServiceHealthReport,
  ServiceVerb,
  TimeTag,
} from "./types";

async function callBackend<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  if (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    !("__TAURI_INTERNALS__" in window)
  ) {
    const res = await fetch(`/__dev_api/${cmd}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args ?? {}),
    });
    if (!res.ok) {
      throw new Error(await res.text());
    }
    return (await res.json()) as T;
  }
  return invoke<T>(cmd, args);
}

export const api = {
  listSensors(): Promise<DbSensorInfo[]> {
    return callBackend<DbSensorInfo[]>("list_sensors");
  },

  getDataBounds(): Promise<DataBounds> {
    return callBackend<DataBounds>("get_data_bounds");
  },

  getSeries(
    identifiers: string[],
    fromMs: number,
    toMs: number,
    maxBuckets = 1200
  ): Promise<SeriesResponse> {
    return callBackend<SeriesResponse>("get_series", {
      identifiers,
      fromMs: Math.round(fromMs),
      toMs: Math.round(toMs),
      maxBuckets,
    });
  },

  getRangeStats(
    identifiers: string[],
    fromMs: number,
    toMs: number
  ): Promise<RangeSensorStat[]> {
    return callBackend<RangeSensorStat[]>("get_range_stats", {
      identifiers,
      fromMs: Math.round(fromMs),
      toMs: Math.round(toMs),
    });
  },

  getLive(): Promise<LiveSnapshot | null> {
    return callBackend<LiveSnapshot | null>("get_live");
  },

  getConfig(): Promise<AppConfig> {
    return callBackend<AppConfig>("get_config");
  },

  saveConfig(config: AppConfig): Promise<AppConfig> {
    return callBackend<AppConfig>("save_config", { config });
  },

  touchHeartbeat(): Promise<number> {
    return callBackend<number>("touch_heartbeat");
  },

  listTags(): Promise<TimeTag[]> {
    return callBackend<TimeTag[]>("list_tags");
  },

  saveTag(input: SaveTagInput): Promise<TimeTag> {
    return callBackend<TimeTag>("save_tag", { input });
  },

  deleteTag(id: string): Promise<boolean> {
    return callBackend<boolean>("delete_tag", { id });
  },

  listProfiles(): Promise<SensorGraphProfile[]> {
    return callBackend<SensorGraphProfile[]>("list_profiles");
  },

  saveProfile(input: SaveProfileInput): Promise<SensorGraphProfile> {
    return callBackend<SensorGraphProfile>("save_profile", { input });
  },

  deleteProfile(id: string): Promise<boolean> {
    return callBackend<boolean>("delete_profile", { id });
  },

  serviceHealth(): Promise<ServiceHealthReport> {
    return callBackend<ServiceHealthReport>("service_health");
  },

  serviceAction(verb: ServiceVerb | string): Promise<ServiceActionResult> {
    return callBackend<ServiceActionResult>("service_action", { verb });
  },
};
