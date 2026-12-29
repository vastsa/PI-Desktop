# ADR: Apply Desktop tool permissions to paired LAN turns

- Status: Accepted
- Date: 2026-12-02
- Related: [LAN WebUI](../spec/01-product/03-lan-webui-mvp.md), [LAN tool approvals](lan-webui-tool-approvals.md), [Turn permission ceiling](turn-permission-ceiling.md)

> [Unified control](racp-unified-control.md) replaces the in-process LAN turn marker with the
> Desktop Host policy `remoteMaxPermissionMode: "auto"` plus
> `applyCeilingToPairedDevices: true`, and the per-device approval switch with
> device roles. The `auto` ceiling and durable safeguards are unchanged. The
> WebUI has migrated, so the marker and the switch no longer exist.

## Context

The paired browser always started its turns with an Ask ceiling. Desktop's
Auto mode could run the same work without a prompt, and a paired device
needed a second Settings action to decide the requests it raised.

## Decision

The authenticated LAN WebUI edge marks eligible local Agent turns in process.
Agent Host sends an `auto` ceiling for those turns. Host-core records it and
applies the live Desktop tool and delegation policy, including the inherited
default. A durable ceiling keeps
the verification and automatic continuation guard in force. RACP keeps its
own principal-based policy.

Pairing enables one-time approvals for the device's own eligible requests.
Keep the per-device switch on Desktop and preserve saved `false` values.
The pairing dialog discloses the permission mode and approval scope.

## Consequences

Auto can run paired-browser work on a trusted LAN. Ask and Accept Edits use
the same tool policy as Desktop. The first valid decision for a pending
request still wins. Earlier queue entries retain their recorded ceiling.
Pairings with no saved preference adopt the default without pairing again.

## Alternatives

Treating the browser as a Desktop owner would remove the durable turn
safeguards. A separate LAN mode would create a second permission setting for
the same conversation. Both would complicate the paired-device model.
