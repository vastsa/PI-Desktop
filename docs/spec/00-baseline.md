# PI-Desktop Baseline Freeze

> [Session-owned Plan approval permissions](../adr/plan-approval-session-permission.md)
> makes the Plan/legacy Goal approval default follow the owning Session's effective
> permission. Device-wide approval history no longer overrides that Session.

> [Pasted directory references](../adr/composer-pasted-directory-references.md) add
> folder cards and lazy dir prompt context without copying trees or granting access.
> [Pasted local file references](../adr/composer-local-file-references.md) extend
> native clipboard paste to live file paths and byte sizes, with metadata-only
> dispatch and unchanged tool permissions.


- Baseline Version: `0.4.22`
- Date: `2026-10-08`
- Status: `Frozen for implementation details (indefinite local permission approvals + Plan checkpoint artifact + approval/execution startup fence + protocol v11 + schema v16 + host-owned plugin session import/read/update/delete P0/P1 + selectable shell catalog + icon-free composer prompt row + turn-boundary context checkpoint compaction + session-scoped work panel + edge-specific work-panel/chat resize ownership + models.dev chat model catalog + provider/runtime safety + M5 hardening + settings IA + project archive + sidebar organization + app update delivery + three-platform release + Extensions page density and theme-readable actions + custom global UI font + ChatGPT-style logical project groups + categorized plugin providers in Add Service)`
- Language policy: **English-first**
- Backend policy: **Rust host core + pi agent sidecar**

