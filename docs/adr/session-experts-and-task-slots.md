# ADR: Session Experts, Orthogonal Base Modes, and Exclusive Host Task Slots

- Status: Accepted
- Date: 2026-12-19
- Related: [Session Experts Plugin Spec](../spec/07-plugins/19-session-experts.md), [Host-Core Storage](../spec/03-runtime/04-data-storage.md), [Plugin System](../spec/07-plugins/01-plugin-system.md)

## Context

Previously, `Agent`, `PTC`, `Plan`, `Goal`, and user-defined `~/.pi/modes/` files all shared a single `sessions.mode` column and competed in the same Composer mode picker and `Settings -> Modes` editor. This conflated three orthogonal concerns:

1. **Tool execution style** (`Agent` direct tool calls vs `PTC` QuickJS sandbox execution).
2. **Task workflows** (`Plan` authoring/approval/execution and `Goal` multi-round tracking).
3. **Domain specialization** (custom prompts, private tools, private MCP servers, private skills, local subagents, and pre-completion quality gates).

Mixing these into one `mode` axis prevented combining `PTC` with `Plan` or `Goal`, prevented domain experts from running on either `Agent` or `PTC`, forced fragile mutable `~/.pi/modes/` overrides, and left empty "New Task" placeholder rows in SQLite and the sidebar before any message was sent.

## Decision

We split session execution into three orthogonal axes under Schema v41 (Epoch 2):

### 1. Orthogonal Base Modes (`agent | ptc`)

