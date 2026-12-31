# ADR: Paired LAN WebUI devices can choose a session reasoning level

- Status: Accepted
- Date: 2026-12-21
- Related: [LAN model selection](lan-webui-session-model-selection.md), [LAN WebUI MVP](../spec/01-product/03-lan-webui-mvp.md)

> [Unified control](racp-unified-control.md) replaced these routes with
> `session/conversation` and `session/selectThinking`; the rules are unchanged.

## Context

The phone can pick a session's model but not how hard it reasons, so a
conversation continued on the phone is stuck with whatever level Desktop last
saved. The levels a model accepts come from Desktop's provider catalog and the
saved model binding; the browser must not receive provider configuration to
work that out, and a level chosen for one model must not be applied to another.

## Decision

`GET /v1/sessions/:id` adds `thinking: { level, levels, revision }` to idle,
writable local Agent conversations. Electron Main resolves the model the next
turn runs (its pin, else the saved default) and its effective levels with the
same catalog code session launch uses; `levels` mirrors Desktop Composer's menu
and `level` is the clamped level the next turn applies. The browser receives
only level names.

`POST /v1/sessions/:id/thinking` accepts only `{ level, revision }`. The edge
rechecks eligibility, idleness and that the level is still offered, then calls
`session.configure` with the resolved model, the level and the existing
`expectedAgentModel` guard, so the resolved model is pinned with the level as
Desktop's Composer does. Host core now accepts `thinkingLevel` beside that
guard; mode, mode snapshot, permission and fast-mode fields stay rejected.

## Consequences

Both clients see the same level for the next turn. A concurrent model, project
or mode change on Desktop makes the phone's write fail with `CONFLICT` instead
of attaching the level to another model. Choosing a model from the phone still
keeps the stored level, which launch clamps to the new model. Storage, pairing
and the WebUI permission ceiling are unchanged; the endpoint and the guard
relaxation are additive and need no migration.