> Version history: `0.3.4` froze provider/runtime-safety decisions
> (D001–D033). `0.4.0` absorbs the Codex visual-parity decision series
> (D034+, gold source = decisions-log §D) and the M5 hardening decisions
> (D078–D083: signing lanes, brand icon, supervision, renderer sandbox,
> log channels, window state). `0.4.1` freezes the compact four-destination
> settings directory from D090 / ADR 0013. `0.4.2` replaces the frozen 720px
> settings content cap with the window-responsive D092 / ADR 0015 layout.
> `0.4.3` adopts retained multi-project sidebar tabs, non-destructive
> project/session organization, and session-rooted tool isolation through
> D093 / ADR 0016. `0.4.4` removes the passive composer context rail through
> D095. `0.4.5` freezes end-to-end thinking levels and provider presets through
> D096/D102 and ADR 0018. `0.4.6` supersedes D020's blanket deferral with the
> packaged application update modes in D120 / ADR 0022 while preserving D010.
> `0.4.7` lifts D010's macOS-only release scope through D126: tag builds
> publish installers and electron-updater feeds for macOS arm64, Windows x64,
> and Linux x64 and arm64.
> D285 adds a native macOS Intel x64 tag lane alongside the arm64 lane; both
> macOS architectures publish DMG/ZIP artifacts from their matching runners.
> `0.4.8` moves the durable Projects index out of the home sidebar and into
> Settings as the fifth **Project archive** destination through D133 / ADR 0026.
> `0.4.9` made the pinned pi-ai catalog authoritative for known-model metadata
> and removed desktop-owned model parameter overrides through D136 / ADR 0027.
> ADR 0133 / D266 and ADR 0134 describe the historical models.dev source.
> [Pi 0.99.1 authority](../adr/pi-ai-core-0991-authority.md) supersedes that
> source with account-scoped Pi Models, preserving explicit Desktop bindings.
> `0.4.20` restores models.dev as the published chat-model metadata authority
> through ADR `models-dev-catalog-authority`: the bundled snapshot supplies
> limits and capabilities, with selected official publishers preferred and
> safe unanimous third-party matches as fallback. Pi remains the OAuth,
> transport and typed non-chat operation layer; it no longer supplies sibling
> chat-model limits.
> `0.4.21` removes the standalone Settings Import destination. Model, skill,
> and MCP scans live inside their owning settings pages, while session import
> remains available to plugins through the existing plugin API (D645 / ADR
> 0319).
> `0.4.22` adds plugin-declared providers to Settings → Models → Add Service
> (D650 / ADR 0322). The chooser shows names under their custom categories and
> reveals one-sentence introductions on hover or keyboard focus. Provider count
> is not capped per plugin. Empty model declarations discover models only after
> the user saves a key; the Host reuses existing rows and secret storage.
> `0.4.10` replaces destructive work-panel clearing on conversation switches
> with runtime session-scoped contexts through D142 / ADR 0028.
> `0.4.11` adopts turn-boundary model-context checkpoint compaction through
> D158 / ADR 0030 while preserving the complete visible transcript. The
> context-recovery amendment in ADR 0049 adds a durable retained-tail
> fallback for automatic compaction failures. D200 / ADR 0061 derives the
> budgets from the model window instead of settings and removes the compaction
> settings. D203 / ADR 0064 then rebuilds the mechanism to match Codex:
> compaction is inline only, a checkpoint carries the summary plus the latest
> active user message only while a turn continues; completed turns
> carry no naked historical user messages. The model-facing `new_context` tool
> and two budget reminders are
> back, each compaction adds a transcript row and one warning, and a
> no-summary rollover family exists behind an internal switch. The later
> [global strategy decision](../adr/global-context-strategies.md) supersedes
> the lack of a selector and the creation of recovery checkpoints on failure.
> `0.4.12` standardizes home and thread-docked composer prompt rows without a
> leading brand mark through D160 / ADR 0031 while preserving shell branding
> elsewhere.
> `0.4.13` replaces the Chat operating profile with the Plan operating state
> through D188 / ADR 0052. Plan is the same pi Agent in planning state, keeps
> permission-mode selection, exposes Bash subject to that policy, denies
> Write/Edit/plugin tools, and submits structured plans through a separate
> host-owned approval transition. The host protocol is v7 and storage schema
> v8; persisted Chat values migrate to Plan while Agent remains the default.
> `0.4.14` replaces that proposal with immutable host-written Markdown
> checkpoints under `<workspaceRoot>/.pi/plan/*.md` through D189 / ADR 0053.
> SubmitPlan accepts title, Markdown, and question; the Markdown bytes are
> preserved exactly while title/question remain structured approval fields.
> Approval is approve/reject only with explicit permission selection defaulting
> to Ask, and opens the artifact for review. Pending, queued, and running work
> is interrupted by the startup process fence without replay, while an
> already-approved session remains Agent. ADR 0054 adds the selectable shell
> catalog while retaining the Bash protocol name. The host protocol is v9 and
> storage schema is v10.
> `0.4.15` amends the D169 Extensions presentation through D196 / ADR 0058:
> the four-card numeric overview band is removed, and shared button surfaces
> use semantic theme tokens so primary and secondary actions remain visible in
> dark and light themes. No host protocol or storage schema changes.
> `0.4.16` adds a user-selectable global UI font through D232 / ADR 0083: the
> Settings Appearance card gains a searchable Font picker; the selection
> persists as `AppSettings.fontFamily` and overrides `--font-sans`. Four
> open-licensed (SIL OFL 1.1) families — Geist, Inter, Noto Sans SC, and
> LXGW WenKai — shipped locally with license texts, and installed system
> families are enumerated by Electron main through the additive allowlisted
> channel `pi-desktop/app/systemFonts`. D598 / ADR 0298 later removed the
> bundled families: the app ships no font, the picker offers System default
> plus installed system families, and every stack ends in the system-only CJK
> fallback tier. No host protocol or storage schema changes.
> `0.4.17` replaces the renderer-owned multi-folder tab projection with
> ChatGPT-style host-owned logical project groups through ADR 0249. A group
> owns its name, ordered local roots, shared instructions, shared memory, and
> grouped sessions; its first root remains the only visible host workspace.
> The additive group data uses the existing `kv` extension boundary, so the
> storage schema and host protocol versions remain unchanged.
> `0.4.18` renames the project overflow action to Edit project and adds
> host-backed adjustment of logical project roots. The editor keeps the Primary
> root fixed, supports adding/removing eligible additional roots, and rejects
> removal of roots that still own chats.
> `0.4.19` removes the automatic deadline from local permission approvals. The
> inline card and host pending state remain open until an explicit decision,
> cancellation, or process shutdown; per-tool execution timeouts remain.

