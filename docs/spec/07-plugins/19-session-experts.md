# 19. Session Experts (Plugin Development Contract)

> Directory: `docs/spec/07-plugins`
> Related ADRs: [Session Experts, Orthogonal Base Modes, and Exclusive Host Task Slots](../../adr/session-experts-and-task-slots.md) · [Expert display localization](../../adr/0354-session-expert-display-localization.md)
> Related specs: [Manifest Schema](02-plugin-manifest-schema.md) · [Permissions Matrix](13-plugin-permissions-matrix.md) · [Data Storage](../03-runtime/04-data-storage.md) · [Host RPC](../03-runtime/06-host-rpc-protocol.md) · [IPC Protocol](../03-runtime/01-ipc-protocol.md) · [Error Codes](../03-runtime/08-error-codes.md) · [Builtin Commands](../04-ux/04-builtin-commands.md)

A **Session Expert** is a session-scoped professional runtime environment contributed by a plugin under `contributes.experts[]` in `manifest.json`. Unlike the retired `~/.pi/modes/` files, Session Experts are orthogonal to Base Mode (`agent` | `ptc`) and the exclusive Host Task Slot (`none` | `plan` | `goal`), support multi-version coexistence inside a single plugin package, and execute inside the isolated plugin host worker process with controlled per-session durable state.

---

## 1. Prerequisites & Permissions

- Declare Experts inside **`manifest.json`** (not `plugin.json`) with `schemaVersion: 1`.
- Include **`"agent.expert"`** (risk: **`high`**) in `manifest.permissions`. Both Rust validation (`crates/host-core/src/plugins/validation/experts.rs`) and Electron Main (`apps/desktop/electron/main/experts/expert-registry.ts`) require `"agent.expert"` before listing or activating any Expert.
- If a version declares `privateMcpServers` using `transport: "http"`, outbound requests and redirects are additionally confined by `manifest.net.domains` (or `net.anyHost`, which still blocks cloud metadata endpoints).

Minimal `manifest.json` skeleton:

