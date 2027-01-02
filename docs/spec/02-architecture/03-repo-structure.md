# 03. Repo Structure

## 1. Workspace layout

Two workspaces share one repository: pnpm owns every JavaScript package
(`apps/*`, `packages/*`, `docs`), Cargo owns the Rust crate. Root
`package.json` scripts fan out to both.

```text
PI-Desktop/
├── apps/
│ ├── aiuo-host/              # headless host CLI and remote control server
│ └── desktop/                # Electron product shell
│   ├── electron/
│   │ ├── main/               # main process, one module per concern
│   │ ├── preload/            # renderer and plugin-panel preloads
│   │ └── shared/             # code both main and preload import
│   ├── src/                  # React renderer
│   │ ├── components/         # UI; settings/, workpanel/, plugins/, extensions/
│   │ ├── features/           # domain UI and workflows: chat/, sessions/, settings/, …
│   │ ├── hooks/              # React hooks
│   │ ├── lib/                # framework-free renderer logic and the IPC client
│   │ ├── pages/              # routed destinations
│   │ ├── stores/             # zustand app store
│   │ ├── styles/             # CSS split by surface; tokens.css is the design system
│   │ ├── webui/              # paired browser entry points and bridge
│   │ └── assets/             # fonts and brand art
│   ├── webui/                # WebUI bundling and RACP entry point
│   ├── test/                 # node --test suites (*.test.mjs) and helpers/
│   ├── resources/            # packaged extraResources: skills/, plugins/, models.dev/
│   ├── build/                # icons and macOS entitlements for electron-builder
│   ├── index.html
│   ├── electron.vite.config.ts
│   └── package.json          # also holds the electron-builder config
├── crates/
│ └── host-core/              # Rust privileged host (binary pi-desktop-host-core)
│   ├── Cargo.toml
│   └── src/                  # rpc/, tools/, plus one module per domain
├── packages/
│ ├── shared/                 # IPC/protocol contracts, error codes, changelog
│ ├── i18n/                   # shipped UI catalogs plus locale helpers
│ ├── agent-runtime/          # pi sidecar and runtime wrapper (bundled into the app)
│ ├── agent-host/             # headless Agent Host module: admission, queue, approvals, event log
│ ├── host-runtime/           # Electron-independent runtime: stdio transports, supervisor, turn lifecycle
│ ├── racp/                   # RACP server, device pairing and transport bindings
│ ├── racp-client/            # browser-compatible RACP client and subscriptions
│ ├── voice-runtime/          # local transcription and live voice utilities
│ ├── computer-use/           # bounded decision loop; no native authority
│ ├── plugin-sdk/             # plugin author types and validators
│ └── plugin-devkit/          # pi-plugin CLI: scaffold, check, pack, publish
├── examples/
│ ├── plugins/                # sample plugins, including hello and roundtable
│ └── fixtures/sample-project # workspace fixture for E2E scenarios
├── docs/                     # VitePress site and the English source of truth
│ ├── spec/                   # numbered specification domains (see spec/README.md)
│ ├── adr/                    # architecture decision records
│ ├── project/                # historical records still cited by specs and tests
│ ├── implementation/         # evidence and coverage maps cited by specs
│ ├── plugin-plan/            # plugin slot, render, runtime, and host API catalog (HTML)
│ ├── guide/                  # user-facing quick guide
│ ├── zh-CN/                  # Chinese entry points: home, guides, plugin guide, ADR map, spec index
│ ├── public/                 # static assets for the site and the repository READMEs
│ ├── scripts/                # docs-only checks (check-locales.mjs, check-docs.mjs)
│ └── .vitepress/             # site config and theme
├── scripts/                  # repository automation (see scripts/README.md)
├── .github/                  # CI and release workflows, issue templates
├── AGENTS.md                 # mandatory rules for AI coding agents
├── package.json              # root scripts, pnpm workspace
├── pnpm-workspace.yaml
├── Cargo.toml                # Rust workspace
└── README.md · README.zh-CN.md
```

## Split-domain facades

