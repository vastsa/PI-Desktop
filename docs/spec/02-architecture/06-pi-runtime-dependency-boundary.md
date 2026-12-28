# 06. Pi Runtime Dependency Boundary

## 1. Purpose

PI-Desktop uses the pi agent loop without adopting the CLI's session runtime
or giving a JavaScript package ownership of desktop persistence. Package
boundaries must keep that split clear as upstream packages evolve.

## 2. Current ownership

The sidecar pins `@earendil-works/pi-agent-core`, `pi-ai`, and
`pi-coding-agent` together at exactly `1.11.0`; Desktop's `pi-ai` and `pi-mcp`
development dependencies use the same release. Target-release package patches
remain narrow compatibility deltas and are listed with their audited behavior
in `docs/project/pi-150-adoption.md`, updated for 1.5.2 in
`docs/project/pi-152-adoption.md` and for 1.8.0 in
`docs/project/pi-180-adoption.md`. See `docs/project/pi-1110-adoption.md`
for the current patches and upstream feature coverage.

- `@earendil-works/pi-agent-core` supplies the agent loop and its stable agent,
  event, and tool types. Agent Runtime owns desktop-specific compaction,
  prompt-template expansion, and session-context projection.
- `@earendil-works/pi-ai` supplies provider transports, auth, message types,
  request retries, and token estimation. Hosted-search request and estimation
  behavior, forwarding `serviceTier` through `streamSimple` for Fast mode
  (ADR 0334), Gemini 3+ `thoughtSignature` fallback
  (`skip_thought_signature_validator`) for unsigned `functionCall` parts, and
  Google tool JSON Schema required-only `$ref` loop relaxation
  (`relaxRequiredRefLoops` in `google-shared.js`, shared with
  `google-interactions.js`, using two-phase iterative structural and
  full-graph relaxation) remain covered by PI-Desktop's pi-ai patch and
  contract tests. Non-cyclic schemas, already-safe recursive schemas (optional
  property, nullable property or array-item/tuple value, or zero-length-capable
  array `items`), caller input objects, and non-Google providers remain
  unchanged.