```json
{
  "schemaVersion": 1,
  "id": "acme.rust-suite",
  "name": "Acme Rust Suite",
  "version": "2.0.0",
  "main": "main.js",
  "permissions": ["agent.expert"],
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
            "baseModes": { "allowed": ["agent"], "preferred": "agent" },
            "privateTools": [
              { "name": "lint_check", "description": "Run v1 lint rules", "risk": "low" }
            ],
            "roles": { "main": { "tools": ["lint_check"] } }
          },
          "2.0.0": {
            "entry": "experts/reviewer-v2.mjs",
            "promptFile": "experts/v2/prompt.md",
            "baseModes": { "allowed": ["agent", "ptc"], "preferred": "ptc" },
            "skills": ["skills/unsafe-audit.md"],
            "privateTools": [
              {
                "name": "lint_check",
                "description": "Run strict Clippy + safety rules",
                "risk": "low",
                "planSafeActions": ["check"],
                "schema": {
                  "type": "object",
                  "properties": {
                    "action": { "type": "string", "enum": ["check"] },
                    "target": { "type": "string" }
                  },
                  "required": ["action"]
                }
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
                "label": "Cargo Analyzer",
                "transport": "stdio",
                "command": "node",
                "args": ["servers/cargo-mcp.mjs"]
              },
              {
                "id": "audit-api",
                "label": "Audit API",
                "transport": "http",
                "url": "https://audit.example.com/mcp",
                "headers": { "Authorization": { "setting": "auditToken" } }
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
                "mcp": ["cargo-analyzer", "audit-api"],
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

---

## 2. Manifest Schema Reference (`contributes.experts`)

Validation is enforced identically by `@pi-desktop/plugin-sdk` (`packages/plugin-sdk/src/experts.ts`) and Rust host-core (`crates/host-core/src/plugins/validation/experts.rs`).

### 2.1 Identifier Rules & Hard Limits

| Constant | Value / Pattern | Applies to |
| --- | --- | --- |
| `EXPERT_ID_PATTERN` | `/^[a-z][a-z0-9._-]{0,63}$/` | `experts[*].id` |
| `EXPERT_VERSION_PATTERN` | `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` | `experts[*].latest`, keys of `versions` |
| `EXPERT_IDENTIFIER_PATTERN` | `/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/` | `privateTools[*].name`, `privateMcpServers[*].id`, `subagents.local[*].name`, `roles` keys, `checks[*].id` |
| Forbidden keys | `"__proto__"`, `"constructor"`, `"prototype"` | Rejected in every identifier and record-key position |
| `MAX_EXPERTS_PER_PLUGIN` | `16` | Entries in `contributes.experts` |
| `MAX_VERSIONS_PER_EXPERT` | `16` | Entries in `experts[*].versions` |
| `MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION` | `32` | Entries in `versions[*].privateTools` |
| `MAX_PRIVATE_MCP_PER_EXPERT_VERSION` | `8` | Entries in `versions[*].privateMcpServers` |
| `MAX_CHECKS_PER_EXPERT_VERSION` | `16` | Entries in `versions[*].checks` |
| `MAX_SUBAGENTS_PER_EXPERT_VERSION` | `16` | Entries in `versions[*].subagents.local` |
| `EXPERT_AVATAR_MAX_BYTES` | `262144` (256 KiB) | Packaged `avatar` image file |
| `MAX_PROMPT_BYTES` | `262144` (256 KiB) | `promptFile`, skill files, subagent `promptFile` |

Additional constraints:
- All relative paths (`avatar`, `entry`, `promptFile`, `skills[*]`, `subagents.local[*].promptFile`, relative `stdio` `command`) must be non-empty, contain no NUL bytes, have no absolute prefix or URL scheme, contain no `..` segments, and resolve inside the plugin root after `realpath` / symlink canonicalization.
- Duplicate `privateTools` names or collisions after wire normalization (`[^A-Za-z0-9_]` → `_`) are rejected.
- `subagents.local[*].name` cannot be `"main"` (reserved).
- In SDK validation, `roles` keys other than `"main"` must name a declared local subagent, and every grant entry must reference a declared `privateTools` name, `privateMcpServers` id, or `skills` path.

### 2.2 `PluginExpertContrib`

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes | — | Unique Expert id within the plugin (`EXPERT_ID_PATTERN`). |
| `label` | `string` | yes | — | Non-empty display label shown in the `+` menu, toolbar chip, and hover card. |
| `description` | `string` | no | — | Short explanation shown on the hover card and menu tooltip. |
| `i18n` | `Record<string, { label?: string; description?: string }>` | no | — | Display-only translations shared across versions. |
| `avatar` | `string` | no | monogram | Plugin-relative avatar path (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `<= 256 KiB`). |
| `latest` | `string` | yes | — | Version offered to new sessions; must be an own key in `versions`. |
| `versions` | `Record<string, PluginExpertVersionContrib>` | yes | — | 1..16 version definitions. |

The host selects `zh-CN` for `zh`, `zh-CN`, `zh-Hans`, `zh-SG` and their
supported variants, and `en` otherwise. Each missing or blank Expert field
falls back to its untranslated value. The source plugin name follows the
[manifest localization rules](02-plugin-manifest-schema.md#31-localized-labels-i18n).
Changing language refreshes the catalog and active session without changing
the binding, runtime label, prompts or permissions.

### 2.3 `PluginExpertVersionContrib`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `entry` | `string` | — | Plugin-relative JS/MJS module exporting an `ExpertModule`. |
| `prompt` | `string` | — | Inline system prompt appended for sessions bound to this version. |
| `promptFile` | `string` | — | Plugin-relative UTF-8 prompt file (`<= 256 KiB`), joined after `prompt` when both are set. |
| `baseModes` | `{ allowed?: ("agent" \| "ptc")[], preferred?: "agent" \| "ptc" }` | `{ allowed: ["agent", "ptc"] }` | Non-empty subset of allowed base modes; `preferred` must be in `allowed`. |
| `subagents` | `{ inheritGlobal?: boolean, local?: PluginExpertSubagentContrib[] }` | `{ inheritGlobal: true, local: [] }` | Delegation visibility and Expert-local subagent roles. |
| `skills` | `string[]` | `[]` | Plugin-relative skill markdown paths scoped to this version (`<= 256 KiB` each). |
| `privateTools` | `PluginExpertPrivateToolContrib[]` | `[]` | Private agent tools implemented by `entry` (max 32). |
| `privateMcpServers` | `PluginExpertPrivateMcpContrib[]` | `[]` | Private MCP servers connected on demand (max 8). |
| `roles` | `Record<string, PluginExpertRoleGrant>` | omitted | Explicit per-role grants (`tools`, `mcp`, `skills`) for `"main"` and local subagents. |
| `checks` | `PluginExpertCheckContrib[]` | `[]` | Pre-completion checks evaluated at irreversible commit surfaces (max 16). |

### 2.4 `PluginExpertPrivateToolContrib`, `PluginExpertPrivateMcpContrib`, `PluginExpertSubagentContrib`, `PluginExpertCheckContrib`

**`privateTools[*]`**

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Matches `EXPERT_IDENTIFIER_PATTERN`; unique after wire normalization. |
| `description` | `string` | required | Non-empty human- and model-readable tool description. |
| `risk` | `"low" \| "medium" \| "high"` | `"medium"` | Risk level passed to Host `PermissionManager`. |
| `planSafeActions` | `string[]` | omitted | `args.action` enum values allowed while Plan authoring/approval is active (`ToolPolicy::Contract`). |
| `schema` | `Record<string, unknown>` | `{ type: "object", properties: {} }` | JSON Schema describing input parameters. |

**`privateMcpServers[*]`** (aligned with top-level `PluginMcpServerContrib` and validated by `validateMcpServer`)

| Field | Type | Transport | Description |
| --- | --- | --- | --- |
| `id` | `string` | both | Required; matches `EXPERT_IDENTIFIER_PATTERN`, unique per version. |
| `label` | `string` | both | Optional non-empty display label. |
| `transport` | `"stdio" \| "http"` | both | Required transport kind. |
| `command` | `string` | `stdio` | Required; bare executable on `PATH` (`node`, `npx`, `uvx`, ...) or plugin-confined relative path (symlink-checked). Must not contain NUL bytes. |
| `args` | `string[]` | `stdio` | Optional arguments (no NUL bytes). |
| `env` | `Record<string, string \| { setting: string }>` | `stdio` | Literal strings or plugin setting references. |
| `url` | `string` | `http` | Required absolute `http://` or `https://` URL without embedded credentials or NUL bytes. |
| `headers` | `Record<string, string \| { setting: string }>` | `http` | Literal strings or plugin setting references. |