> The current post-baseline amendments add the P0/P1 host-owned plugin session
> API through ADR 0200 / D367, explicit project ids plus host-owned session
> refresh through ADR 0201 / D368, and the opt-in local MCP control plane
> through ADR 0203 / D370 (catalog and bind tightened by D372). Protocol v11 remains unchanged; schema v16 adds the host-owned session collaboration ledger
> (D409 / ADR 0239) on top of schema v15. Schema v15 adds the Host-owned turn queue
> (D386 / ADR 0213) on top of schema v14, which added the
> plugin origin sidecar and soft-delete marker. Session mutation, arbitrary
> re-binding, provider/model binding, batch-delete, and tag operations remain
> deferred; an explicit `projectId` is the limited project-binding exception
> for imported sessions. The local control plane is loopback-only and does not
> reopen the deferred remote Gateway / WebUI scope. ADR 0205 / D373 defines the
> remote Agent Host, Gateway, and multi-binding control-plane target for a
> future post-MVP milestone; D374 amends that target to one normative
> WebSocket binding, a headless Agent Host module, and the full local
> approval vocabulary, and D375 schedules the SSH-tunnel remote Host first
> while Gateway and browser access stay unscheduled. None of them changes the
> current exclusion.

## Frozen Decisions

1. Product name: **PI-Desktop**
2. Desktop shell: **Electron**
3. UI: **React + TypeScript + Vite + Tailwind**
4. UI language default: **English**
5. Docs / issues / commits language: **English primary**
6. Agent engine: **pi (`pi-ai` + `pi-agent-core`)**
7. Backend host core: **Rust**
8. Agent loop location: **Node/TypeScript pi sidecar** (not renderer)
9. Electron main role: **thin orchestrator**
10. Bridge: **preload IPC only for renderer**
11. Host services transport: **Rust sidecar + stdio JSON-RPC (NDJSON)**
12. Storage ownership: **Rust host-core owns SQLite exclusively**
13. MVP domain: **local coding agent**
14. Default mode: **Agent**
15. Product operating selector: **Agent | Plan**; the internal `page = "chat"`
    value remains a conversation-surface implementation detail, not an
    operating mode
16. Agent tools: **Read / Glob / Grep / Write / Edit / Bash**
17. Local permission approvals: **no automatic deadline; explicit decision or cancellation required**
18. Session grant scope: **by toolName**
19. `~/.pi` one-shot auto-import: **not in MVP**. ADR 0254 adds read-only
    native-session discovery and explicit continuation against the canonical Pi
    v3 JSONL; it does not silently import or copy sessions into Desktop storage.
20. Not in MVP: **Gateway / remote WebUI control**; local loopback MCP control
    is the post-baseline, opt-in exception recorded by D370
21. Extension model: **user-installable plugin system**
22. Plugin first phase: **commands / panel / agentTools / skills**
23. Plugin runtime target: **separate process**; M4 may use host-managed sandboxed runtime
24. Plugin market: **protocol defined, implementation postponed**
25. Plugin package format: **`.piplug` (zip)**
26. Plugin trust first step: **sha256 checksum; signature later**
27. First release platform: **macOS arm64 only** — lifted in `0.4.7`/D126;
    tag builds now publish native macOS arm64 and Intel x64, Windows x64, and
    Linux x64 and arm64 AppImage, deb, and rpm artifacts
28. TS schema library: **typebox**
29. i18n library: **i18next**
30. Bash: **non-interactive, streamed, and resolved from the selectable shell
    catalog; default timeout 60s with a bounded override**
31. Onboarding: **inline checklist**
32. Observability MVP: **local logs only**
33. Error model: **shared AppError code registry**
34. Provider coverage: **universal via pi-ai native + OpenAI-compatible + custom**
35. Model policy: **no closed allowlist; models.dev chat metadata, live account IDs, generic unknown IDs, and free-form model IDs**
36. Provider storage: **Rust SQLite configs + OS secret store references**
37. Secrets backend: **safeStorage primary + encrypted file fallback**
38. Workspace ignore: **denylist + defaults + `.pi-desktopignore`**
39. Tool result limits: **per-tool budgets (128KB / 4000 lines search, 96KB / 4000 lines shell); `truncated` only when a result is cut short**
40. Settings directory: **Appearance / Conversation / Shortcuts / Voice / Behavior / Models / Instructions / Skills / MCP / Subagents / Project archive / System / Cloud sync / Remote Hosts / Info** — one destination owns one subject (D684);
    external model, skill, and MCP scans live in their owning pages; session
    import is plugin-owned;
    the project archive owns durable project discovery, archive, restore, and
    reopen workflows;
    plugin management remains the app shell's independent **Plugins** destination
