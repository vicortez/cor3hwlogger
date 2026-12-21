export type TabKey = "graphs" | "sensors" | "service";

export interface DbSensorInfo {
  id: number;
  identifier: string;
  hardware: string;
  hwType: string;
  name: string;
  kind: string;
  unit: string;
  firstTs: number | null;
  lastTs: number | null;
}

export interface BucketPoint {
  ts: number;
  min: number;
  avg: number;
  max: number;
  count: number;
}

export interface SensorSeries {
  sensorId: number;
  identifier: string;
  name: string;
  hardware: string;
  hwType: string;
  kind: string;
  unit: string;
  points: BucketPoint[];
}

export interface ConfigChangeEvent {
  id: number;
  ts: number;
  intervalS: number;
  sensors: string[];
}

export interface SeriesResponse {
  fromMs: number;
  toMs: number;
  bucketMs: number;
  series: SensorSeries[];
  configChanges: ConfigChangeEvent[];
}

export interface RangeSensorStat {
  sensorId: number;
  identifier: string;
  min: number | null;
  avg: number | null;
  max: number | null;
  latest: number | null;
  count: number;
}

export interface DataBounds {
  databaseExists: boolean;
  databaseSizeBytes: number;
  minTs: number | null;
  maxTs: number | null;
  sensorCount: number;
}

export interface AppConfig {
  schemaVersion: number;
  sampleIntervalSeconds: number;
  enabledSensors?: string[] | null;
}

export interface DriverStatusInfo {
  kind: string;
  driverPresent: boolean;
  driverRunning: boolean;
  detail: string;
}

export interface EffectiveConfigInfo {
  schemaVersion: number;
  sampleIntervalSeconds: number;
  enabledSensors: string[];
  appliedAtMs: number;
  usingDefaultSensors: boolean;
  configFileModifiedMs?: number | null;
  lastConfigError?: string | null;
}

export interface LiveSensorEntry {
  identifier: string;
  hardware: string;
  hwType: string;
  parentHardware?: string | null;
  name: string;
  kind: string;
  unit: string;
  value: number | null;
  min?: number | null;
  max?: number | null;
  enabled: boolean;
  recommendedDefault: boolean;
}

export interface LiveSnapshot {
  schemaVersion: number;
  serviceVersion: string;
  timestampMs: number;
  liveModeActive: boolean;
  lastDbWriteMs: number | null;
  driverStatus: DriverStatusInfo;
  effectiveConfig: EffectiveConfigInfo;
  sensors: LiveSensorEntry[];
}

export interface HealthCheckItem {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
  fixAction: string | null;
  fixLabel: string | null;
}

export interface ServiceHealthReport {
  overallOk: boolean;
  installed: boolean;
  running: boolean;
  state: string;
  startType: string;
  account: string;
  binaryPath: string | null;
  expectedBinaryPath: string;
  recoveryConfigured: boolean;
  userStartStopGranted: boolean;
  installedVersion: string | null;
  bundledVersion: string | null;
  updateAvailable: boolean;
  driverPresent: boolean;
  driverRunning: boolean;
  driverDetail: string;
  aclsOk: boolean;
  aclDetail: string;
  dataFlowing: boolean;
  sampleIntervalSeconds: number;
  lastSampleMs: number | null;
  lastSampleAgeSeconds: number | null;
  firstSampleMs: number | null;
  databaseExists: boolean;
  databaseWritable: boolean;
  databaseSizeBytes: number;
  scmDirectQueryOk: boolean;
  usedStatusCliFallback: boolean;
  checks: HealthCheckItem[];
}

export type ServiceVerb =
  | "install"
  | "repair"
  | "update"
  | "install-driver"
  | "uninstall-keep-data"
  | "uninstall-delete-data"
  | "start"
  | "stop"
  | "restart";

export interface ServiceActionResult {
  outcome: "ok" | "cancelled" | "error";
  verb: string;
  exitCode: number | null;
  message: string;
}

export interface TimeTag {
  id: string;
  ts: number;
  label: string;
  note: string;
  color?: string | null;
  createdAtMs: number;
}

export interface SaveTagInput {
  id?: string | null;
  ts: number;
  label: string;
  note?: string;
  color?: string | null;
}

export interface SensorGraphProfile {
  id: string;
  name: string;
  sensors: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SaveProfileInput {
  id?: string | null;
  name: string;
  sensors: string[];
}
