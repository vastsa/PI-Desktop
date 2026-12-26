# Pi 1.8.0 adoption

## Scope

Upgrade Agent Runtime's `pi-agent-core`, `pi-ai`, `pi-codemode`, and
`pi-coding-agent`, plus Desktop's `pi-ai` and `pi-mcp`, from 1.5.2 to exactly
1.8.0 (crossing 1.6.0, 1.6.1, and 1.7.0), keeping the whole Pi release group
(including `pi-schema`, `pi-telemetry`, and `pi-tui`) aligned through the
lockfile and exact release-age exclusions. Agent Runtime's direct `undici` pin
follows `pi-coding-agent` to 8.12.4 (the 1.6.0 security advisories), so the
sidecar still resolves one `pi-ai` and one `undici` instance. No Host protocol,
database schema, persisted provider endpoint, permission policy, extension
`VERSION` marker, or storage ownership changes.

Official release notes: [Pi 1.6.0](https://github.com/earendil-works/pi/releases/tag/v1.6.0),
[Pi 1.6.1](https://github.com/earendil-works/pi/releases/tag/v1.6.1),
[Pi 1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0),
[Pi 1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0).

## Compatibility work

- Rebase the three pnpm patches with a three-way merge (pristine 1.5.2, patched
  1.5.2, pristine 1.8.0). `pi-agent-core` and `pi-coding-agent` merge without
  conflicts; the hunks in files upstream also changed were reviewed:
  - `pi-agent-core` 1.6.0 gives tool calls that never started after an abort an
    "Operation aborted" result (#9986). The `hosted_search_update` forwarding
    and local request-error details are unaffected.
  - `pi-coding-agent` 1.7.0 returns 0 for `!!` bash output excluded from
    context (#12513) through an explicit `bashExecution` case, so the patch's
    `context-validation` error for unknown roles still only fires for roles
    with no estimate. Upstream's new `estimateTokens` call sites already pass
    through the patched model-aware signatures.
  - The package entry still resolves to the unbundled `dist/index.js`; the
    minified `dist/bundle` remains CLI/RPC-only, so the patch stays effective.
- `pi-ai` manual ports:
  - Responses adapters (`openai-responses`, `azure-openai-responses`,
    `openai-codex-responses`): upstream builds tools in `prepareResponsesPrompt`
    (`requestTools`). The hosted `web_search` tool is appended after them; Codex
    still adds `web_search_call.action.sources` to `include`.
  - Chat Completions compat: `requiresNonEmptyReasoningReplay` sits next to
    upstream's new `ant-ling` thinking-format alias in detected and resolved
    compat. The history-wide reasoning pass is unchanged; upstream moved
    `OPENAI_COMPLETIONS_REASONING_FIELDS` into `openai-completions-reasoning.js`
    with the same members.
  - Catalog hunks are dropped. pi-ai 1.6.0 ships GPT-6.2 Sol and Astra for
    `openai`, `openai-codex`, `github-copilot`, and `opencode` (and `azure`)
    with the same transport and prices, plus upstream's newer compat
    (`supportsMidConvoEffort`, Copilot strict tools) and Copilot Astra's 1.05M
    window. pi-ai 1.8.0 ships the DeepSeek Flash `supportsMidConvoSystemMessages`
    record itself (#12658). The patch no longer edits provider data;
    `check-pi-patches` drops its patch-line DeepSeek assertion, and
    `flash-transcript.test.ts` keeps asserting the capability against the
    installed catalog.
- **OpenRouter image routes (1.8.0 breaking).** `openrouter-images` now names
  OpenRouter's `POST /images` endpoint and the chat-completions adapter is
  `openrouter-chat-images`. Desktop's image binding imported
  `api/openrouter-images` and treated every OpenRouter image model as chat
  completions, so it would have silently switched every OpenRouter request to
  `/images` and rejected catalogued chat-route models. It now dispatches each
  catalogued model to the route Pi publishes for it (12 chat-completions and 56
  `/images`-only models in 1.8.0); an uncatalogued OpenRouter model id keeps
  chat completions. Account image models live in an in-memory Pi store, so no
  persisted `api` value needs migration.
- **Native Pi session attribution (1.7.0 breaking).** pi-coding-agent removed
  install telemetry and the `enableInstallTelemetry` setting; its
  `createAgentSession` now always sends `PI_ATTRIBUTION`. Native sessions keep
  the SDK-managed identity required by the dependency boundary, so a leftover
  `enableInstallTelemetry: false` in a user's Pi settings no longer suppresses
  attribution headers there. Desktop-owned main and delegated paths still send
  `attribution: null`.
- `onResponse` (1.6.1) also fires for HTTP error responses and each retried
  attempt on OpenAI, Azure OpenAI, Anthropic, and Google. Desktop's handler
  records the same status its fetch wrapper does, so retry handling is
  unchanged; the fetch capture stays because other adapters still do not report
  failures. Trusted extensions' `after_provider_response` therefore also sees
  those error responses, matching upstream's extension semantics.
- Not used by Desktop: `SessionManager.open(path)`'s new-session directory
  (Desktop's native session control rejects `/new`, `/fork`, and `/clone`),
  `getShellConfig()`'s Windows command transport, the removed
  `showCacheMissNotices` accessors, and extension `render()` output. `pi-mcp`
  (MCP 2026-07-28 stateless revision, `cross-spawn` 7.1.2) is pinned as a
  Desktop devDependency only; Desktop's MCP client does not import it.
- `pi-codemode` now exposes `tools` and `console` to scripts as globals instead
  of wrapper parameters, so scripts may declare their own `tools` or `console`
  (#11878). Desktop's sandbox adapter is unaffected.

## Inherited without Desktop code changes

- More transient provider failures retry inside pi-ai: "Connection closed.",
  Node socket codes (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`), Cloudflare 525,
  gateway "temporarily unavailable" and partial responses, Anthropic streaming
  `api_error`, OpenRouter empty responses, `finish_reason: "error"`, Google
  `MALFORMED_RESPONSE`, Bedrock "Too many tokens", and upstream SSE failures.
  `request_too_large` inside a longer error code no longer counts as overflow.
- OpenAI-compatible providers other than OpenAI receive system messages with
  the `system` role; `deepseek-v4-pro` now receives one merged leading prompt
  instead of mid-conversation system updates.
- Anthropic message threads are on for any provider whose base URL is
  `api.anthropic.com`. Delegates and compaction keep `disableContinuation`.
- Tool-schema fixes: OpenAI non-strict fallback for untyped schema nodes,
  Mistral without strict tools unless opted in, Anthropic non-strict
  `additionalProperties: false` and Draft 7 tuples, Groq optional arguments.
- Replay fixes: Gemini URL-safe thought signatures and prefixed Gemini 3+ ids,
  Copilot Completions reasoning state, Claude thinking signatures through
  OpenRouter and Bifrost, Codex WebSocket expiry and history resend.
- Catalog updates: GPT-6.2 defaults, Qwen Token Plan gateways and models,
  retired models (including Copilot `claude-opus-5`), Mistral, OpenCode,
  Cloudflare, and Ant Ling defaults. Desktop's bundled models.dev catalog and
  overlays remain the source of what the UI offers.

## Not applicable to Desktop

TUI rendering, keybindings, Kitty images, terminal program resume (OSC 7577)
and `--agent-dir`, `pi update` and `pi install`, `/login`, `/tree`, `/resume`,
the coding agent's own `find`, `bash`, and `read` tools, notice settings,
llama.cpp `/model` discovery, codemode `models.classify()` and
`models.generateImages()`, decision models, and `pi.appendUsage()` (the trusted
extension shim remains a compatibility subset).

## Explicitly unchanged

- Existing user data needs no migration. No persisted format, RPC, Plugin
  SDK, or permission contract changes.
- `pi-coding-agent` remains transitional; it is not the normal Desktop agent
  loop, compaction engine, or durable session store.

## Validation

Task candidate: `chore/pi-1-8-0-upgrade` rebased onto `94c3838b8`
(`origin/main` after #2616, 2026-12-03), run from the dedicated request
worktree with its own install (dependency versions changed), the primary
checkout's Electron 43.6.0 binary by link, and a host-core debug binary built
from the candidate tree on a cloned copy of the primary checkout's Cargo
target. The first candidate on `7aa64d6bc` produced the same results except
where noted. No real provider or live service was used.

- `pnpm typecheck` (build plus typecheck of every package), `pnpm lint`,
  `pnpm check:agent-policy`, `pnpm check:pi-patches`,
  `pnpm check:pi-dependencies`, `scripts/pi-patch-hash.test.mjs` (7),
  `scripts/check-architecture.mjs`, and `pnpm check:pr-base` passed.
- Agent Runtime: 150 test files, 2,231 tests passed with an isolated `HOME`.
  With the developer's real `HOME`, the two subagent-wait cache-warming tests
  in `runtime.test.ts` fail because `loadInstructionChain` reads the real
  `~/.pi/agent/AGENTS.md`, which the fixture does not expect; this does not
  involve Pi. Restoring the previous image binding on 1.8.0 fails three
  `pi-images.test.ts` cases, including the new route test.
- docs 14, i18n 31, plugin-sdk 402, shared 1,510, voice-runtime 52,
  plugin-devkit 54, agent-host 70, computer-use 32, host-runtime 200, racp 28,
  and pi-host 68 (1 skipped) tests passed.
- Desktop: 5,574 tests in the full run; 5,555 passed, 4 skipped, 15 failed.
  `image-model-disclosure-user-path` (1), `mode-bundle-ipc` (8),
  `mode-runs-main` (4), and `sidebar-height` (1) fail identically on the
  unmodified base checkout (`7aa64d6bc`, Pi 1.5.2); the mode-bundle failures
  come from macOS's temporary directory living under the `/var` symlink.
  `market-browse-user-path` times out only under the full run and passes
  alone. On the first candidate, the 1.8.0 User-Agent and Copilot's retired
  `claude-opus-5` fixture failed and are fixed; `npm-executable` and the two
  remote SSH files also timed out there and passed alone.
- `test:e2e:hosted-search` passed all 10 scenarios. On `7aa64d6bc`,
  `search-task-delegation` failed identically with the base's 1.5.2 sidecar
  bundle (`--bundle`); #2616 updated that fixture. `test:e2e:images` passed
  (host/stdio/HTTP, UI in `en` and `zh-CN`, and the full isolated image chat).
  `test:e2e:trusted-extensions` passed with `E2E_ROOT` in a non-symlinked
  scratch directory; its default `tmpdir()` root hits the same `/var`
  mode-bundle rejection.