`stdio` entries must not set `url` / `headers`; `http` entries must not set `command` / `args` / `env`.

**`subagents.local[*]`**

| Field | Type | Description |
| --- | --- | --- |
| `name` | `string` | Required role id (`EXPERT_IDENTIFIER_PATTERN`, cannot be `"main"`). |
| `description` | `string` | Required delegation hint shown to the parent agent. |
| `prompt` / `promptFile` | `string` | Optional inline prompt and/or plugin-relative prompt file (`<= 256 KiB`). |
| `builtinTools` | `string[]` | Optional allowlist of built-in tools (e.g. `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash`, `BrowserPreview`). |
| `tools` / `mcp` / `skills` | `string[]` | Optional inline private grants merged with `roles[name]`. |
| `model` / `thinkingLevel` | `string` | Optional preferred model key or reasoning level for the role. |

**`checks[*]`**

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | required | Matches `EXPERT_IDENTIFIER_PATTERN`, matched against `ExpertModule.checks[id]`. |
| `appliesTo` | `("delivery" \| "planDraft" \| "goalStage")[]` | required | Non-empty list of commit surfaces gated by this check. |
| `required` | `boolean` | `true` | When `true`, check execution errors or malformed decisions block completion (`EXPERT_CHECK_BLOCKED` / `EXPERT_CHECK_FAILED`). |
| `timeoutMs` | `number` | `30000` | Per-invocation timeout clamped to `[1_000, 120_000]` ms by Electron Main. |

---

## 3. Multi-Version Policy (No Separate Backup Pool)

- **New sessions** only see each enabled plugin's `latest` version and must bind `boundVersion === latestVersion` (enforced by `validateSessionCreateExpert`).
- **Session binding lock**: Once the first message is sent, `(pluginId, expertId, boundVersion)` is written to `sessions` and permanently locked (`EXPERT_LOCKED`).
- **Breaking upgrade**: Keep the previous version key inside `versions` alongside `latest`. Historical sessions whose `boundVersion` still exists run that exact version unchanged (`status: "exact"`).
- **Smooth (non-breaking) upgrade**: Remove the old key from `versions` and publish only the new `latest`. Historical sessions resolve dynamically to `latest` (`status: "upgraded"`). Read-only browsing never mutates SQLite; `experts.updateBoundVersion` persists the upgraded version lazily **only when the user actually launches a turn**.
- **Unavailable Expert**: If the plugin is uninstalled (`reason: "plugin_uninstalled"`), disabled or inactive in the project (`reason: "plugin_disabled"`), or the Expert id was removed (`reason: "expert_removed"`), historical transcripts remain readable, an unavailability banner links to Plugins management, and sending is blocked with `EXPERT_UNAVAILABLE`.
  Edit-and-resend and regenerate are blocked too. Main resolves the runtime binding before canceling tools or truncating any transcript, even for a stale renderer request.

