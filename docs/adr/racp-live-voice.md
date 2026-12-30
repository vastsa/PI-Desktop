# ADR: Hold a Live Voice call on a paired device

- Status: Accepted for implementation
- Date: 2026-12-30
- Decision: D696
- Related: [Unified control](racp-unified-control.md), [ADR 0313](0313-live-voice-default-session-target.md), [ADR 0316](0316-live-voice-docked-widget.md)

## Context

A Live Voice call belongs to a frame of the main window: that frame records, plays
and heartbeats, while Main holds the account, the provider connection and the work
scope. A phone away from the computer has its own microphone and speaker, but must
not receive the provider key or a second copy of the call logic.

## Decision

1. **A call's owner is a frame or a page of a paired device.** Main keeps one call at
   a time and one `LiveCallService`. A device page is named by its device and a
   `clientId`; no other page or device can use its call.
2. **The device holds microphone and speaker.** The computer's microphone lease, its
   release quarantine, background throttling and docked widget do not apply. Locking
   the computer leaves a device's call alone; suspending it ends the call.
3. **The client reads what the Host has to say.** `voice/liveReceive` answers as soon as
   there is a view, control, transcript or audio message, and otherwise waits up to
   ten seconds. `voice/liveSend` takes numbered batches, so a retried one is heard
   once. Audio is 16-bit PCM. This needs no new stream kind. Both queues are bounded:
   a call that cannot keep up ends instead of falling behind.
4. **WebRTC services connect from the device.** The Host exchanges the session
   description with its account; the device never receives the credential.
5. **All `voice/live*` operations require `owner`.** A call spends the account's money
   and can direct work in any conversation.
6. **The WebUI runs Desktop's own call controller**; only its bridge differs.
7. A device that is removed, loses its role or stays silent for 20 seconds loses its
   call.

## Consequences

- Browsers offer the microphone only on HTTPS pages, so a plain LAN page does not offer
  calls. Public WebUI and native apps can.
- Latency adds the network round trip to the device, and interrupting an answer is
  confirmed within two seconds instead of 120 ms.
- Desktop shows that a call is active but cannot take it over.

## Alternatives

- Pushing audio as RACP events: needs flow control per client for the same delay.
- WebRTC between phone and Host: better on poor links, but adds a media stack and NAT
  traversal to Main.
- Giving the device a provider token: rejected, secrets stay on the Host.
