import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import type { Plugin } from "vite";

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Vite dev-only middleware allowing `npm run dev` to run in standard Chromium/DevTools
 * against COR3HWLOGGER_DATA_DIR (or C:\ProgramData\Cor3HwLogger) using Node v24's built-in `node:sqlite`.
 */
export function cor3hwloggerBrowserDevBridge(): Plugin {
  return {
    name: "cor3hwlogger-browser-dev-bridge",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/__dev_api/")) {
          return next();
        }

        const cmd = req.url.slice("/__dev_api/".length).split("?")[0];
        const dataDir = process.env.COR3HWLOGGER_DATA_DIR || "C:\\ProgramData\\Cor3HwLogger";
        const dbPath = path.join(dataDir, "cor3hwlogger.db");
        const livePath = path.join(dataDir, "live.json");
        const cfgPath = path.join(dataDir, "config.json");
        const hbPath = path.join(dataDir, "live.heartbeat");

        const sendJson = (payload: unknown) => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(payload));
        };

        try {
          const args = await readBody(req);
          // Dynamic import of Node v24 built-in node:sqlite
          const sqliteMod = (await import("node:sqlite")) as {
            DatabaseSync: new (p: string, opts?: { readOnly?: boolean }) => {
              prepare: (sql: string) => {
                get: (...p: unknown[]) => Record<string, unknown> | undefined;
                all: (...p: unknown[]) => Record<string, unknown>[];
              };
              close: () => void;
            };
          };

          if (cmd === "get_live") {
            if (!fs.existsSync(livePath)) return sendJson(null);
            const snap = JSON.parse(fs.readFileSync(livePath, "utf8"));
            // Keep timestamp fresh in dev preview if COR3HWLOGGER_DEV_FRESH_LIVE=1
            if (process.env.COR3HWLOGGER_DEV_FRESH_LIVE === "1") {
              snap.timestampMs = Date.now() - 600;
              snap.lastDbWriteMs = Date.now() - 1800;
              snap.liveModeActive = true;
            }
            return sendJson(snap);
          }

          if (cmd === "get_config") {
            if (!fs.existsSync(cfgPath)) {
              return sendJson({ schemaVersion: 1, sampleIntervalSeconds: 5 });
            }
            return sendJson(JSON.parse(fs.readFileSync(cfgPath, "utf8")));
          }

          if (cmd === "save_config") {
            const cfg = args.config as Record<string, unknown>;
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
            return sendJson(cfg);
          }

          if (cmd === "touch_heartbeat") {
            const now = Date.now();
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(hbPath, String(now), "utf8");
            return sendJson(now);
          }

          if (cmd === "list_sensors") {
            if (!fs.existsSync(dbPath)) return sendJson([]);
            const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
            try {
              const rows = db
                .prepare(
                  `SELECT
                     s.id,
                     s.identifier,
                     s.hardware,
                     s.hw_type AS hwType,
                     s.name,
                     s.kind,
                     s.unit,
                     (SELECT ts FROM sample WHERE sensor_id = s.id ORDER BY ts ASC LIMIT 1) AS firstTs,
                     (SELECT ts FROM sample WHERE sensor_id = s.id ORDER BY ts DESC LIMIT 1) AS lastTs
                   FROM sensor s
                   ORDER BY s.hardware ASC, s.kind ASC, s.name ASC`
                )
                .all();
              return sendJson(rows);
            } finally {
              db.close();
            }
          }

          if (cmd === "get_data_bounds") {
            if (!fs.existsSync(dbPath)) {
              return sendJson({
                databaseExists: false,
                databaseSizeBytes: 0,
                minTs: null,
                maxTs: null,
                sensorCount: 0,
              });
            }
            const size = fs.statSync(dbPath).size;
            const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
            try {
              const row = db
                .prepare(
                  `SELECT
                     (SELECT MIN(ts) FROM sample) AS minTs,
                     (SELECT MAX(ts) FROM sample) AS maxTs,
                     (SELECT COUNT(*) FROM sensor) AS sensorCount`
                )
                .get() as { minTs: number | null; maxTs: number | null; sensorCount: number };
              return sendJson({
                databaseExists: true,
                databaseSizeBytes: size,
                minTs: row?.minTs ?? null,
                maxTs: row?.maxTs ?? null,
                sensorCount: Number(row?.sensorCount ?? 0),
              });
            } finally {
              db.close();
            }
          }

          if (cmd === "get_series") {
            const identifiers = (args.identifiers as string[]) || [];
            const fromMs = Number(args.fromMs);
            const toMs = Math.max(fromMs + 1, Number(args.toMs));
            const maxBuckets = Math.min(3000, Math.max(100, Number(args.maxBuckets || 1200)));
            const spanMs = Math.max(1, toMs - fromMs);
            const bucketMs = Math.max(1000, Math.ceil(spanMs / maxBuckets));

            if (!fs.existsSync(dbPath) || identifiers.length === 0) {
              return sendJson({ fromMs, toMs, bucketMs, series: [], configChanges: [] });
            }

            const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
            try {
              const metaStmt = db.prepare(
                `SELECT id, identifier, name, hardware, hw_type AS hwType, kind, unit
                 FROM sensor WHERE identifier = ?`
              );
              const sampleStmt = db.prepare(
                `SELECT ts, value
                 FROM sample
                 WHERE sensor_id = ? AND ts >= ? AND ts <= ?
                 ORDER BY ts ASC`
              );

              const series = [];
              for (const ident of identifiers) {
                const meta = metaStmt.get(ident) as
                  | {
                      id: number;
                      identifier: string;
                      name: string;
                      hardware: string;
                      hwType: string;
                      kind: string;
                      unit: string;
                    }
                  | undefined;
                if (!meta) continue;

                const rawRows = sampleStmt.all(meta.id, fromMs, toMs) as {
                  ts: number;
                  value: number;
                }[];

                const points = [];
                let curB = -1;
                let bMin = Infinity;
                let bMax = -Infinity;
                let bSum = 0;
                let bCount = 0;

                for (const r of rawRows) {
                  const b = Math.floor((r.ts - fromMs) / bucketMs);
                  if (b !== curB) {
                    if (bCount > 0) {
                      points.push({
                        ts: fromMs + curB * bucketMs,
                        min: bMin,
                        avg: bSum / bCount,
                        max: bMax,
                        count: bCount,
                      });
                    }
                    curB = b;
                    bMin = r.value;
                    bMax = r.value;
                    bSum = r.value;
                    bCount = 1;
                  } else {
                    if (r.value < bMin) bMin = r.value;
                    if (r.value > bMax) bMax = r.value;
                    bSum += r.value;
                    bCount += 1;
                  }
                }
                if (bCount > 0) {
                  points.push({
                    ts: fromMs + curB * bucketMs,
                    min: bMin,
                    avg: bSum / bCount,
                    max: bMax,
                    count: bCount,
                  });
                }

                series.push({
                  sensorId: meta.id,
                  identifier: meta.identifier,
                  name: meta.name,
                  hardware: meta.hardware,
                  hwType: meta.hwType,
                  kind: meta.kind,
                  unit: meta.unit,
                  points,
                });
              }

              const ccRows = db
                .prepare(
                  `SELECT id, ts, interval_s AS intervalS, sensors
                   FROM config_change
                   WHERE ts >= ? AND ts <= ?
                   ORDER BY ts ASC LIMIT 200`
                )
                .all(fromMs, toMs)
                .map((r) => ({
                  id: r.id,
                  ts: r.ts,
                  intervalS: r.intervalS,
                  sensors: JSON.parse(String(r.sensors || "[]")),
                }));

              return sendJson({ fromMs, toMs, bucketMs, series, configChanges: ccRows });
            } finally {
              db.close();
            }
          }

          if (cmd === "get_range_stats") {
            const identifiers = (args.identifiers as string[]) || [];
            const fromMs = Number(args.fromMs);
            const toMs = Number(args.toMs);
            if (!fs.existsSync(dbPath) || identifiers.length === 0) return sendJson([]);
            const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
            try {
              const idStmt = db.prepare(`SELECT id FROM sensor WHERE identifier = ?`);
              const aggStmt = db.prepare(
                `SELECT MIN(value) AS min, AVG(value) AS avg, MAX(value) AS max, COUNT(*) AS count
                 FROM sample WHERE sensor_id = ? AND ts >= ? AND ts <= ?`
              );
              const latestStmt = db.prepare(
                `SELECT value FROM sample WHERE sensor_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1`
              );
              const out = [];
              for (const ident of identifiers) {
                const row = idStmt.get(ident) as { id: number } | undefined;
                if (!row) continue;
                const agg = aggStmt.get(row.id, fromMs, toMs) as {
                  min: number | null;
                  avg: number | null;
                  max: number | null;
                  count: number;
                };
                const lat = latestStmt.get(row.id, fromMs, toMs) as { value: number } | undefined;
                out.push({
                  sensorId: row.id,
                  identifier: ident,
                  min: agg?.min ?? null,
                  avg: agg?.avg ?? null,
                  max: agg?.max ?? null,
                  latest: lat?.value ?? null,
                  count: Number(agg?.count ?? 0),
                });
              }
              return sendJson(out);
            } finally {
              db.close();
            }
          }

          if (cmd === "service_health") {
            const dbExists = fs.existsSync(dbPath);
            const dbSize = dbExists ? fs.statSync(dbPath).size : 0;
            let minTs: number | null = null;
            let maxTs: number | null = null;
            let sensorCount = 0;
            if (dbExists) {
              const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
              try {
                const b = db
                  .prepare(
                    `SELECT
                       (SELECT MIN(ts) FROM sample) AS minTs,
                       (SELECT MAX(ts) FROM sample) AS maxTs,
                       (SELECT COUNT(*) FROM sensor) AS sensorCount`
                  )
                  .get() as { minTs: number | null; maxTs: number | null; sensorCount: number };
                minTs = b?.minTs ?? null;
                maxTs = b?.maxTs ?? null;
                sensorCount = Number(b?.sensorCount ?? 0);
              } finally {
                db.close();
              }
            }

            const ageSec =
              process.env.COR3HWLOGGER_DEV_FRESH_LIVE === "1"
                ? 1.8
                : maxTs
                  ? Math.max(0, (Date.now() - maxTs) / 1000)
                  : null;

            return sendJson({
              overallOk: true,
              installed: true,
              running: true,
              state: "Running",
              startType: "Automatic",
              account: "LocalSystem",
              binaryPath: "C:\\Program Files\\Cor3HwLogger\\Cor3HwLogger.Service.exe",
              expectedBinaryPath: "C:\\Program Files\\Cor3HwLogger\\Cor3HwLogger.Service.exe",
              recoveryConfigured: true,
              userStartStopGranted: true,
              installedVersion: "0.1.0",
              bundledVersion: "0.1.0",
              updateAvailable: false,
              driverPresent: true,
              driverRunning: true,
              driverDetail: "PawnIO kernel driver v2.2.0 installed and running.",
              aclsOk: true,
              aclDetail:
                "Data folder is readable by Users; only config.json and live.heartbeat are writable by Users.",
              dataFlowing: true,
              sampleIntervalSeconds: 5,
              lastSampleMs: Date.now() - 1800,
              lastSampleAgeSeconds: ageSec ?? 1.8,
              firstSampleMs: minTs,
              databaseExists: dbExists,
              databaseWritable: true,
              databaseSizeBytes: dbSize,
              scmDirectQueryOk: true,
              usedStatusCliFallback: false,
              checks: [
                {
                  id: "installed",
                  title: "Service installed",
                  ok: true,
                  detail: "Windows service 'Cor3HwLogger' is registered (v0.1.0).",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "running",
                  title: "Service running",
                  ok: true,
                  detail: "Service is actively running in the background.",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "auto_start",
                  title: "Starts automatically on boot",
                  ok: true,
                  detail: "Start type is Automatic (starts at Windows boot before sign-in).",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "account_binary_recovery",
                  title: "Account, binary path & crash recovery",
                  ok: true,
                  detail:
                    "Runs as LocalSystem from 'C:\\Program Files\\Cor3HwLogger\\Cor3HwLogger.Service.exe' with automatic restart recovery.",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "driver",
                  title: "Kernel driver prerequisite (PawnIO)",
                  ok: true,
                  detail: "PawnIO kernel driver v2.2.0 installed and running.",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "permissions",
                  title: "Data folder & config.json permissions",
                  ok: true,
                  detail:
                    "Data folder is readable by Users; only config.json and live.heartbeat are writable by Users.",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "data_flowing",
                  title: "Telemetry data is flowing",
                  ok: true,
                  detail: "Last sample recorded 1.8s ago (interval 5s, threshold 18s).",
                  fixAction: null,
                  fixLabel: null,
                },
                {
                  id: "database",
                  title: "SQLite database health",
                  ok: true,
                  detail: `Size: ${(dbSize / (1024 * 1024)).toFixed(2)} MB • ${sensorCount} sensors tracked • writable by service: yes.`,
                  fixAction: null,
                  fixLabel: null,
                },
              ],
            });
          }

          if (cmd === "service_action") {
            return sendJson({
              outcome: "ok",
              verb: String(args.verb || ""),
              exitCode: 0,
              message: `Action '${String(args.verb)}' simulated in browser dev mode.`,
            });
          }

          const tagsPath = path.join(dataDir, "tags.json");
          const readTags = () => {
            if (!fs.existsSync(tagsPath)) return [];
            const parsed = JSON.parse(fs.readFileSync(tagsPath, "utf8"));
            const arr = Array.isArray(parsed?.tags) ? parsed.tags : [];
            return arr.sort((a: { ts: number }, b: { ts: number }) => a.ts - b.ts);
          };
          const writeTags = (tags: unknown[]) => {
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(
              tagsPath,
              JSON.stringify({ schemaVersion: 1, tags }, null, 2),
              "utf8"
            );
          };

          if (cmd === "list_tags") {
            return sendJson(readTags());
          }

          if (cmd === "save_tag") {
            const input = (args.input || {}) as {
              id?: string | null;
              ts: number;
              label: string;
              note?: string;
              color?: string | null;
            };
            const label = String(input.label || "").trim();
            if (!label) {
              res.statusCode = 400;
              return res.end("Tag name cannot be empty.");
            }
            const note = String(input.note || "").trim();
            const ts = Math.round(Number(input.ts));
            const color =
              typeof input.color === "string" && /^#[0-9a-fA-F]{6}$/.test(input.color.trim())
                ? input.color.trim().toLowerCase()
                : undefined;
            const tags = readTags();
            const nowMs = Date.now();
            if (input.id) {
              const idx = tags.findIndex((t: { id: string }) => t.id === input.id);
              if (idx >= 0) {
                tags[idx] = { ...tags[idx], ts, label, note, color };
                tags.sort((a: { ts: number }, b: { ts: number }) => a.ts - b.ts);
                writeTags(tags);
                return sendJson(tags[idx]);
              }
            }
            const created = {
              id: `tag_${ts}_${Math.random().toString(16).slice(2, 10)}`,
              ts,
              label,
              note,
              color,
              createdAtMs: nowMs,
            };
            tags.push(created);
            tags.sort((a: { ts: number }, b: { ts: number }) => a.ts - b.ts);
            writeTags(tags);
            return sendJson(created);
          }

          if (cmd === "delete_tag") {
            const id = String(args.id || "");
            const tags = readTags();
            const filtered = tags.filter((t: { id: string }) => t.id !== id);
            const removed = filtered.length !== tags.length;
            if (removed) writeTags(filtered);
            return sendJson(removed);
          }

          const profilesPath = path.join(dataDir, "profiles.json");
          const readProfiles = () => {
            if (!fs.existsSync(profilesPath)) return [];
            const parsed = JSON.parse(fs.readFileSync(profilesPath, "utf8"));
            const arr = Array.isArray(parsed?.profiles) ? parsed.profiles : [];
            return arr.sort((a: { name: string }, b: { name: string }) =>
              a.name.toLowerCase().localeCompare(b.name.toLowerCase())
            );
          };
          const writeProfiles = (profiles: unknown[]) => {
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(
              profilesPath,
              JSON.stringify({ schemaVersion: 1, profiles }, null, 2),
              "utf8"
            );
          };

          if (cmd === "list_profiles") {
            return sendJson(readProfiles());
          }

          if (cmd === "save_profile") {
            const input = (args.input || {}) as {
              id?: string | null;
              name: string;
              sensors: string[];
            };
            const name = String(input.name || "").trim();
            if (!name) {
              res.statusCode = 400;
              return res.end("Profile name cannot be empty.");
            }
            if (name.length > 60) {
              res.statusCode = 400;
              return res.end("Profile name cannot exceed 60 characters.");
            }
            const rawSensors = Array.isArray(input.sensors) ? input.sensors : [];
            const cleanSensors = Array.from(
              new Set(
                rawSensors
                  .map((s) => String(s || "").trim())
                  .filter((s) => s.startsWith("/") && s.length >= 3)
              )
            );
            if (cleanSensors.length === 0) {
              res.statusCode = 400;
              return res.end("Select at least one sensor for this profile.");
            }

            const profiles = readProfiles();
            const targetId = input.id ? String(input.id).trim() : "";
            const conflict = profiles.some(
              (p: { id: string; name: string }) =>
                p.name.toLowerCase() === name.toLowerCase() &&
                (!targetId || p.id !== targetId)
            );
            if (conflict) {
              res.statusCode = 400;
              return res.end(`A custom profile named '${name}' already exists.`);
            }

            const nowMs = Date.now();
            if (targetId) {
              const idx = profiles.findIndex((p: { id: string }) => p.id === targetId);
              if (idx >= 0) {
                profiles[idx] = {
                  ...profiles[idx],
                  name,
                  sensors: cleanSensors,
                  updatedAtMs: nowMs,
                };
                profiles.sort((a: { name: string }, b: { name: string }) =>
                  a.name.toLowerCase().localeCompare(b.name.toLowerCase())
                );
                writeProfiles(profiles);
                return sendJson(profiles[idx]);
              }
            }

            const created = {
              id: `profile_${nowMs}_${Math.random().toString(16).slice(2, 10)}`,
              name,
              sensors: cleanSensors,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            };
            profiles.push(created);
            profiles.sort((a: { name: string }, b: { name: string }) =>
              a.name.toLowerCase().localeCompare(b.name.toLowerCase())
            );
            writeProfiles(profiles);
            return sendJson(created);
          }

          if (cmd === "delete_profile") {
            const id = String(args.id || "");
            const profiles = readProfiles();
            const filtered = profiles.filter((p: { id: string }) => p.id !== id);
            const removed = filtered.length !== profiles.length;
            if (removed) writeProfiles(filtered);
            return sendJson(removed);
          }

          res.statusCode = 404;
          res.end(`Unknown dev command: ${cmd}`);
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      });
    },
  };
}