---

## 4. Expert Avatar Specification (`avatar`)

- **Supported extensions**: `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`.
- **Size limit**: `1..=262144` bytes (256 KiB). Empty and oversized files are rejected.
- **Dual-boundary verification** (enforced in both Rust `plugins/validation/experts.rs` at install/load validation AND Electron `expert-registry.ts` at host load):
  - Path must be plugin-relative, non-traversal, and remain inside the canonical plugin root after symlink resolution.
  - **Raster magic-byte verification**:
    - `.png`: `89 50 4E 47 0D 0A 1A 0A`
    - `.jpg` / `.jpeg`: `FF D8 FF`
    - `.gif`: `GIF87a` or `GIF89a`
    - `.webp`: `RIFF` at offset 0 and `WEBP` at offset 8
  - **SVG active-content rejection**: Must be valid UTF-8 containing `<svg`. Rejects `<script`, `:script`, `foreignobject`, `<iframe`, `<object`, `<embed`, `<animate`, `<set`, `javascript:`, `vbscript:`, `data:text/html`, inline `on*=` event handlers, numeric character entity obfuscation in tags/script patterns, and `href` / `*:href` attributes containing `&#`, `http://`, `https://`, `//`, `javascript:`, `vbscript:`, or `data:text/html`.
- **Delivery & fallback**: Electron Main LRU-caches up to 128 entries keyed by `filePath:mtimeMs:size` and serves validated images as `data:<mime>;base64,...`. If omitted, invalid at load, or failing to decode in `<img>`, `<ExpertAvatar />` falls back cleanly to the uppercase first character of `label`, or `<IconSparkles />` if `label` has no characters.

---

## 5. Private Tools, Private MCP Servers, and Role Grants

### 5.1 Wire Names & PTC Projection

| Capability | Wire name / ID format | PTC binding token |
| --- | --- | --- |
| `privateTools[*]` | `expert_<norm(pluginId)>_<norm(expertId)>_<norm(toolName)>` | `expert:<pluginId>:<expertId>:<version>:<generation>:<toolName>` |
| `privateMcpServers[*]` tool | `expert_mcp_<norm(pluginId)>_<norm(expertId)>_<norm(serverId)>_<norm(toolName)>` | `expert_mcp:<pluginId>:<expertId>:<version>:<generation>:<serverId>:<toolName>` |
| Private `skills[*]` | `expert:<pluginId>:<expertId>:<normalizedRelativePath>` | Never projected into QuickJS sandbox |

`norm(s)` replaces every character matching `[^A-Za-z0-9_]` with `_`, guaranteeing collision-free valid JS identifiers for QuickJS `tools.*` projection.

- In **`PTC` mode**, granted private tools and private MCP tools are projected into the QuickJS sandbox (`tools.*` via `ToolSearch`) with instance-generation `ptcBinding` tokens. Calling with a missing or stale `ptcBinding` fails closed with `TOOL_NOT_FOUND`. Experts never expand the model's direct tool bar in `PTC` mode.
  Plan writing does not expose private tools directly when QuickJS is unavailable, even for plan-safe actions. Approved execution and Goal turns retain the session's Base Mode projection. Goal stage and checkpoint controls remain available.
- In **`Agent` mode**, `ptcBinding` is stripped from the sidecar payload while keeping the live instance warm with `ptcBinding` in Main so `Agent ↔ PTC` switches remain warm without restarting the Expert or its MCP connections.
- Private **skills** stay outside the QuickJS sandbox and are loaded per role on demand via `loadExpertSkillBody(skillId, sessionId, role)`.

### 5.2 Private Tools Routing (`expert_*`)

- All `expert_*` calls route through Host Core **`tools.execute`** (carrying optional `expertRole`, `planSafeActions`, and `ptcBinding`), preserving `PermissionManager` evaluation, `ToolPolicy::Contract` checks, `audit_log` recording, and `AbortSignal` cancellation.
- Effective risk uses the declared `risk` (`low` | `medium` | `high`, default `medium`).
- During Plan authoring/approval (`ToolPolicy::Contract`), an `expert_*` tool is exposed and executable **only** when `planSafeActions` is non-empty and `args.action` matches an entry in `planSafeActions`. Otherwise Host/Main refuses with `PLUGIN_DISABLED_IN_PLAN`.
- Electron Main enforces exact wire-name match (never bare `toolName`), role grant membership (`PERMISSION_DENIED`), and active instance ownership (`EXPERT_UNAVAILABLE`).

