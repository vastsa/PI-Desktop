# ADR: A trusted LAN device can decide its own pending tool requests

- Status: Accepted
- Date: 2026-11-29
- Related: [LAN WebUI](../spec/01-product/03-lan-webui-mvp.md), [LAN pairing](lan-webui-code-pairing.md), [Turn permission ceiling](turn-permission-ceiling.md)

> The [Desktop permission parity decision](lan-webui-permission-parity.md)
> updates the default device preference and LAN ceiling described here. The
> same device and turn binding governs each approval.

> [Unified control](racp-unified-control.md) replaced this per-device switch with roles. An `approver` or `owner` may then decide any pending request in
> a session it can access, including Plan and Goal. The WebUI shows that device
> the arguments, because a decision without them is a guess; other devices
> receive none. A saved switch maps to a role: on becomes
> `controller + approver`, off becomes `controller`.

## Context

A person who started a task in the paired WebUI had to return to the computer
as soon as a tool required approval. Pairing, which is done over plain HTTP
on a trusted LAN, was not designed to confer approval authority.

## Decision

Desktop Settings can separately enable tool approvals for one paired device.
The saved option defaults off, including on upgrade. The LAN edge accepts
only `allow-once` and `deny` on live Bash, Write, and Edit requests in an
eligible local Agent turn admitted for that device. Rust records the tool
call's originating runtime turn on the existing pending request. Main checks
that identity, the Agent Host's admitting principal, current session scope,
turn liveness and the device grant, and then invokes the existing local
resolver. It does not create an approval or execute a command. Host-core
remains the one-shot arbiter between Desktop and the browser.

The browser receives an operation label and opaque identifiers, not native
paths, shell commands, file contents or other arguments. Full review and
unsupported requests stay on Desktop. Neither the `ask` ceiling nor local
request lifetime changes. There is no new RACP role, session grant, Plan/Goal
authority, or host schema migration.

## Consequences

One opt-in is needed per device and can be removed without unpairing. Turning
it off, revoking the device or ending the turn prevents a stale approval from
starting work. A decision already accepted by the Host is not rolled back.
Existing paired browsers and Desktop approvals continue to work as before
until the switch is enabled. On an untrusted network, leave it off.
