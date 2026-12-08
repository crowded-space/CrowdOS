# Packaging and release
> Type: Flow · Status: current · Updated: 2026-12-08

## Intent
Ship one Windows x64 NSIS installer that carries the shell, the client bundle, and the server bundle together, installs per-user with a choosable directory, and phones home to nothing (no publish provider).

## Architectural decision
Signing is picked up from `CSC_LINK` + `CSC_KEY_PASSWORD` when set (or commented `win.azureSignOptions` for Azure Trusted Signing); local builds without signing secrets are unsigned OSS v1 (SmartScreen warning), and `publish: null` ensures no auto-update channel drifts `[Observed]` (`electron-builder.yml:1-4`, `electron-builder.yml:30-45`). The image is path-assembled, not recompiled: prebuilt `dist` (excluding test files), `client/dist`, and `package.json` are packed into `app.asar` (with `icon_only_dark.png` also copied into `resources/client/dist` via `extraResources`), and `scripts/after-pack.cjs` stages `server/dist` (excluding tests/maps) plus its transitive production `node_modules` (including `@crowdspace/shared` and `@crowdspace/pi-core`) into `resources/server/` outside `app.asar` so both dynamic ESM `buildServer()` import and forked plain-Node migrations (`ELECTRON_RUN_AS_NODE=1`) resolve real files `[Observed]` (`electron-builder.yml:8-27`, `scripts/after-pack.cjs:56-152`). Runtime never trusts the install layout: renderer entry resolves from a candidate list (resources path, app path, dev trees) and data roots inject `app.getPath("userData")` instead of `process.cwd()` `[Observed]` (`paths.ts:34-54`, `paths.ts:6-32`).

## How it works
1. Compile all workspaces (`npm run build`) so `packages/shared/dist`, `packages/pi-core/dist`, `packages/server/dist` (plus copied Drizzle migrations), `packages/client/dist`, and `packages/desktop/dist` (including esbuild-bundled `preload/index.cjs`) exist.
2. Run `npm run dist --workspace @crowdspace/desktop` (passing `'--config.electronVersion=<installed>'` when `electron` is hoisted to root `node_modules` with a semver range in `packages/desktop/package.json`). electron-builder packs `dist` (excluding `*.test.*`), `../client/dist → client/dist`, and `package.json` into `app.asar`, unpacks `client/dist/icon_only_dark.png` and `node_modules/**`, and copies `icon_only_dark.png` to `resources/client/dist/` via `extraResources` (`electron-builder.yml:8-27`).
3. `afterPack` (`scripts/after-pack.cjs`) validates built server artifacts (`create-app.js`, `db/bootstrap.js`, `db/migrations`) and stages `resources/server/` with a minimal ESM `package.json`, filtered `dist/`, and all transitive production `node_modules` (preserving nested dependency paths and copying workspace `dist/`).
4. Windows target builds an x64 NSIS installer (`electron-builder.yml:28-44`): per-user (`oneClick: false`), changeable directory, desktop + start-menu shortcuts named `CrowdSpace Nightly`, artifact `CrowdSpace-Nightly-Setup-${version}.${ext}`; output to `release/` (git-ignored), build resources from `build/` (`electron-builder.yml:5-7`).
5. No publish step (`publish: null`, `electron-builder.yml:45`) — updates are manual N/N+1 installers, matching the updater IPC stubs (`updateAvailable: false`, manual-install refusal).
6. At first run the shell resolves `<userData>` roots via `getDesktopPaths`, migrates via `resources/server/dist/db/bootstrap.js`, starts the embedded backend from `resources/server/dist/create-app.js`, and serves the bundled renderer — packaged CSP on, DevTools off (see domain spec Flow).

## Components involved
| doc | Role |
| ---- | ---- |
| <../Domain Spec/Desktop Shell.md> | Owns the surface: `electron-builder.yml` (package config), `scripts/after-pack.cjs` (embedded server + production dependency staging), `paths.ts` (install-layout-agnostic resolution), updater policy (manual-installer answers matching `publish: null`) |

## Current state
Real as-configured: appId `com.crowded-space.crowdspace`, product `CrowdSpace Nightly`, NSIS x64 (`CrowdSpace-Nightly-Setup-${version}.${ext}`), unsigned locally unless signing env vars are supplied, `app.asar` + `extraResources` + `afterPack` server staging into `resources/server/`, `publish: null`. Verified against isolated temp-dir boot of `resources/server/dist/create-app.js`. Renderer/data resolution is layout-independent.

## Alignment notes
- `packages/desktop/package.json` specifies `"electron": "^44.11.6"` (semver range) while npm workspaces hoist `electron` to root `node_modules/`, so `electron-builder` requires `--config.electronVersion=<exact>` on CLI unless `electronVersion` is pinned in config.
- `directories.buildResources: build` (`packages/desktop/build/`) provides `icon.ico` (multi-res `16..256` px) and `icon.png` (`512` px) derived from canonical `assets/corvid-sigil.svg`, wired into `win.icon`, NSIS installer/uninstaller icons, `BrowserWindow`, and the System Tray.
- Drift (existing): `crowdos:updater:install` wording vs unsigned local builds remains tracked in Target Contract until signing lands in CI.

## User Decision:

## Target Contract
> Status: Target. Flow-scoped view. Authority stays in Desktop Shell domain spec.
* Unsigned OSS v1 stays explicit: signAndEditExecutable false with signing TODO gated before public release, publish null with no auto-update channel.
* Image stays path-assembled from prebuilt dist plus client/dist plus server/dist. Compile-before-package order is an explicit release rule.
* crowdos:updater:install messaging matches reality: unsigned installer with SmartScreen friction until signing lands. Overpromising signed installer is forbidden.
* Release build command chain producing the three dists is documented and verified, never dev-launcher-only.
* directories.buildResources contents are inspected with missing-asset failure mode documented. crowdos:// protocol registration has an explicit owner: NSIS installer, in-app setAsDefaultProtocolClient, or both. desktop.zip at package root is removed or documented. Authority: Desktop Shell domain standard.
## Open gaps
- The release build command chain (which script produces the three dists before electron-builder runs) is unverified — only the dev launcher's build steps were read (`scripts/dev-electron.mjs:131-132`).
- `directories.buildResources: build` (`electron-builder.yml:8`) — contents of `packages/desktop/build` (icons? NSIS assets?) were not inspected; missing-asset failure mode unverified.
- Whether the NSIS installer registers the `crowdos://` protocol itself or registration relies solely on in-app `setAsDefaultProtocolClient` (`main/app-shell.ts:78-84`) is unverified.
- `desktop.zip` at the package root (noted in the domain doc gaps) — relationship to release artifacts, if any, unverified.