Large entry points remain compatibility facades while their implementation is
owned by domain modules. Electron main wires `ipc/`, `runtime/`, `bootstrap/`,
and `services/`; renderer page entry points delegate to `features/app`,
`features/plugins`, and `features/settings`; and host-core facades delegate to
the `plugins/`, `db/`, `providers/`, and `plans/` submodules. The shared
`types.ts` entry point re-exports the domain files under `shared/src/types/`.

The facade paths preserve existing imports and public contracts. New logic
belongs in the domain module that owns its state or process boundary.

Source budgets are reported and enforced by
[`scripts/check-architecture.mjs`](../../architecture/README.md). Its
allowlist records only existing extraction debt with a reason. The checker also
warns when a production source file that is already above its size budget grows.

## 2. Package responsibilities

### `apps/desktop`
Product entry:
- Electron lifecycle, windows, tray, application menu
- IPC surface between renderer and main
- host-core and sidecar process supervision
- plugin runtime, panels, and views
- packaging configuration

### `apps/aiuo-host`
Headless product entry:
- runs the RACP server, Agent Host, sidecar and Rust host without Electron
- keeps persistence and provider credentials in host-core

### `crates/host-core`
Rust host services:
- tools execution
- permission gateway
- plugin host services
- persistence (SQLite, transcripts, artifacts, secrets)
- audit logging

### `packages/agent-runtime`
Node wrapper over pi:
- model bootstrap
- agent turn control
- event normalization
- host tool bridge client

### `packages/agent-host`
- turn admission, queues, approvals and event log behind host ports

### `packages/host-runtime`
- Electron-independent process supervision, stdio bridges and turn lifecycle
- session launch, attachments and persistence orchestration through host ports

### `packages/racp` and `packages/racp-client`
- `racp` serves host operations, authenticates devices and binds transports
- `racp-client` connects native and browser clients and manages subscriptions

### `packages/voice-runtime`
- transcription controller, model management and audio processing
- the separate `./live` entry provides PCM, playback and response tracking

### `packages/computer-use`
- validates model answers and runs the bounded observe/decide/act loop
- uses injected operations; host-core enforces grants and performs native actions

### `packages/shared`
Cross-boundary contracts:
- IPC channel names
- DTO types, split by domain under `src/types/` and re-exported from `types.ts`
- error codes
- protocol versioning
- changelog entries surfaced in the app

### `packages/i18n`
- English source catalog and shipped translated catalogs
- locale registry and resolution helpers
- message ID conventions

### `packages/plugin-sdk`
- manifest types
- host API types
- validators

### `packages/plugin-devkit`
- `pi-plugin` CLI used by plugin authors and the marketplace publish flow
- template scaffolding, manifest check, package, publish

## 3. Runtime data (not in git)

`PI_DESKTOP_DATA_DIR` overrides the default location: `~/.pi-desktop` for a
packaged installation, `~/.pi-desktop-dev` for a development build, which is
how `pnpm dev` runs beside the packaged app (D599).

```text
~/.pi-desktop/
 ├── pi.sqlite               # single DB, host-core owned (03-runtime/04, D086)
 ├── sessions/               # per-session transcript files (D119)
 ├── artifacts/              # plan and goal checkpoint artifacts
 ├── attachments/            # content-addressed prompt attachment blobs (main)
 ├── scratch/<sessionId>/    # session-scoped temporary files
 ├── secrets/
 ├── logs/
 │    ├── app/<category>.log
 │    ├── host/<category>.log
 │    └── agent/<category>.log
 ├── cache/
 ├── plugins/
 │    ├── installed/
 │    ├── data/
 │    ├── logs/
 │    ├── cache/
 │    ├── market/             # catalog and downloaded packages
 │    └── registry.json
 ├── window-state.json       # last main-window bounds (main)
 └── close-behavior.json     # persisted close-to-tray choice (main)
```

## 4. Naming conventions

| Object | Convention |
|---|---|
| JS packages | `@pi-desktop/*` |
| Rust crate | `pi-desktop-host-core` (or `host-core`) |
| IPC channels | `pi-desktop/<domain>/<action>` |
| i18n keys | `domain.section.key` |
| Plugin IDs | reverse-domain style |
| Main-process modules | one file per concern under `electron/main/`; `index.ts` wires them |
| Renderer tests | Node suites in `apps/desktop/test/<subject>.test.mjs`; colocated Vitest suites use `*.test.ts` |
