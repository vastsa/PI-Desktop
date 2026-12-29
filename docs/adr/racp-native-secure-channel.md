# ADR: A Noise channel for native RACP clients

- Status: Accepted for implementation
- Date: 2026-12-29
- Decision: D697
- Related: [Unified control](racp-unified-control.md), [ADR 0285](0285-racp-ws-transport.md), [Remote control security](../spec/05-security/02-remote-control-security.md)

## Context

A phone reaches Desktop over a LAN, a private VPN or the user's own HTTPS proxy.
On a LAN there is no certificate a phone would trust: private addresses change,
and asking users to install a root certificate is worse than the problem. A
device token sent over plain `ws://` would hand full control to anyone on the
network. Unlike a browser page, an installed app is trusted code, and it can
learn the Host's key out of band from a QR code.

## Decision

1. Native clients use `Noise_NK_25519_ChaChaPoly_SHA256` inside the WebSocket.
   The client knows the Host's static key in advance; the device proves itself
   with its token once the channel is encrypted.
2. The subprotocol is `pi-racp.v1.noise` on the existing endpoint. The prologue
   binds the subprotocol and `hostId`. Both handshake payloads are empty, because
   the first one is replayable.
3. The first encrypted message carries the `pdt1.` or `ppt1.` token.
   `connection/initialize` follows. A token in the URL or in an `Authorization`
   header is refused on this subprotocol.
4. Messages are binary. A Noise message holds at most 65,535 bytes, so one
   JSON-RPC frame is split into ordered records with a final-record flag, and
   the reassembled frame obeys `maxFrameBytes`.
5. The QR code is `aiuo://pair#<payload>` with `endpoints`, `hostId`,
   `hostPublicKey`, `pairingToken` and `expiresAt`. The pairing token is
   single-use and short-lived. The payload stays in the fragment and is never
   logged.
6. A non-loopback listener accepts a native client only through Noise. That
   includes `pi-host --host <address>` and the Desktop that pairs with it. `wss://`
   behind the user's proxy carries Noise too, so the proxy sees no token.
   Loopback behind SSH keeps the header profile. There is no plaintext fallback:
   a failed handshake fails the connection.
7. Desktop creates the static key when the first app pairs and encrypts it with
   OS-backed secure storage. Where the OS offers none, and on `pi-host`, an
   owner-only file in the data directory holds it. A key that cannot be decrypted
   stops app connections; Desktop never replaces it on its own.
8. The key changes only by explicit user action or after its loss. Rotation
   revokes every device paired through it, and those devices scan a new code.
   A client that meets another key for a known `hostId` stops and asks to pair
   again; it never accepts the new key silently.
9. Unauthenticated handshakes have their own count and time limits and do not
   use the connected-client allowance.

## Consequences

- LAN and VPN traffic from the app is confidential and the Host is authenticated
  without certificates.
- Whoever photographs an unused QR code can pair until it expires or is used.
  Desktop shows each new device as soon as it pairs.
- One Noise implementation must pass the same published test vectors on Node,
  iOS and Android, with a secure random source on each, before the binding is
  built. Until then the app connects only over `wss://`.
- Browsers do not use this channel; see the accepted LAN risk in the unified
  control decision.

## Alternatives

- Self-signed TLS with a pinned certificate: React Native's WebSocket exposes no
  portable pinning hook, and addresses change.
- `Noise_IK` or `Noise_XX` with a device key: adds a second device identity next
  to the token that already supports roles and revocation.
- Encrypting only the token: leaves prompts, files and approvals open to reading
  and tampering.
