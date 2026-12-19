# Session Experts (Plugin Development Contract)

> Directory: `docs/spec/07-plugins`
> Related ADR: [Session Experts, Orthogonal Base Modes, and Exclusive Host Task Slots](../../adr/session-experts-and-task-slots.md)

A **Session Expert** is a session-scoped professional runtime environment contributed by a plugin. Unlike the retired `~/.pi/modes/` files, Experts are orthogonal to Base Mode (`agent` | `ptc`) and Host Tasks (`plan` | `goal`), support multi-version coexistence inside a single plugin package, and run inside the isolated plugin host process with controlled per-session state.

---

## 1. Multi-Version Manifest Schema (`contributes.experts`)

Declare Experts under `contributes.experts` in `plugin.json`:

```json
{
  "id": "acme.rust-suite",
  "name": "Acme Rust Suite",
  "version": "2.0.0",
  "main": "index.mjs",
  "contributes": {
    "experts": [
      {
        "id": "rust-reviewer",
        "label": "Rust Reviewer",
        "description": "Strict Rust safety and performance reviewer",
        "avatar": "assets/rust-reviewer.svg",
        "latest": "2.0.0",
        "versions": {
          "1.0.0": {
            "entry": "experts/reviewer-v1.mjs",
            "promptFile": "experts/v1/prompt.md",
            "privateTools": [
              { "name": "lint_check", "description": "Run v1 lint rules", "risk": "low" }
            ],
            "roles": {
              "main": { "tools": ["lint_check"] }
            }
          },
          "2.0.0": {
            "entry": "experts/reviewer-v2.mjs",
            "promptFile": "experts/v2/prompt.md",
            "baseModes": {
              "allowed": ["agent", "ptc"],
              "preferred": "ptc"
            },
            "skills": ["skills/unsafe-audit.md"],
            "privateTools": [
              {
                "name": "lint_check",
                "description": "Run strict Clippy + safety rules",
                "risk": "low",
                "planSafeActions": ["check"]
              },
              {
                "name": "deep_audit",
                "description": "Inspect unsafe FFI boundaries",
                "risk": "medium"
              }
            ],
            "privateMcpServers": [
              {
                "id": "cargo-analyzer",
                "transport": "stdio",
                "command": "node",
                "args": ["servers/cargo-mcp.mjs"]
              }
            ],
            "subagents": {
              "inheritGlobal": false,
              "local": [
                {
                  "name": "auditor",
                  "description": "Audits unsafe Rust blocks",
                  "promptFile": "experts/v2/auditor.md",
                  "builtinTools": ["Read", "Grep", "Glob"],
                  "tools": ["deep_audit"],
                  "skills": ["skills/unsafe-audit.md"]
                }
              ]
            },
            "roles": {
              "main": {
                "tools": ["lint_check"],
                "mcp": ["cargo-analyzer"],
                "skills": ["skills/unsafe-audit.md"]
              },
              "auditor": {
                "tools": ["deep_audit"],
                "skills": ["skills/unsafe-audit.md"]
              }
            },
            "checks": [
              {
                "id": "verify-tests",
                "appliesTo": ["delivery", "planDraft", "goalStage"],
                "required": true,
                "timeoutMs": 30000
              }
            ]
          }
        }
      }
    ]
  }
}
```

### Versioning Policy (No Separate Backup Pool)

- **New sessions** can only choose an enabled plugin's `latest` version. Historical versions are never exposed in the New Task Draft picker.
- **Smooth (non-breaking) upgrade**: Remove the old key from `versions` and publish only the new `latest` version to keep package size small. Historical sessions bound to the old version automatically upgrade to `latest` (and update their persisted `boundVersion` lazily only when the user actually sends a new message).
- **Breaking upgrade**: Keep the previous version entry under `versions` alongside the new `latest`. Historical sessions bound to the old version continue using it without disruption, while new sessions bind to `latest`.
- **Disabled / uninstalled plugin or removed Expert**: Existing sessions stay readable in chat history, display an explicit unavailability banner, and block sending new turns until the plugin is re-enabled or reinstalled.

### Expert Avatar (`avatar`)

- Optional relative path inside the plugin package pointing to an image asset (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, or `.svg`, at most `256 KiB`).
- Remote URLs, absolute paths, parent-directory traversal (`..`), and SVGs containing `<script>` / inline event handlers are rejected at validation and host-load boundaries.
- Electron Main converts valid avatars to safe `data:<mime>;base64,...` URIs for the composer `+` menu, toolbar chip, and hover Expert card. Omitted or unreadable avatars gracefully fall back to a monogram badge.

