# PI-Desktop Spec

> Frozen baseline: `0.4.20` · current app line: `0.14.x`
> Updated: `2026-10-02`
> Language: **English-first**
> Stack: Electron + **Rust host core** + pi Agent Harness + user-installable plugins

The baseline is a frozen decision artifact, not a complete list of every
feature in the current app. The current implementation adds orthogonal Base
Modes (`agent` | `ptc`), multi-version plugin Session Experts, exclusive Host
Task Slots (`none` | `plan` | `goal`, including staged Goal runs), standalone
MCP/Skills/Subagents, plugin marketplace and launcher flows, session import,
scheduled tasks, next-turn composer configuration, and host-owned session
collaboration messages. The host wire protocol is v11; storage schema is
[v46](03-runtime/04-data-storage.md).

## Quick entry

| Doc | Description |
|---|---|
| [NAV.md](NAV.md) | One-page full navigation |
| [00-baseline.md](00-baseline.md) | Frozen baseline |
| [08-meta/decisions-log.md](08-meta/decisions-log.md) | Frozen detail decisions |
| [01-product/00-overview.md](01-product/00-overview.md) | Overview |
| [01-product/01-product-scope.md](01-product/01-product-scope.md) | Current product scope and operating modes |
| [02-architecture/01-architecture.md](02-architecture/01-architecture.md) | Architecture |
| [02-architecture/05-remote-agent-control.md](02-architecture/05-remote-agent-control.md) | Remote Agent Host and Gateway target |
| [03-runtime/05-host-core-rust.md](03-runtime/05-host-core-rust.md) | Rust host core |
| [03-runtime/19-remote-agent-control-protocol.md](03-runtime/19-remote-agent-control-protocol.md) | Remote control protocol |
| [05-security/02-remote-control-security.md](05-security/02-remote-control-security.md) | Remote control security |
| [04-ux/02-i18n-english-first.md](04-ux/02-i18n-english-first.md) | i18n policy |
| [04-ux/07-ui-design-system.md](04-ux/07-ui-design-system.md) | Design system (tokens, motion, density) |
| [04-ux/01-ui-ia.md](04-ux/01-ui-ia.md) | Shipped shell and destination map |
| [../project/plan-mode-implementation-plan.md](../project/plan-mode-implementation-plan.md) | Plan operating-state implementation plan |
| [07-plugins/01-plugin-system.md](07-plugins/01-plugin-system.md) | Plugin system |
| [06-delivery/03-ai-development-workflow.md](06-delivery/03-ai-development-workflow.md) | AI dev workflow rules |
| [06-delivery/04-e2e-test-plan.md](06-delivery/04-e2e-test-plan.md) | E2E test plan & scenarios |
| [06-delivery/05-change-checklist.md](06-delivery/05-change-checklist.md) | Change checklist |
| [../guide/session-experts.md](../guide/session-experts.md) | Base Modes, exclusive task slots, and Session Experts |
| [07-plugins/19-session-experts.md](07-plugins/19-session-experts.md) | Session Expert plugin contract |
| [../adr/session-experts-and-task-slots.md](../adr/session-experts-and-task-slots.md) | Epoch 2 runtime model decision |
| [../adr/session-artifacts.md](../adr/session-artifacts.md) | Session-owned file versions and managed command outputs |
| [../adr/remove-answer-revisions.md](../adr/remove-answer-revisions.md) | Answer-version removal and destructive resend confirmations |

## Directory map

```text
docs/spec/
├── 00-baseline.md
├── 01-product/
├── 02-architecture/
├── 03-runtime/
├── 04-ux/
├── 05-security/
├── 06-delivery/
├── 07-plugins/
└── 08-meta/
```

## Reading paths

### Product
1. `00-baseline.md`
2. `01-product/00-overview.md`
3. `01-product/01-product-scope.md`
4. `06-delivery/01-mvp-milestones.md`

### Implementation
1. `00-baseline.md`
2. `02-architecture/01-architecture.md`
3. `02-architecture/05-remote-agent-control.md` when implementing remote control
4. `03-runtime/05-host-core-rust.md`
5. `03-runtime/02-agent-runtime.md`
6. `03-runtime/01-ipc-protocol.md`
7. `03-runtime/19-remote-agent-control-protocol.md` when implementing remote control
8. `03-runtime/11-provider-model-system.md`
9. `07-plugins/01-plugin-system.md`

### Plugin authors
1. [`../plugin-development.md`](../plugin-development.md)
2. `07-plugins/01-plugin-system.md`
3. `07-plugins/02-plugin-manifest-schema.md`
4. `07-plugins/03-plugin-api.md`
5. `07-plugins/10-plugin-devex.md`
6. `examples/plugins/hello`

## Frozen decisions (short)

1. Electron shell
2. English-first product/docs
3. Rust host backend core
4. pi agent engine in Node sidecar
5. Host RPC = stdio JSON-RPC NDJSON
6. SQLite owned by Rust only
7. Default base mode = `agent`; orthogonal base modes = `agent` | `ptc`.
   Agent and [PTC](../adr/ptc-mode.md) share the Agent tool policy; PTC routes
   ordinary tasks through scripts. Plan and Goal occupy the exclusive Host Task
   Slot (`none` | `plan` | `goal`), orthogonal to Base Mode and plugin-provided
   [Session Experts](07-plugins/19-session-experts.md). Plan negotiates approval
   under the contract policy; Goal starts a user-selected staged run governed by
   its current stage. Custom `~/.pi/modes/` files are retired (`MODES_RETIRED`).
8. SubmitPlan writes exact Markdown bytes to a host-owned `.pi/plan/*.md`
   artifact; title/question stay structured in `plan_approvals`, approval checks
   the on-disk SHA-256 (`PLAN_FILE_MODIFIED`), supports exiting while keeping
   the file (`task.exitPlan`, `PLAN_EXITED_KEEP_FILE`), is approve/reject only,
   and expires after 30 absolute minutes with `PLAN_APPROVAL_TIMEOUT`.
9. Protocol v11 and storage schema v46 (including the Epoch 2 upgrade) are
   authoritative for orthogonal `base_mode`, multi-version Session Experts,
   `session_expert_kv`, `expert_confirmations`, exclusive `task_kind` slots,
   Plan/Goal checkpoints, `plan_approvals` execution fields, startup
   interruption, shell identity, host-owned session collaboration, turn-queue
   steering, and session artifact history. v11 withdraws the A2A method domain
   added in v10.
10. Local permission approvals have no automatic deadline; Bash timeout 60s by
    default
11. Local user-installable plugins (market later)
12. Tag releases = macOS arm64 and Intel x64, Windows x64, and Linux x64 and arm64 (D126/D285, D638/ADR 0318)
13. Universal provider/model coverage (native + OpenAI-compatible + custom)
