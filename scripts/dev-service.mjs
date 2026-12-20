#!/usr/bin/env node
/**
 * Thin Node.js (v24+) development wrapper around Cor3HwLogger.Service CLI verbs:
 *   node scripts/dev-service.mjs <verb> [options]
 *
 * Supported verbs:
 *   run, install, install-driver, uninstall, start, stop, restart, status, version
 * Additional dev helpers:
 *   build   - builds service/Cor3HwLogger.sln
 *   test    - runs xUnit tests in service/tests/Cor3HwLogger.Tests
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serviceProject = path.join(
  repoRoot,
  "service",
  "src",
  "Cor3HwLogger.Service",
  "Cor3HwLogger.Service.csproj"
);
const solutionPath = path.join(repoRoot, "service", "Cor3HwLogger.sln");

export function resolveDotnetExe() {
  if (process.env.DOTNET_EXE && existsSync(process.env.DOTNET_EXE)) {
    return process.env.DOTNET_EXE;
  }
  const userDotnet = path.join(
    os.homedir(),
    ".dotnet",
    process.platform === "win32" ? "dotnet.exe" : "dotnet"
  );
  if (existsSync(userDotnet)) {
    const probe = spawnSync(userDotnet, ["--list-sdks"], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.trim().length > 0) {
      return userDotnet;
    }
  }
  return "dotnet";
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error(
      "Usage: node scripts/dev-service.mjs <run|install|install-driver|uninstall|start|stop|restart|status|version|build|test> [...flags]"
    );
    process.exit(2);
  }

  const dotnet = resolveDotnetExe();
  const verb = args[0];

  if (verb === "build") {
    const res = spawnSync(dotnet, ["build", solutionPath, ...args.slice(1)], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    process.exit(res.status ?? 1);
  }

  if (verb === "test") {
    const res = spawnSync(dotnet, ["test", solutionPath, ...args.slice(1)], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    process.exit(res.status ?? 1);
  }

  const res = spawnSync(
    dotnet,
    ["run", "--project", serviceProject, "--", ...args],
    {
      cwd: repoRoot,
      stdio: "inherit",
    }
  );
  process.exit(res.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
