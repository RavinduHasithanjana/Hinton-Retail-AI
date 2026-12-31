# Packaging & Signed Auto-Update — Hinton Retail (Phase 7)

Desktop installers are built with **electron-builder** (config lives in
`apps/desktop/package.json` → `"build"`). Targets:

| Platform | Target | Output |
|---|---|---|
| macOS (Apple Silicon + Intel) | `dmg` | `apps/desktop/release/Hinton Retail-<version>-arm64.dmg` / `-x64.dmg` |
| Windows 10/11 | `nsis` | `apps/desktop/release/Hinton Retail Setup <version>.exe` |

## Build

```bash
pnpm --filter @hinton/desktop dist:mac   # macOS dmgs (both archs)
pnpm --filter @hinton/desktop dist:win   # Windows NSIS installer (run on Windows or via CI)
```

Requirements: Node ≥ 20, pnpm ≥ 11. The build needs no local PostgreSQL — the
app talks to the configured server (`VITE_API_URL` at build time, default
`http://localhost:4000/api/v1`; production builds bake the deployment URL).

## Code signing (REQUIRED before customer distribution)

Unsigned builds run only on machines that bypass Gatekeeper/SmartScreen —
fine for the pilot, **not** for commercial distribution. WSP must obtain:

| Item | Used for | Env vars at build time |
|---|---|---|
| Apple Developer ID Application certificate | macOS signing + notarization | `CSC_LINK` (base64 .p12) + `CSC_KEY_PASSWORD`; notarization: `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` |
| Windows OV/EV code-signing certificate | Windows SmartScreen reputation | `CSC_LINK` + `CSC_KEY_PASSWORD` (or a custom signtool path via `WIN_CSC_LINK` for EV tokens) |

With the env vars present, `electron-builder` signs and notarizes
automatically. The macOS config already sets `hardenedRuntime: true` (required
by notarization).

## Auto-update

- The main process wires **electron-updater** (`src/main/index.ts`): packaged
  installs poll a **generic feed** every 6 hours (first check 30s after boot).
- Feed URL comes from `HINTON_UPDATE_URL` (never baked into the binary), e.g.
  `https://updates.example.com/hinton-retail/`. Publish that URL's files with:
  ```bash
  pnpm --filter @hinton/desktop dist --publish always
  ```
  which uploads the installers plus `latest-mac.yml` / `latest.yml` that
  electron-updater verifies against the **build signature**.
- Dev builds never touch the update network path (`app.isPackaged` gate).
- Update policy for the pilot: auto-download, install on next app restart —
  a running cashier shift is never interrupted mid-sale.

## Release checklist

1. `pnpm typecheck && pnpm lint && pnpm test` green on the release commit.
2. Bump `version` in `apps/desktop/package.json` (semver).
3. Build + sign: `pnpm --filter @hinton/desktop dist:mac` (and `dist:win` on CI).
4. Upload artifacts + ymls to the update server; keep the last 3 versions.
5. Run `./infrastructure/restore-drill.sh` against the newest production backup.
6. Announce the update; terminals pick it up within 6 hours.
