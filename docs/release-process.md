# Release process

App and service are versioned independently. Artifacts are built locally into `dist/` (git-ignored) and attached to a GitHub Release.

| Component | Version source | Artifact |
|---|---|---|
| App | `app/package.json`, `app/src-tauri/tauri.conf.json`, `app/src-tauri/Cargo.toml` (keep all three equal) | `dist/installers/Cor3HwLogger_<app>_x64-setup.exe` |
| Service | `<Version>` in `service/src/Cor3HwLogger.Service/Cor3HwLogger.Service.csproj` (also AssemblyVersion/FileVersion) | `dist/artifacts/Cor3HwLogger.Service_<service>_win-x64.exe` + `.sha256` |

The installer already bundles the service; the standalone service exe is for headless use (`Cor3HwLogger.Service.exe install` from an admin terminal, see `shared/cli.md`).

## 1. Static checks and tests

```powershell
cd app; npx tsc --noEmit; cd ..
cd app/src-tauri; cargo clippy --all-targets; cargo test --lib; cd ../..
dotnet test service/Cor3HwLogger.sln -c Release
```

Run the .NET tests from a normal (non-sandboxed) terminal; the vstest host needs process/socket access.

## 2. Version bump

- App changed: bump the three app version files above.
- Service changed: bump `<Version>`, `AssemblyVersion`, `FileVersion` in the service csproj.
- The app only offers a service update when the bundled service is strictly newer than the installed one.

## 3. Build artifacts

```powershell
node scripts/build-all.mjs
```

Output: `dist/installers/` (installer, cleared on each build), `dist/artifacts/` (versioned service exe and SHA-256, cleared on each build), `dist/service-publish/` (raw publish output, build by-product). Only the files in `installers/` and `artifacts/` are released.

## 4. Commit and tag

```powershell
git add -A; git commit -m "release: app 0.2.0, service 0.1.0"
git tag v0.2.0                 # app version
git tag service-v0.1.0         # only if the service version changed
git push origin main --tags
```

## 5. GitHub release

With the GitHub CLI (`gh auth login` once):

```powershell
gh release create v0.2.0 `
  dist/installers/Cor3HwLogger_0.2.0_x64-setup.exe `
  dist/artifacts/Cor3HwLogger.Service_0.1.0_win-x64.exe `
  dist/artifacts/Cor3HwLogger.Service_0.1.0_win-x64.exe.sha256 `
  --title "v0.2.0" --notes "<short notes>"
```

Or in the web UI: Releases, Draft a new release, pick the tag, drag the files in, Publish.

Release notes should mention that binaries are unsigned (SmartScreen will warn) and that the service exe has a SHA-256 file for verification.