- Every session has a `base_mode` restricted strictly to `agent` or `ptc`.
- Idle sessions may switch freely between `Agent` and `PTC` (rebuilding the next turn's prompt prefix naturally), unless blocked by a running turn or restricted by the bound Expert's `baseModes.allowed` policy.
- `Settings -> Modes` and `~/.pi/modes/` custom mode discovery and builtin prompt overrides are retired. Legacy write IPC channels remain registered and fail closed with `MODES_RETIRED`.

### 2. Multi-Version Session Experts Distributed via Plugins

- An Expert is a session-scoped professional runtime environment contributed by a plugin under `contributes.experts[]` in `manifest.json` (requiring the high-risk `"agent.expert"` permission) with an explicit `latest` pointer and a `versions` map (no separate Host backup package pool).
- New Task Drafts only present enabled plugins' `latest` Expert versions. Once the first message is sent, the session atomically persists its `(pluginId, expertId, boundVersion)` binding and locks it permanently (never unlocked even if messages are deleted).
- Historical Expert sessions resolve dynamically on read/launch:
  - If `boundVersion` still exists in the plugin's `versions` map, the session continues running `boundVersion` unchanged (breaking-upgrade compatibility).
  - If `boundVersion` was removed by a plugin update, the session smoothly auto-upgrades to `latest`; `boundVersion` in SQLite is updated lazily **only when the user actually sends a message** (never on read-only browsing).
  - If the plugin is disabled, uninstalled, or the Expert is removed, the session remains readable in history and blocks sending with an explicit `EXPERT_UNAVAILABLE` notice and direct link to Plugins management.
- Runtime data follows a strict 3-layer separation:
  1. Read-only plugin package assets (including validated local `avatar` images capped at 256 KiB).
  2. Per-session mutable `Session State` stored by Host Core (SQLite `session_expert_kv` + flat files under `<dataDir>/session-experts/<sessionId>/state/files/`) and accessed solely through the controlled invocation-scoped `ctx.state` KV + files API (10 MiB combined cap, 512 keys, 256 files, path-escape & Windows-reserved-name checks, no credentials).
  3. Permissions and credentials managed exclusively by Host Core.
- Expert instances activate lazily on first turn launch and auto-release after 5 minutes idle.
- Fork inherits the Expert binding, deep-copies `session_expert_kv` and `state/files/`, and resets the forked session's Task Slot to `none`. Hard-deleting a session or project removes `<sessionId>/state/`; there is no age-based expiry sweep on chat history or `session-experts/`.

### 3. Exclusive Host Task Slot (`none | plan | goal`)

- A session holds at most one active Host Task Slot (`task_kind`), orthogonal to `base_mode` and `expert`.
- Starting Plan while Goal is occupied, or starting Goal while Plan is occupied, fails with `TASK_SLOT_OCCUPIED` while preserving composer input.
- A paused or blocked Goal continues occupying the Task Slot until explicitly `completed` (`achieved`) or `terminated` (`abandoned`).
- Goal default budget is fixed by Host Core (DSH-aligned: 256 rounds, auto-blocked after 3 consecutive no-progress rounds).
- Plan is a mutable ordinary Markdown file on disk (`<workspace>/.pi/plan/*.md`):
  - Plan revisions overwrite the plan file in place.
  - Approval checks the file SHA-256 on disk; if edited externally after submission, Host returns `PLAN_FILE_MODIFIED` with current metadata so the UI asks the user to confirm & execute the latest file (`acknowledgeModifiedSha256`).
  - Users can explicitly exit Plan mode while keeping the plan file on disk (`task.exitPlan`, `PLAN_EXITED_KEEP_FILE`).

### 4. Pre-Completion Checks (`beforeTurnFinish`) and Declarative Business Confirmations

- Experts declare `checks[]` targeting `delivery`, `planDraft`, and/or `goalStage`.
- Checks run at the Host commit boundary within the same `turnId`. Returning `revise` injects a hidden Expert-attributed feedback message and loops the model without creating fake user bubbles, without granting `startTurn` or Goal-write rights.
- Normal revision limits are owned by the Expert plugin; reaching multiples of 256 consecutive revisions triggers a Host `revision_loop_guard` pause confirmation so runaway plugins cannot loop unattended indefinitely.
- Declarative `requestConfirmation` cards are persisted in Host SQLite (`expert_confirmations`) and kept strictly separate from system tool permissions and Plan approval. While pending, Steer is blocked (`EXPERT_CONFIRMATION_PENDING`); accepted Steer cancels in-flight auto-checks; User Abort has absolute priority; mid-turn compaction re-injects unresolved `revise` guidance; app restart marks any pending confirmations `interrupted` (rendered grayed out and non-clickable) and auto-pauses running Goals.

### 5. Unified Tool Routing, PTC Sandbox Projection & Per-Role Private Capabilities

- Expert private capabilities (`privateTools`, `privateMcpServers`, `skills`) are granted explicitly per role (`roles.main`, `roles.<subagent>`). When `roles` is omitted or empty, `"main"` receives all declared capabilities; local subagents always require explicit grants and undeclared roles cannot discover or invoke them.
- Both `expert_*` private tools and `expert_mcp_*` private MCP tools route through Host Core **`tools.execute`** (carrying optional `expertRole`, `planSafeActions`, and `ptcBinding`), preserving `PermissionManager`, `ToolPolicy::Contract`, `audit_log`, and `AbortSignal`. `expert_mcp_*` tools are always `Risk::Medium` and hard-denied in Plan contract mode (`PLUGIN_DISABLED_IN_PLAN`).
- In `PTC` mode, Expert private tools and private MCP tools are projected into the QuickJS sandbox (`tools.*` via `ToolSearch`) with instance-generation `ptcBinding` validation and **never** expand the model's direct tool bar. Private skills remain outside the sandbox and are loaded per role on demand.

### 6. Pure Per-Window In-Memory New Task Draft, Composer UX & v1 Surface Gates

- Clicking "New Task" opens a pure in-memory Draft (`activeSessionId: undefined`, zero SQLite row or sidebar entry until the first message is sent). Switching to another session preserves Draft text and selected Expert in memory; returning via top unified button, project `+`, or Temporary updates the target scope accordingly. Quitting the app discards unsent Drafts.
- Composer UX surfaces Expert summoning, file upload, and Plan/Goal task selection via the bottom-left `+` drop-up menu (keyboard/ARIA accessible), renders the selected Expert as a compact avatar + ≤ 5-char chip (collapsing to avatar-only at `<= 560px`) with a portaled `<ExpertHoverCard />`, pins `/plan` and `/goal` as atomic row-1 col-1 leading chips, and exposes exactly 5 core `/` commands (`/plan`, `/goal`, `/new`, `/compact`, `/fast`).
- Schema v40 -> v41 Epoch 2 migration creates a pre-migration DB backup, preserves all chat history and historical tasks, archives active legacy Plan/Goal/`mode_runs`, resets `task_kind = 'none'`, invalidates pending approvals / Goal timers / `turn_queue.start_goal`, and normalizes legacy session modes and `defaultMode` to `agent | ptc`.
- In v1, Session Experts are gated off on headless remote hosts, `remote-project:` workspaces, and scheduled tasks (`reusable_session` filters `expert_plugin_id IS NULL`). The LAN WebUI showed Expert sessions read-only until it could answer their confirmations; it now offers the same messages and decisions as Desktop to a device with the role for them ([unified control](racp-unified-control.md)).

## Alternatives Considered and Trade-offs

### 1. In-Plugin Multi-Version `versions` Map vs. Host-Managed Backup Package Pool

- **Rejected alternative:** Keep a single version per plugin manifest and have Host Core snapshot/copy full plugin packages into a private version archive whenever a plugin upgrades so historical sessions can still run older versions.
- **Why rejected:** Copying whole plugin trees (including bundled dependencies and native/stdio MCP binaries) duplicates storage on disk, complicates plugin uninstall/security patching (vulnerabilities in cached copies linger after an author pushes a fix), and creates opaque lifecycle drift between the Plugins manager and hidden archives.
- **Trade-off accepted:** Authors explicitly choose between smooth upgrades (replace `latest` only, keeping package size small while older sessions lazily upgrade on next send) and breaking upgrades (retain prior entries in `versions`). Historical sessions stay readable even if a plugin is disabled or removed, failing closed with `EXPERT_UNAVAILABLE` instead of silently mutating behavior.

### 2. Exclusive Host Task Slot vs. Overloading `sessions.mode` or Concurrent Plan + Goal

- **Rejected alternatives:**
  1. Keep `plan` and `goal` as values inside `sessions.mode`.
  2. Allow Plan and Goal to run simultaneously in the same session.
- **Why rejected:** Overloading `sessions.mode` made `PTC + Plan`, `PTC + Goal`, and `Expert + Plan/Goal` mutually impossible. Allowing concurrent Plan and Goal inside one session would create conflicting tool policies (`ToolPolicy::Contract` read-only plan authoring vs. autonomous Goal execution), ambiguous approval/pause state, and tangled recovery semantics on restart.
- **Trade-off accepted:** Separating `base_mode` (`agent | ptc`) from a single exclusive `task_kind` (`none | plan | goal`) gives full orthogonality with Base Modes and Experts while keeping transaction, crash-recovery, and UI semantics unambiguous (`TASK_SLOT_OCCUPIED` until the active task completes or terminates).

### 3. Retiring `~/.pi/modes/` and `Settings -> Modes` vs. Keeping Dual Mode Systems

- **Rejected alternative:** Preserve mutable `~/.pi/modes/` overrides and `Settings -> Modes` alongside plugin-contributed Session Experts.
- **Why rejected:** Maintaining two parallel customization mechanisms (unversioned local markdown overrides + versioned plugin Experts) splits documentation, confuses prompt precedence, lacks permission/sandbox governance, and breaks reproducibility when sharing workflows across machines.
- **Trade-off accepted:** Retire `~/.pi/modes/` and `Settings -> Modes` cleanly in Epoch 2, keep legacy write IPC channels registered to fail closed with structured `MODES_RETIRED`, and migrate legacy `sessions.mode` / `defaultMode` values to `agent | ptc` with an automatic pre-migration v40 SQLite backup so users can roll back safely.

### 4. Pure In-Memory New Task Draft vs. Eager SQLite Placeholder Sessions

- **Rejected alternative:** Continue inserting an empty session row into SQLite immediately on clicking "New Task" and clean up empty rows later.
- **Why rejected:** Eager rows cluttered the sidebar, forced premature locking/mutation of Expert bindings before the user finished composing, and left orphan rows on quit or project switch.
- **Trade-off accepted:** Keep unsent drafts strictly in window memory (`activeSessionId: undefined`), persisting the session and permanently locking its `(pluginId, expertId, boundVersion)` binding atomically only on first send. Unsent drafts are intentionally discarded on app quit.

## Consequences

- Users can freely combine `Agent`/`PTC`, `Plan`/`Goal`, and plugin-provided Session Experts without mode collisions.
- Plugin authors can ship non-breaking Expert upgrades cleanly (replacing `latest` to shrink package size) or retain older entries in `versions` for breaking upgrades so historical sessions never break.
- Older app versions refuse schema v41 and roll back cleanly via the automatic v40 backup created prior to migration.