---

## 2. Explicit Per-Role Private Capabilities & PTC Rules

All three private capability families (`privateTools`, `privateMcpServers`, `skills`) are **denied by default** and must be granted explicitly per role via `roles.main` and `roles.<subagentName>` (or via `tools` / `mcp` / `skills` on a local subagent spec, which merges into `roles.<subagentName>`):

- Undeclared roles cannot discover or invoke private tools, private MCP servers, or private skills.
- In **`PTC` mode**, granted private tools and private MCP tools are projected into the QuickJS sandbox (`tools.*` via `ToolSearch`) with instance-generation `ptcBinding` validation. Experts never expand the model's direct tool bar in `PTC` mode.
- Private **skills** stay outside the QuickJS sandbox and are loaded per role on demand.

---

## 3. Expert Entry Module API (`@pi-desktop/plugin-sdk`)

Export an `ExpertModule` (typed via `defineExpert` from `@pi-desktop/plugin-sdk`) from your version's `entry` file:

```ts
import { defineExpert } from "@pi-desktop/plugin-sdk";

export default defineExpert({
  async onActivate(ctx) {
    await ctx.state.set("initializedAt", Date.now());
  },

  async onDeactivate(_ctx) {
    // Release any local in-memory handles; instance auto-releases after 5m idle.
  },

  tools: {
    async lint_check(args, ctx) {
      const target = String(args.target ?? ".");
      const content = await ctx.readWorkspaceFile?.(target);
      return { target, bytes: content?.length ?? 0 };
    },
  },

  checks: {
    async "verify-tests"(input, ctx) {
      // Resume after user responded to a confirmation card:
      if (input.confirmationReply?.actionId === "accept_anyway") {
        return { action: "accept", summary: "User accepted current output." };
      }

      if (input.surface === "delivery" && !input.candidate.assistantText?.includes("PASS")) {
        return {
          action: "revise",
          reason: "missing_verification_evidence",
          message: "Run the test suite and include PASS verification evidence before finishing.",
        };
      }
      return { action: "accept" };
    },
  },
});
```

### Controlled Per-Session State (`ctx.state`)

- Persisted by Host Core under `<dataDir>/session-experts/<sessionId>/state/`.
- API: `get(key)`, `set(key, value)`, `delete(key)`, `list()`, `readFile(name)`, `writeFile(name, content)`, `deleteFile(name)`.
- Total size cap per session: **10 MiB**. File paths must remain relative inside `state/` (path traversal is rejected).
- **Never store secrets or credentials** in `ctx.state`; credentials remain owned by Host Core.
- Forking a session copies `state/` completely into the forked session; hard-deleting a session deletes its `state/` directory.

---

## 4. `beforeTurnFinish` & Declarative `requestConfirmation`

Checks execute at the Host commit boundary for each declared surface (`delivery`, `planDraft`, `goalStage`) within the **same `turnId`**:

| Decision | Effect |
| --- | --- |
| `{ action: "accept", summary?, evidence? }` | Allows the commit to proceed. |
| `{ action: "revise", message, reason?, evidence? }` | Injects hidden Expert-attributed feedback (no fake user bubble) and triggers another model pass inside the same `turnId`. |
| `{ action: "requestConfirmation", confirmation }` | Persists a business confirmation card (`title`, `summary`, optional `previewFilePath`, `actions[]` with stable `id` & optional `allowNote`) and pauses the check until the user selects an action, then re-invokes the check with `input.confirmationReply`. |
| `{ action: "blocked", reason, details? }` | Fails the commit with `EXPERT_CHECK_BLOCKED` and surfaces the reason. |

### Safety Invariants

- Experts cannot call `startTurn`, mutate Goal state, or read Host credentials from `beforeTurnFinish`.
- Normal revision counts are controlled by the Expert plugin. Every multiple of **256** consecutive revisions in one turn triggers a Host `revision_loop_guard` confirmation card so a buggy plugin cannot loop unattended forever.
- While a confirmation card is pending, user Steer is blocked (`EXPERT_CONFIRMATION_PENDING`).
- Accepted user Steer cancels any in-flight automatic check so fresh user intent wins immediately.
- User Stop (Abort) has absolute priority and cancels pending confirmations and in-flight checks.
- On app restart, any unfinished confirmation card is marked `interrupted` (grayed out and non-clickable).
