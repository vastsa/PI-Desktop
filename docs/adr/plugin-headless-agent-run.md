# ADR: Host-owned headless plugin agent runs

- Status: Accepted
- Related: [ADR 0174](0174-plugin-host-owned-completion-and-session-context.md), [Plugin API](../spec/07-plugins/03-plugin-api.md#agent-run-requires-agent-run), [#3117](https://github.com/vastsa/PI-Desktop/issues/3117)

## Context

Plugins can request a one-shot completion but cannot let the model take several
steps with tools without tying the work to a conversation. An ordinary chat
would also inherit user context that a background job did not ask for. These
jobs should be able to reuse a provider prompt prefix without becoming a
stateful conversation or receiving credentials.

## Decision

- Electron main brokers a separate `pi.agent.run` grant, resolves the model and
  credentials, and owns run identity and cancellation. Execution starts from
  explicit plugin input and never takes context from a desktop session.
- A run has an empty tool set unless the plugin names tools. File tools are
  confined to run-owned scratch storage by default. Separate grants authorize
  scoped project reads, project writes, the caller's manifest-declared low-risk
  tools, and its own MCP tools. MCP calls also need the transport grant. The
  broker rechecks permission and liveness at dispatch, never proxies an
  interactive approval, and prohibits nested runs from plugin tool callbacks.
  Background controls apply only to the plugin's own run; `Delegate` emits
  an allowlisted event and leaves orchestration to the plugin.
- Provider caching uses stable, isolated groups independent of run identity,
  with no carried conversation state or local answer cache. The provider may
  reuse request prefixes, not substitute a prior run result.
- Persist nothing by default. `keepTemporaryChat` also requires `session.import`
  and stores a user-visible projection through Host session persistence after
  the run. A separately granted persistent session is owned by the plugin and
  its `agentId`; making it user-visible still requires `session.import`.
  A save failure does not replay tool effects or model requests.
- Distinguish a queued input from a dispatched one, and execution settlement
  from save confirmation. Report undelivered IDs and classified errors with
  optional fields instead of changing existing stop reasons or exposing raw
  exceptions. Only argument errors and known safe file failures go back to
  the model; uncertain tool effects must not be replayed. Retry at the model
  transport boundary, not around the execution loop, to preserve that rule.

## Consequences

Existing one-shot and conversation behavior do not change. Background calls
can spend model quota and approved external tools can have durable side effects
that are not undone with scratch cleanup. Provider cache reuse is possible but
not guaranteed; audit data does not include prompt or tool content or the raw
workflow key.

## Alternatives

Running a synthetic ordinary chat confuses run and session identity and makes
history, project defaults, and approval inheritance hard to prevent. Letting
the plugin build its own provider loop would require credentials outside the
host and bypass host-managed budgets, grants, and cache routing.