41. Sidebar organization: **retained logical project groups with host-owned
    ordered local roots and renderer-local project/session pin, archive,
    collapse, and sort metadata**. Optional idle-session archiving (Off by
    default, 7/14/30 days) uses the same reversible sidebar archive flag;
    it never deletes conversations or changes transcripts.
42. Project activation: **one visible host workspace via existing
    `project.set`; group sessions and context default to the primary root,
    while explicit absolute paths under registered group roots use host
    canonical containment. A local path can be primary in one project group
    and additional in multiple groups. Group context prefers the primary
    owner and retains sole secondary membership for compatibility**
43. Context management: **one global strategy in Settings → Conversation.
    The internal pi-desktop default retains only the active user request with
    the summary; Codex-style retains budgeted recent user text before it.
    Trusted strategies propose request projections. The host protects tool
    exchanges and active work, validates budgets and persists checkpoints.
    Failure stops the request; historical recovery windows remain readable.**
44. Plan tools and policy: **Read / Glob / Grep / BrowserPreview / Bash plus
    `EnterPlanMode` and `SubmitPlan`; Write/Edit/plugin and
    unknown tools are denied. Bash follows `ask`, `accept-edits`, or `auto`, so
    Plan is planning intent, not a strict read-only security profile.**
45. Plan checkpoint: **`SubmitPlan(title, markdown, question)` causes host-core
    to preserve the exact Markdown bytes in a new unique
    `<workspaceRoot>/.pi/plan/*.md` artifact, while title/question remain
    structured fields in the existing `plan_approvals` row. The row records the
    artifact path/hash/size and execution fields. Approve/reject are the only
    actions; approval explicitly selects `ask`, `accept-edits`, or `auto` with
    the Session's effective permission as the UI default (Ask when unavailable),
    opens the artifact for review, and expires after 30
    absolute minutes with `PLAN_APPROVAL_TIMEOUT`.**
46. Plan recovery and shells: **a startup transaction marks prior pending,
    queued, and running Plan work interrupted before serving RPC, with no
    replay; an already-approved interrupted execution leaves the session Agent.
    Generic configuration is idle-only and each session has one running turn.
    The renderer stages mode and permission changes until the Host reports idle.
    Desktop-owned model selection can save during an admitted turn and apply at
    the next normal request under the [request-boundary model switching ADR](../adr/desktop-request-boundary-model-switching.md).
    `defaultCommandShell` selects the platform catalog entry; unavailable
    persisted choices fall back to the first available platform shell, each
    turn pins effective ID/dialect, and host rejects stale identity before
    streaming output under the 60-second default timeout.**

## Source of Truth

- Spec index: `docs/spec/README.md`
- Navigation: `docs/spec/NAV.md`
- Decisions log: `docs/spec/08-meta/decisions-log.md`
- ADRs: `docs/adr/`
- Example plugin: `examples/plugins/hello`

## Delivery Status

**M6 — Plan** was implemented and accepted on 2026-08-05 against these frozen
details:

1. shared Plan/session/shell contracts and protocol v10
2. schema v10 migration, immutable plan artifacts, and the `plan_approvals`
   execution fields/startup fence
3. Rust-authoritative Plan policy, shell identity, and process cancellation
4. one-Agent SubmitPlan/approval/execution state transitions
5. renderer artifact approval, shell selection, and EN/zh-CN UX
6. focused migration, policy, streaming, timeout, recovery, and rendered
   EN/zh-CN verification

The frozen protocol remains v9 and storage schema remains v10. Future changes
must preserve the automated M6 scenarios E2E-104 through E2E-117 or update the
relevant decision record before changing the contract.
> D623 / ADR 0064 amends the inline automatic compaction trigger to 90% of
> the derived hard budget. The hard limit remains the final provider-request
> guard; no background compaction or storage/protocol change is introduced.