- Agent Runtime and subagents pass an explicit client identity: pi-ai keeps its
  detailed versioned `User-Agent`, while `attribution: null` suppresses
  pi-agent-core's default Pi attribution headers for OpenRouter, NVIDIA, and
  OpenCode requests, and `client: ""` suppresses the client token Pi 1.11 adds
  for pi.dev requests (pi-agent-core's default `pi-agent-core`). Every provider
  receives `pi/<version> (<platform>; <runtime>; <arch>)` alone. The Desktop
  pi-ai patch keeps Anthropic OAuth token requests on the same shape.
- Google wire models (`google-generative-ai`, `google-vertex`) derive
  `compat.thinkingConfig`, `requiresToolCallId`, and `supportsStrictMode` from
  their models.dev reasoning options, as Pi's own catalog does: effort options
  select thinking levels with tool-call ids and strict tools, token-budget
  options keep the budget, and rolling `gemini-(pro|flash|flash-lite)-latest`
  aliases select thinking levels when reasoning options are absent. Explicit
  compat wins; other models without published options keep pi-ai's model-id
  fallback. On Google wire APIs, `googleThinkingLevelMap` also pins omitted
  base thinking levels (`off`, `minimal`, `low`, `medium`, `high`) to `null`
  for discrete effort ladders without `budget_tokens`, pins `off: null` on
  level-based Gemini IDs or `compat.thinkingConfig === "level"`, pins
  `minimal: null` on Gemini 3+ Pro and `gemini-pro-latest` IDs, and narrows
  omitted base levels from `supportedThinkingLevels` when another usable level
  remains. Explicit map entries, `budget_tokens` models, Gemini Flash
  `minimal`, and non-Google wire APIs remain untouched.
- `@earendil-works/pi-codemode` (same release) supplies the QuickJS-WASI
  sandbox and `api()` declaration rendering for the opt-in `codemode` tool. Agent Runtime's own adapter
  dispatches every nested call through the session's tool pipeline; the
  coding-agent codemode extension and `AgentSession` are not used (ADR
  codemode-sandbox-boundary).
- Rust `host-core` remains the sole owner of SQLite and authoritative durable
  session state. The Node sidecar asks it to persist checkpoints and tool
  outcomes through the existing RPC contract.
- `@earendil-works/pi-coding-agent` is a transitional dependency. Production
  imports are confined to native Pi session continuation and its session-file
  manager; that native-session path still uses the package's AgentSession and
  native session behavior. Trusted extensions receive a small compatibility
  shim from `extensions/loader.ts`. The normal Desktop agent runtime,
  host-core checkpoint-compaction path, and durable session store do not use
  the package's AgentSession.
- Native Pi sessions use pi-coding-agent's SDK-managed identity. Since Pi 1.7
  that SDK always sends Pi's attribution; it no longer reads an
  install-telemetry setting. The Desktop-owned main and delegated Agent paths
  use the explicit identity above.

The extension shim is a versioned compatibility subset of the current
coding-agent API. Its legacy `VERSION` marker remains sourced from
`TRUSTED_EXTENSION_KERNEL_VERSION` and intentionally identifies the modeled
0.87.1 extension surface.

Do not reintroduce imports from removed `pi-agent-core` harness, session,
compaction, or prompt-template APIs. Keep desktop behavior in the agent-runtime
boundary and use public `pi-ai` APIs for provider-facing operations.

### Experimental foreground prompt-cache warming

Settings → Agent Behavior exposes a default-off experimental switch. Electron
authorizes one selected ordinary local Desktop conversation for warming after
a turn settles. Focus loss, navigation, a new turn, a provider, session, or
plugin configuration change, and runtime disposal cancel idle warming. Returning to a conversation can resume an eligible
request within the original window. A request sent before the conversation
is selected can qualify if the user selects it before the turn ends.
Before resuming, the sidecar rebuilds the
original input locally and checks the route, system instructions, and ordered
messages and tool declarations. The check excludes the appended answer and
rechecks the instruction chain in the system prompt before sending. It does not invoke a provider
or run plugin hooks. If the prefix changed or depends on a
plugin hook the local check cannot evaluate, a new normal request is required.
Plugin settings, transcript edits, and session deletion through the SDK
invalidate paused candidates. Successful project-memory, group-instruction,
and MCP configuration writes also discard prior candidates.
While the parent is waiting for subagents through TaskWait or automatic
delegation completion, warming follows its latest normal model request and
can reuse a request whose response ended with a tool call. The schedule
continues when another conversation or page is selected. It requires a
focused, visible app window and stops on wait exit, app focus loss, screen
lock, suspend, renderer loss, or invalidation. The sidecar verifies the original prefix
locally before refresh. One schedule covers all subagents in that wait.
Native Pi sessions retain their SDK lifecycle.

GitHub Copilot routes are excluded from refreshes because replaying a
user-initiated request can consume premium request quota. Apply Pi's
active-turn savings estimate while waiting for subagents and its idle
estimate after the turn settles. Successful changes to modes, skills,
subagents, and settings that alter the request discard previous candidates.
This includes the inline visualizations switch, which changes whether the
visualization skill and output directory are advertised in the prompt.

Use the effective request's known TTL and skip a cache that covers the
30-minute window. For official OpenAI Responses models supporting prompt-cache
options, use the documented 30-minute minimum when the SDK catalog provides
no TTL. An empty account endpoint can inherit the published TTL only if
the resolved route matches the published API, model, and endpoint. An unknown TTL, including for custom endpoints, uses a
4-minute-30-second interval after a successful request reports cache reads or
writes. The 30-minute window starts with the last real request, so the fallback
can issue at most six refreshes. Stale timers are skipped. A failed refresh,
unreported cache use, or a response mostly billed as uncached input or cache
write stops warming until another real request.

The sidecar reuses the provider binding and the public Pi cache-warming options
with continuation and retries disabled. Refresh output stays outside the
conversation and provider usage follows the existing turn accounting path.
Trusted extensions can remain loaded during warming. A refresh retains the
original request headers and skips extension request and response hooks. A
request whose body was replaced by an extension is excluded, as are requests
with hosted search, per-turn plugin context, or adapters without a bounded
output option. No transcript, session-data migration, or new
provider-configuration setting is required.

## 3. `pi-durable` assessment

`@earendil-works/pi-durable` is a candidate for a later runtime migration, not
a drop-in replacement for the removed `pi-agent-core` helpers. The
[upstream README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)
currently marks the API experimental and subject to change. It provides a
complete `Harness` over `Session` storage, immutable conversation entries,
atomic commits, task checkpoints, compaction, and recovery. Its Node adapters
include SQLite and JSONL storage; the README states that one process owns a
storage at a time and that cross-process locking is not provided.

Those semantics differ from PI-Desktop's current boundary: Rust host-core owns
the SQLite database and session records, while Node owns the in-memory agent
loop. Do not open a second SQLite writer against host-core's database. Before
adopting the durable harness, a separate ADR must compare these options:

1. Implement `pi-durable`'s `Storage` contract over host-core RPC, including
   the atomic transaction guarantees and storage conformance tests it expects.
2. Keep host-core as the source of truth and use an in-memory durable harness,
   with explicit reconstruction and recovery semantics from the host transcript.
3. Retain the current desktop-owned runtime if neither option preserves session
   compatibility and the existing host permission boundary.

The decision must account for existing SQLite data, JSONL/native Pi sessions,
checkpoint ordering, duplicate submissions, cancellation, process restart,
tool replay safety, and the single-writer rule. Any change to the frozen Rust
storage ownership or RPC contract requires a new ADR and a data migration plan.

## 4. Removing `pi-coding-agent`

The dependency is not a foundation for new agent-runtime code. Remove it after
these replacement seams are complete:

1. Replace `native-pi-session.ts`'s `AgentSession`, `SessionManager`,
   `ModelRuntime`, resource loader, trust-manager, and native compaction calls
   with a desktop-owned reader/writer over the existing native Pi JSONL format
   and the stable pi agent loop.
2. Keep the extension SDK contract backward compatible while making the
   runtime shim and any exported extension types desktop-owned. Preserve the
   current virtual-module behavior and discovery rules.
3. Remove the direct dependency, update package pins and patches together, and
   run native session, trusted-extension, compaction, build, and package-bundle
   checks against the new dependency graph.

Until then, new imports from `pi-coding-agent` require a concrete compatibility
need and must stay behind the native-session or extension-compatibility seams.
Do not move removed `pi-agent-core` APIs there as a shortcut.

## 5. Compatibility invariants

- Renderer, Electron Main, host-core, and sidecar ownership remain unchanged.
- Existing session data and public RPC / Plugin SDK contracts remain readable.
- The full transcript stays visible; compaction only changes model context and
  persists through host-core.
- Cancellation, provider retry, hosted-search validation, tool ordering, and
  extension discovery retain their current behavior.
- Provider replay drops prior-model thinking instead of converting it to
  visible text; same-model DeepSeek reasoning remains intact. Malformed
  final tool JSON fails validation before Host execution, with raw arguments
  returned to the model for correction.
- The removed experimental assistant-frame codec is not restored. Desktop
  continues consuming assistant stream events and final messages.
- The shim marks user `before_agent_start` events with `messageType: "user"`;
  custom-message runs remain unsupported by that shim.
- Any future switch to `pi-durable` is independently reviewed because it
  changes the runtime/session lifecycle and cannot be inferred from a package
  version update.
