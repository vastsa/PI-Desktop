# Pi 1.11.0 adoption

Desktop aligns the Pi runtime packages at 1.11.0. The agent loop, provider
transports, Codemode sandbox, native Pi session compatibility, and bundled
sidecar all use this release group. Host persistence, the public Plugin SDK,
and the trusted Desktop extension shim retain their existing contracts.

Upstream notes: [Pi 1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0).

## Desktop compatibility

- Client identity: Desktop-owned main and delegated agent requests keep
  `attribution: null`, so OpenRouter, NVIDIA, and OpenCode receive no Pi
  attribution headers. pi-agent-core 1.11 adds a `client: "pi-agent-core"`
  token that pi-ai appends to the `User-Agent` of pi.dev requests; the Desktop
  identity sets `client: ""`, so no request names a pi client. pi-ai's
  argument-less `formatUserAgent()` now ends in ` pi-ai`; the Desktop patch
  passes `{ client: "" }` for Anthropic OAuth token requests (#1337). Every
  request therefore keeps the 1.10.0 shape
  `pi/1.11.0 (<platform>; <runtime>; <arch>)`. Native Pi sessions keep
  pi-coding-agent's SDK identity.
- Sign-in surface: the vendor login list is derived from pi-ai's built-in
  providers that declare OAuth. The set is identical in 1.10.0 and 1.11.0
  (Anthropic, GitHub Copilot, Kimi Code, Meta, OpenAI, OpenAI Codex,
  OpenRouter, Radius, xAI); this upgrade adds no sign-in entry.
- Radius credentials now record their issuing gateway. Credentials saved
  before the upgrade carry no gateway and remain accepted, so existing
  accounts are not asked to sign in again. Desktop provides no in-app redirect
  catcher, so the flow keeps its loopback callback and now falls back to a free
  port when the default one is taken.
- Gemini models without a version in their ID: Pi 1.11's Google adapters read
  `compat.thinkingConfig`, `requiresToolCallId`, and `supportsStrictMode` and
  fall back to the model ID only when they are absent. Pi's catalog sets them
  from models.dev; Desktop builds its catalog from models.dev itself, so
  `googleWireCompat` derives them from the same reasoning options. Gemini
  Helium and `gemini-*-latest` now send their thinking level with tool-call
  ids and strict tools instead of a token budget. Budget-published models such
  as Gemini 2.5 keep the budget; explicit compat wins.
- Provider routing by `chatApis`/`classifierApis`/`imageApis`, Claude 5.6's
  strict-schema fallback, and the OAuth auth-check fix come from pi-ai
  unchanged. Desktop's models.dev bindings and endpoint projection are
  otherwise unchanged.
- TUI rendering, `@` file completion, and CLI settings changes are upstream
  entry points outside Desktop.

## Patch audit

- The local request-error compatibility helper preserves an optional,
  closed-vocabulary preparation source through `LocalRequestError` metadata
  so journal write, plugin authorization, and adapter preparation failures
  remain distinguishable without including payload or exception text.

The agent-core and coding-agent patches apply without changes. In the pi-ai
patch, two hunks were rebased by hand from the pristine package archives:

- `dist/api/anthropic-messages.js`: upstream now imports the Anthropic SDK
  default export only; the Desktop hosted-search and local request-error
  imports are prepended unchanged.
- `dist/api/google-shared.js`: upstream moved `getGeminiMajorVersion` into
  `google-model-id.js`. The Desktop `requiresToolCallThoughtSignature` helper
  keeps its logic and now uses the imported function.
- `dist/auth/oauth/anthropic.js`: the token-request `User-Agent` added for
  #1337 now passes `{ client: "" }`, because pi-ai 1.11 appends ` pi-ai` to
  an argument-less `formatUserAgent()`.

Hosted search, Responses request options, subscription OAuth, transcript
projection, native compaction, and the Gemini 3+ `thoughtSignature` fallback
retain their Desktop contracts.

## Desktop patch additions

After the 1.11.0 adoption, `patches/@earendil-works__pi-ai@1.11.0.patch` adds
Google tool JSON Schema required-only `$ref` loop relaxation (#3175):

- `dist/api/google-shared.js` and `dist/api/google-shared.d.ts`: add and export
  `relaxRequiredRefLoops(schema)`, called in `convertTools` for
  `parametersJsonSchema` after `rewriteConstAsEnum`. Uses two-phase iterative
  relaxation (`relaxStructuralCyclesPass` for pure-structural `$ref` cycles
  before `relaxMandatoryCyclesPass` for the full mandatory graph), a
  `structuralOnly` pre-check in `hasMandatoryCycle`, a superset
  `collectDefinedPropertyNames` filter for `required` owners, shared iterative
  post-order DAG owner/container memoization (where `collectPropertyContainers`
  follows same-instance branch combinators `$ref`, `allOf`, `anyOf`, `oneOf`,
  `then`, `else`, `dependentSchemas`, and object-form `dependencies` with lazy per-property
  indexing on shared multi-container lists), witness-based `nullableRevDeps` and caller
  `propContainersRevDeps` invalidation with `lastCleanRefIdx` preference on
  Phase 2 mandatory cycles (such as `contains` chains), and JSON Schema null-acceptance semantics (including RFC 6901 §6 whole-fragment decoding,
  literal and referenced boolean schemas, and definitive-false overrides) so
  caller schemas, already-safe recursive schemas, and non-Google providers stay
  unchanged.
- `dist/api/google-interactions.js`: wraps `parameters` in `buildRequest` with
  `relaxRequiredRefLoops`.

`scripts/check-pi-patches.mjs` checks the `relaxRequiredRefLoops` marker and
`dist/api/google-shared.d.ts` declaration diff. Coverage lives in
`packages/agent-runtime/src/google-tool-schema-ref-loops.test.ts`,
`packages/agent-runtime/src/google-tool-schema-ref-loops-wire.test.ts`, and
`packages/agent-runtime/src/google-tool-schema-ref-loops-scale.test.ts`. Drop
these hunks when upstream `pi-ai` ships equivalent handling.

## Validation

Validation ran in the dedicated request worktree based on
`85888dd1d` (`origin/main`, 2026-12-23).

- `pnpm check:pi-dependencies`, `pnpm check:pi-patches`, and
  `scripts/pi-patch-hash.test.mjs` passed.
- `pnpm build:js` and Desktop typecheck passed.
- Agent Runtime: 172 test files, 2,698 tests passed, including
  `google-compat.test.ts`; its Gemini Helium request test fails when the
  `googleWireCompat` wiring is removed.
- Desktop: the failures seen on this branch reproduce identically on the
  `origin/main` baseline (compaction summary layout, file-manager directory
  location, image-model disclosure, Mermaid export, sidebar collaboration) or
  pass when rerun alone (marketplace browse under parallel load).
- `test:e2e:trusted-extensions` passed 63/63. `test:e2e:hosted-search`
  matches the `origin/main` baseline; its two failing scenarios
  (`project-instructions-outside-target`, `search-task-delegation`) fail the
  same way there.