### 5.3 Private MCP Servers (`expert_mcp_*`)

Managed by `apps/desktop/electron/main/experts/expert-mcp-manager.ts` with 4 supported connection forms:

1. **Local `stdio` bare executable** on `PATH` (`node`, `npx`, `uvx`, `python3`, ...).
2. **Local `stdio` plugin-confined relative path** (e.g. `./mcp/server.mjs`), symlink-verified via `realpathSync` inside the plugin root.
3. **Local `http` / legacy SSE URL** (`http://127.0.0.1:<port>/mcp`, `http://localhost:<port>/sse`).
4. **Remote `http` / legacy SSE URL** (`https://<allowed-domain>/mcp`), using Streamable HTTP with legacy SSE fallback.

Security and lifecycle guarantees:
- **Egress & redirects**: Every `http` URL and redirect hop is checked against `isMetadataNetHost` (cloud metadata always blocked) and `isNetUrlAllowedWithGrant(url, { domains, anyHost })` from `manifest.net.domains` and `net.anyHost`.
- **Refs**: `env` (`stdio`) and `headers` (`http`) resolve `{ "setting": "<key>" }` from plugin settings; missing settings skip that server cleanly.
- **Risk & Plan mode**: Every `expert_mcp_*` tool is **always `Risk::Medium`** (self-declared risk is ignored) and **always hard-denied in Plan contract mode** (`PLUGIN_DISABLED_IN_PLAN`).
- **Graceful per-server degradation**: If one server fails validation, command confinement, egress check, ref resolution, or connection/discovery, Main records an `expert.mcp.skipped` audit event and warning log and continues connecting the remaining servers.
- **Cleanup**: Session deactivation, instance eviction, plugin unload/disable, abort, or dispose cancels active calls via `McpCallRegistry` and closes every client handle.

### 5.4 Role Grant Rules (`roles`)

Exact behavior in `resolveRoleGrant` (`expert-registry.ts`) and `computeAllowedRolesByServer` (`expert-mcp-manager.ts`):

- **If `roles` is omitted or empty (`Object.keys(roles).length === 0`)**: `"main"` receives all declared `privateTools`, `privateMcpServers`, and `skills` by default.
- **If `roles` is non-empty**: `"main"` receives **only** what is explicitly listed under `roles.main` (no implicit fallback).
- **Local subagents** (`subagents.local[*]`): **Always** require explicit grants — never inherit from `"main"` or defaults. A local subagent receives the union of `roles[name]` and its own inline `tools` / `mcp` / `skills` arrays. Delegated local subagents run inside `scopeDelegateTools` / `assembleExpertSubagentTools` with `filterNonExpertToolNames` stripping all `expert_*` / `expert_mcp_*` tools from inherited tool lists before applying role-scoped grants.
- **Global / workspace subagents**: Controlled by `subagents.inheritGlobal` (default `true`). Global subagents **never** see Expert private tools, private MCP tools, or private skills.

---

## 6. `ExpertModule` Entry API & Runtime Lifecycle

### 6.1 Authoring Options (`defineExpert` or Plain Object)

With `@pi-desktop/plugin-sdk`:

```ts
import { defineExpert } from "@pi-desktop/plugin-sdk";

export default defineExpert({
  async onActivate(ctx) {
    await ctx.state.set("activatedAt", Date.now());
  },

  async onDeactivate(_ctx) {
    // Release any in-memory handles local to the worker.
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
      if (input.confirmationReply?.actionId === "accept_anyway") {
        return { action: "accept", summary: "Accepted by user confirmation." };
      }
      if (input.surface === "delivery" && !input.candidate.assistantText?.includes("PASS")) {
        return {
          action: "revise",
          reason: "missing_verification_evidence",
          message: "Include PASS verification evidence before finishing.",
        };
      }
      return { action: "accept" };
    },
  },
});
```

Without SDK imports (plain ES module default export — used by bundled plugins):

```js
export default {
  async onActivate(ctx) {
    await ctx.state.set("ready", true);
  },
  tools: {
    async sec_quick_check(args, ctx) {
      const scope = String(args?.scope ?? ".");
      await ctx.state.set("lastScope", scope);
      return { ok: true, scope };
    },
  },
};
```

