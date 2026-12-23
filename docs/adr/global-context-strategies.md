# ADR: One global context strategy, host-owned correctness

- Status: Implemented candidate
- Amends: ADR 0030, 0049, 0061, 0064, 0282 and 0302 for selection and failure handling

## Context

An extension can already transform a provider request. Using that hook as a
compression engine would leave two independent owners of the context window:
the extension and the automatic checkpoint path. Neither could reliably tell
whether the other's result still contained the task or a complete tool batch.

## Decision

Use one global selection and one runtime coordinator. The two native policies
are internal registrations, not bundled plugins. Both summarize the entire
boundary; pi-desktop retains only an active request, while Codex style carries
recent user text before the summary. The latter is a local retention policy,
not a dependency on a particular provider or remote compaction service.

Trusted plugins register a versioned strategy. Instead of handing a plugin a
writable transcript or the provider payload, give it a bounded view and accept
a plan over host-owned units. The runtime validates and materializes that plan,
keeps the current task and system instructions, and checks the final budget.
Only the host can install a checkpoint. Ordinary projections are ephemeral.
Existing trusted extension hooks retain their separate contracts; this is not
a sandbox for arbitrary code running in the trusted Node process.

Fail closed on unavailable selection, invalid plan, exhausted summary attempts,
state conflict or failed persistence. Do not substitute a different policy,
install a reduced-history recovery checkpoint or dispatch unchanged input.

## Consequences

- One global choice applies at runtime acquisition. No per-project or per-session
  override, selection migration, plugin installation or network dependency is
  required for existing users. A missing choice defaults to pi-desktop; an
  unavailable explicit choice must be corrected or restored by the user.
- Rust owns a disposable schema-39 cache scoped to plugin, strategy, API version
  and session. It is not configuration or transcript history. Upgrade backs up
  schema 38. Existing checkpoints, including historical fallback windows, remain
  readable regardless of the active selection.
- A failed summary can now interrupt work even below the hard limit. This is
  preferable to silently omitting history or sending content the user expected
  their strategy to exclude. The host can enforce structure, not the factual
  quality of a plugin's notes.

## Alternatives

Packaging native policies as trusted extensions would tie baseline operation to
plugin installation, trust and load order. Chaining several strategies would
make omission, budget and failure ownership ambiguous. A model-specific raw
payload replacement would duplicate provider adapters and lose portability.

## Amendment (issue #3114): Strategy-owned automatic compaction thresholds and separated budgets

The two built-in policies now define distinct automatic compaction thresholds,
and automatic compaction timing is decoupled from `model.maxTokens`:

- **PI-Desktop style (`pi-desktop`, default)**: reserves
  `min(max(16_000, floor(W * 0.15)), floor(W * 0.25))` tokens on the effective
  input window `W`, yielding 85% utilization on 128K–1M windows and 75% on
  small windows (32K / 64K).
- **Codex style (`codex`)**: triggers at `floor(W * 0.90)` of the effective
  input window without first subtracting `model.maxTokens`.
- **Host-owned request safety (`hardLimit`)**: reserves
  `min(W - 1, min(max(4_096, ceil(W * 0.05)), floor(W * 0.08)))` tokens on `W`
  (bounded by any published `catalogContextWindow` and independent
  `limit.input`), staying strictly above both built-in triggers while
  preventing unsafe requests.
- **Dynamic output budget (`clampOutputToContext`)**: continues to bound
  actual request output tokens against `model.maxTokens` and remaining window
  space on every parent, retry, tool follow-up, and subagent request.
- **Independent summary budget**: summary output allowance derives from 20% of
  the full context window capped by `model.maxTokens` (not from ordinary
  `requestHeadroom`), and summary input limits respect any independent input
  limit alongside the #3099 convergence caps.
- **Subagents**: inherit the session's built-in strategy rule (`codex` vs
  `pi-desktop`; third-party plugin selections inherit `pi-desktop` for
  delegates) evaluated independently against each delegate's own model window.
- **Plugin SDK compatibility**: the `ContextStrategy` v1 contract is unchanged;
  native auto-compaction never runs ahead of a plugin strategy, and plugin
  projections remain gated by the host `hardLimit`.
