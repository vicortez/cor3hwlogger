#!/usr/bin/env node
/**
 * Full build orchestrator (Node.js v24+):
 *   1. Publishes Cor3HwLogger.Service (.NET 8, win-x64, self-contained, single-file)
 *   2. Copies Cor3HwLogger.Service.exe into app/src-tauri/resources/service/
 *   3. Installs frontend dependencies if needed and builds the Tauri v2 app + installer
 *   4. Copies final build artifacts into dist/ (installers/, artifacts/ with the versioned
 *      standalone service exe + .sha256)
 *
 * Flags:
 *   --service-only   Publish and stage only Cor3HwLogger.Service.exe
 *   --no-bundle      Build Tauri app binary without packaging NSIS/MSI installers
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDotnetExe } from "./dev-service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function run(cmd, args, options = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  const actualCmd = isWinCmd ? (process.env.ComSpec || "cmd.exe") : cmd;
  const actualArgs = isWinCmd ? ["/d", "/s", "/c", cmd, ...args] : args;
  const res = spawnSync(actualCmd, actualArgs, {
    stdio: "inherit",
    ...options,
  });
  if (res.status !== 0) {
    console.error(`Command failed with exit code ${res.status ?? 1}: ${cmd}`);
    process.exit(res.status ?? 1);
  }
}

function resolveBuildEnv() {
  const env = { ...process.env };
  const probe = spawnSync("rustc", ["-V"], { encoding: "utf8" });
  const versionMatch = probe.stdout?.match(/rustc (\d+)\.(\d+)/);
  if (versionMatch) {
    const major = Number(versionMatch[1]);
    const minor = Number(versionMatch[2]);
    if (major === 1 && minor < 78 && !env.RUSTUP_TOOLCHAIN) {
      const list = spawnSync("rustup", ["toolchain", "list"], { encoding: "utf8" });
      const newer = list.stdout
        ?.split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/)[0])
        .find((tc) => /^1\.(8\d|9\d)/.test(tc));
      if (newer) {
        console.log(`Selecting newer installed Rust toolchain: ${newer}`);
        env.RUSTUP_TOOLCHAIN = newer;
      }
    }
  }
  return env;
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const serviceOnly = flags.has("--service-only");
  const noBundle = flags.has("--no-bundle");

  const dotnet = resolveDotnetExe();
  const serviceProject = path.join(
    repoRoot,
    "service",
    "src",
    "Cor3HwLogger.Service",
    "Cor3HwLogger.Service.csproj"
  );
  const publishDir = path.join(repoRoot, "dist", "service-publish");
  const tauriServiceResDir = path.join(
    repoRoot,
    "app",
    "src-tauri",
    "resources",
    "service"
  );
  const distDir = path.join(repoRoot, "dist");

  rmSync(publishDir, { recursive: true, force: true });
  mkdirSync(publishDir, { recursive: true });
  mkdirSync(tauriServiceResDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  console.log("=== Step 1: Publishing Cor3HwLogger.Service (win-x64, self-contained, single-file) ===");
  run(
    dotnet,
    [
      "publish",
      serviceProject,
      "-c",
      "Release",
      "-r",
      "win-x64",
      "--self-contained",
      "true",
      "-p:PublishSingleFile=true",
      "-p:IncludeNativeLibrariesForSelfExtract=true",
      "-p:EnableCompressionInSingleFile=true",
      "-p:DebugType=embedded",
      "-o",
      publishDir,
    ],
    { cwd: repoRoot }
  );

  const publishedExe = path.join(publishDir, "Cor3HwLogger.Service.exe");
  if (!existsSync(publishedExe)) {
    console.error(`Expected published binary not found at ${publishedExe}`);
    process.exit(1);
  }

  const stagedExe = path.join(tauriServiceResDir, "Cor3HwLogger.Service.exe");
  cpSync(publishedExe, stagedExe, { force: true });
  console.log(`Staged service executable -> ${stagedExe}`);

  // Versioned standalone release artifact + SHA-256 checksum.
  const csproj = readFileSync(serviceProject, "utf8");
  const serviceVersion = csproj.match(/<Version>([^<]+)<\/Version>/)?.[1]?.trim();
  if (!serviceVersion) {
    console.error(`Could not read <Version> from ${serviceProject}`);
    process.exit(1);
  }
  const artifactsDir = path.join(distDir, "artifacts");
  rmSync(artifactsDir, { recursive: true, force: true });
  mkdirSync(artifactsDir, { recursive: true });
  const artifactName = `Cor3HwLogger.Service_${serviceVersion}_win-x64.exe`;
  const artifactPath = path.join(artifactsDir, artifactName);
  cpSync(publishedExe, artifactPath, { force: true });
  const sha = createHash("sha256").update(readFileSync(artifactPath)).digest("hex");
  writeFileSync(`${artifactPath}.sha256`, `${sha}  ${artifactName}\n`);
  console.log(`Service artifact -> ${artifactPath}`);

  if (serviceOnly) {
    console.log("Service-only build complete.");
    return;
  }

  const appDir = path.join(repoRoot, "app");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  if (!existsSync(path.join(appDir, "node_modules"))) {
    console.log("=== Step 2: Installing app dependencies ===");
    run(npmCmd, ["install"], { cwd: appDir });
  }

  console.log("=== Step 3: Building Tauri v2 application ===");
  const env = resolveBuildEnv();
  const tauriArgs = ["run", "tauri", "build"];
  if (noBundle) {
    tauriArgs.push("--", "--no-bundle");
  }
  run(npmCmd, tauriArgs, { cwd: appDir, env });

  const bundleDir = path.join(appDir, "src-tauri", "target", "release", "bundle");
  if (!noBundle && existsSync(bundleDir)) {
    const distInstallers = path.join(distDir, "installers");
    rmSync(distInstallers, { recursive: true, force: true });
    mkdirSync(distInstallers, { recursive: true });
    for (const kind of ["nsis", "msi"]) {
      const srcKindDir = path.join(bundleDir, kind);
      if (existsSync(srcKindDir)) {
        for (const file of readdirSync(srcKindDir)) {
          cpSync(
            path.join(srcKindDir, file),
            path.join(distInstallers, file),
            { recursive: true, force: true }
          );
        }
      }
    }
    console.log(`Copied installers to ${distInstallers}`);
  }

  console.log("\n=== Build complete ===");
}

main();