### 6.2 `ExpertRuntimeContext`

| Property / Method | Description |
| --- | --- |
| `sessionId`, `pluginId`, `expertId`, `version` | Read-only binding identity for the active session invocation. |
| `workspacePath` | Local workspace path when the session is bound to a project. |
| `state` | Controlled per-session durable state API (§7). |
| `signal` | Optional `AbortSignal` aborted on turn cancel, Stop, timeout, or plugin eviction. |
| `readWorkspaceFile(relativePath)` | Optional bounded read-only helper (present when `workspacePath` is set): resolves symlinks via `realpathSync`, enforces workspace containment, **refuses reads inside `dataDir`** (`PERMISSION_DENIED`), caps size at **`1 MiB`** (`MAX_WORKSPACE_READ_BYTES`), and returns `undefined` on `ENOENT`. |

### 6.3 Lifecycle, Timeouts & Concurrency

- **Lazy activation**: Browsing history never spawns an Expert instance. Activation runs only on turn launch (or check/tool execution).
- **Per-session mutex**: Activate/deactivate transitions are serialized per session.
- **Timeouts**:
  - `onActivate`: **15 s**
  - `onDeactivate`: **5 s** (best-effort)
  - Idle auto-release: **5 min** (`DEFAULT_EXPERT_IDLE_TIMEOUT_MS = 300_000` ms) once `activeTurnIds` is empty
  - `executeTool`: **60 s**
  - `beforeTurnFinish`: `check.timeoutMs` defaulting to **30 s**, clamped to **`[1_000, 120_000]` ms**
- **Worker concurrency cap**: `MAX_CONCURRENT_EXPERT_CALLS = 16` concurrent Expert calls per plugin worker (`apps/desktop/electron/main/plugin-host-process.mjs`).
- **Plugin eviction**: Disabling/unloading increments `pluginEvictEpoch`, cancels in-flight controllers, drops active `stateToken`s, detaches cached instances, closes private MCP clients, and cancels pending confirmations immediately.

---

## 7. Controlled Per-Session State (`ctx.state`)

`ctx.state` provides 7 async methods scoped strictly to the session and active invocation:

| Method | Signature | Description |
| --- | --- | --- |
| `get` | `get<T = unknown>(key: string): Promise<T \| undefined>` | Read JSON value from `session_expert_kv`. |
| `set` | `set(key: string, value: unknown): Promise<void>` | Persist JSON-serializable value to `session_expert_kv`. |
| `delete` | `delete(key: string): Promise<void>` | Delete key if present (no-op if absent). |
| `list` | `list(): Promise<string[]>` | List all stored keys sorted ascending. |
| `readFile` | `readFile(name: string): Promise<string \| undefined>` | Read flat UTF-8 file under `state/files/<name>`. |
| `writeFile` | `writeFile(name: string, content: string): Promise<void>` | Atomically write flat UTF-8 file under `state/files/<name>`. |
| `deleteFile` | `deleteFile(name: string): Promise<void>` | Delete flat UTF-8 file if present. |

Storage layout and quotas (`crates/host-core/src/session_experts.rs`):
- **KV storage**: SQLite table **`session_expert_kv`** (`PRIMARY KEY (session_id, key)` with `ON DELETE CASCADE`). Legacy `kv.json` files are imported once automatically and removed.
- **File storage**: Flat directory `<dataDir>/session-experts/<sessionId>/state/files/<name>` (atomic temp-write + rename; symlinks rejected).
- **Filename rules**: 1..128 chars; rejects `/`, `\`, NUL, control characters, `.`, `..`, trailing `.` or space, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).
- **Combined quotas**:
  - Total KV + files: **10 MiB** (`MAX_SESSION_STATE_BYTES`)
  - Max keys: **512** (`MAX_SESSION_STATE_KEYS`), max key length **128 chars** (`MAX_SESSION_STATE_KEY_CHARS`)
  - Max files: **256** (`MAX_SESSION_STATE_FILES`)
- **Invocation ownership**: Electron Main mints a per-call random `stateToken` bound to `(pluginId, sessionId)` and revokes it when the call ends or the plugin is evicted. Calls without a valid active `stateToken` fail with `PERMISSION_DENIED`.
- **Fork & delete**: `session.fork` deep-copies both `session_expert_kv` rows and `state/files/` into the target session. Hard-deleting a session or removing its project (`projects.remove`) deletes `<dataDir>/session-experts/<sessionId>/`. There is no age-based expiry sweep.
- **Never store secrets or credentials** in `ctx.state`.

---

## 8. `beforeTurnFinish` & Declarative `requestConfirmation`

### 8.1 Commit Surfaces

Checks run inside `ExpertFinishGate` (`packages/agent-runtime/src/expert-finish-gate.ts`) at three irreversible commit boundaries within the **same `turnId`**:

| Surface | Trigger | Candidate fields populated |
| --- | --- | --- |
| `delivery` | Before final ordinary `agent_end` / `finishTurn`, and at the end of `executeApprovedPlanTurn` | `assistantText`, `candidateDigest` |
| `planDraft` | Inside `SubmitPlan` before `plans.submit` | `planFilePath`, `planMarkdown`, `planTitle`, `candidateDigest` |
| `goalStage` | Inside `CompleteStage` before `modes.completeStage` | `stageSummary`, `stageArtifacts`, `candidateDigest` |

### 8.2 Decision Schema & Fail-Closed Validation

Both Electron Main (`expert-decision-validation.ts`) and Agent Runtime (`expert-finish-gate.ts`) validate every returned decision fail-closed (invalid responses raise `EXPERT_CHECK_FAILED` / block when `required !== false`):

| Decision | Required / Optional fields & limits | Effect |
| --- | --- | --- |
| `accept` | `summary?`, `evidence?` (`<= 8 KiB` each) | Records verified `candidateDigest` and lets commit proceed. |
| `revise` | `message` (req, `<= 8 KiB`), `reason?`, `evidence?` (`<= 8 KiB` each) | Injects hidden `<expert-check-feedback>` message (XML-attribute-escaped, never a fake user bubble) and loops within the same `turnId`. |
| `requestConfirmation` | `confirmation: { title (1..256 chars), summary (req, <= 8 KiB), previewFilePath? (safe relative, <= 1024 B), actions (1..8 unique id 1..64 chars, label 1..128 chars, variant?: "primary"\|"secondary"\|"danger", allowNote?: boolean) }` | Persists a card in `expert_confirmations`, pauses until resolved, then re-invokes the same check with `confirmationReply`. |
| `blocked` | `reason` (req, `<= 8 KiB`), `details?` (`<= 8 KiB`) | Halts commit with `EXPERT_CHECK_BLOCKED`. |

### 8.3 Deduplication, History, Prompt Caching & Loop Defense

- **`candidateDigest` deduplication**: SHA-256 over surface + candidate text/path/markdown/stage summary/sorted artifacts. Once accepted for `(surface, checkId)`, the same digest is not re-checked in that turn.
- **History ring buffer**: Bounded to **`32` entries** (`MAX_EXPERT_HISTORY_ENTRIES`); `reason` and `evidence` truncated to **`512` chars** (`MAX_EXPERT_HISTORY_FIELD_CHARS`).
- **Confirmation round cap**: At most **`8` confirmation rounds** (`MAX_EXPERT_CONFIRMATION_ROUNDS`) per check invocation before failing closed with `Confirmation rounds exceeded limit`.
- **Cache-stable static system prompt**: The Expert system prompt prefix is kept static across turn passes; unresolved `revise` feedback is re-injected as a reminder **only after mid-turn compaction** (`compactionReminderNotice()` / `appendExpertCompactionReminder`) so prompt caching is preserved.
- **256-revision loop guard (`revision_loop_guard`)**: Normal revision counts are controlled by the Expert plugin. Every multiple of **`256`** consecutive revisions (`EXPERT_REVISION_LOOP_GUARD_THRESHOLD`) triggers a Host `revision_loop_guard` confirmation card with `continue` / `stop` actions.
- **Transport timeout exemption**: In `packages/shared/src/rpc-timeouts.ts`, `experts.confirmations.request` and `experts.beforeTurnFinish` are exempt from the default 130 s RPC transport timeout so human confirmation waits never time out prematurely (Main still bounds check execution to `timeoutMs <= 120 s`).

### 8.4 Confirmation Persistence, Security & Recovery

- Persisted in SQLite `expert_confirmations` with a partial unique index ensuring at most one `pending` confirmation per session (`idx_expert_confirmations_one_pending`).
- Host Core validates `actionId` against the stored `actions_json`, enforces `allowNote === true` before accepting a non-empty `note` (`<= 4 KiB`), and validates `previewFilePath` as a safe relative path (rejects absolute paths, Windows drive letters, NUL/control chars, and `..`).
- **Steer blocking**: `ExpertConfirmationBroker` installs a synchronous pending sentinel **before** awaiting DB insert so concurrent Steer is blocked immediately with `EXPERT_CONFIRMATION_PENDING`. Accepted Steer cancels any in-flight automatic check.
- **User Stop (Abort)**: Has absolute priority — cancels in-flight checks and pending confirmations immediately.
- **Startup fence**: On host restart, `interrupt_pending_on_startup` marks any leftover `pending` confirmations as `interrupted` (rendered grayed out and non-clickable with a **Dismiss** button) and auto-pauses any `running` Goal in those sessions.
- Experts cannot call `startTurn`, mutate Goal state, or read Host credentials from `beforeTurnFinish`.

---

## 9. UX Surface Contract

- **Unsent drafts**: Browsing another project's history does not reconcile the draft's Expert against that project's catalog. Picking, dropping or pasting files creates no session. Main holds bounded, sender-scoped snapshots until send; native non-image references remain metadata-only and are valid only in the original local project. After materialization, retries and input history use the adopted paths, never transient keys.
- **Task admission**: A leading Goal is started with its first prompt, not by a separate slot reservation. Failed preflight leaves the input retryable. A new Goal cannot replace an occupied slot. Idle Plan writing, including after rejection or interruption, offers Exit without deleting the plan file.
- **Bottom-left `+` drop-up menu** (`apps/desktop/src/features/chat/composer/ComposerPlusMenu.tsx`):
  - Full keyboard & ARIA navigation (`role="menu"`, `menuitem`, `menuitemradio`, `ArrowUp`/`ArrowDown`/`Home`/`End`, `ArrowRight` enters Experts submenu, `ArrowLeft` returns, `Escape` closes and restores focus).
  - Contains **Summon Expert** (unsent local New Task Drafts when `catalog.length > 0`; lists `latest` only), **Add files**, and **Task mode** (**Plan** `/plan`, **Goal** `/goal` — never `Agent`/`PTC`).
  - Plan/Goal items are disabled when a turn is running (`runActive`) or when the exclusive Task Slot conflicts with the active task kind (`TASK_SLOT_OCCUPIED`).
- **Selected Expert chip** (`ComposerExpertPicker.tsx`):
  - Placed immediately right of the Permission picker.
  - Shows **avatar + truncated label (max `5` chars + `…`)**. At narrow composer widths (`<= 560px`), collapses to **avatar-only** at rest.
  - On unsent Drafts, hovering/focusing reveals `×` to clear the summoned Expert. On persisted sessions, the chip is locked read-only (no `×`).
- **Portaled `<ExpertHoverCard />`** (`ExpertHoverCard.tsx`):
  - Portaled to `document.body` (`role="tooltip"`, linked via `aria-describedby`), with open/close hover delays (110 ms / 160 ms) forming a stable hover bridge.
  - Displays full untruncated name, version (or `vOld → vNew` on smooth upgrade), plugin origin, status badge (`draft` / `locked` / `upgraded` / `unavailable`), description or unavailability reason, and allowed/preferred Base Modes.
- **Pinned row-1 col-1 task chips & 5 core `/` commands**:
  - `/plan` and `/goal` pin an atomic leading chip at row 1, col 1 without moving the caret.
  - The `/` menu and command palette expose exactly 5 core commands: **Tasks** (`/plan`, `/goal`) and **Commands** (`/new`, `/compact`, `/fast`). See [04-builtin-commands.md](../04-ux/04-builtin-commands.md).
- **Upgrade & unavailable banners** (`ExpertUnavailableBanner.tsx`):
  - Smooth upgrade shows an informational `role="status"` notice (`data-testid="expert-upgrade-notice"`).
  - Unavailable bindings show a `role="alert"` banner (`data-testid="expert-unavailable-banner"`) explaining the reason (`plugin_disabled`, `plugin_uninstalled`, or `expert_removed`) with a direct button to open the Plugins page.
- **v1 surface gates**:
  - Hidden / rejected on remote workspaces (`remote-project:`, error `EXPERT_UNSUPPORTED_SURFACE`).
  - Unsupported on headless remote hosts (RACP).
  - Excluded from scheduled task reusable sessions (`expert_plugin_id IS NULL`).
  - In the LAN WebUI, continued and confirmed like on Desktop, by a device with
    the role for it; the expert is chosen on Desktop.
