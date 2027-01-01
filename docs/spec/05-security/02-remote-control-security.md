# Remote Agent Control Security Specification

- Status: Target specification; post-MVP
- Decision: D373 / ADR 0205, amended by D374, D375, D696 and D697
- Clauses marked **1.1** are accepted targets and apply when the owning change
  lands. Until then the earlier rule holds.
- Applies to: RACP-WS over the SSH tunnel and any later binding: RACP-HTTP,
  the reserved RACP-GRPC, and the Host link
- Does not weaken: local MCP, host-core, plugin, or provider-secret boundaries

## 1. Security goals

Remote control MUST provide:

1. authenticated user and device identity;
2. authorization scoped to tenant, Host, project, Session, operation, and role;
3. confidentiality and integrity in transit;
4. no direct network access to Rust host-core;
5. host-owned permission and workspace enforcement;
6. revocation and auditability;
7. bounded resource use and safe disconnect behavior;
8. no replay of a completed or previously admitted mutation; and
9. a remote permission ceiling, so a remote controller cannot turn a session
   into unattended execution.

The security design assumes that an Agent can be prompt-injected. A prompt,
tool result, attachment, or model output is untrusted data and MUST NOT grant
an authority that the authenticated principal does not already have.

## 2. Trust zones

```text
┌──────────────────────┐       HTTPS/WSS        ┌─────────────────────┐
│ Remote Client        │ ──────────────────────▶ │ Remote Gateway      │
│ browser/native/CLI   │                         │ identity + routing  │
└──────────────────────┘                         └──────────┬──────────┘
                                                           │ outbound mTLS
                                                           │ Host link
                                                           ▼
                                               ┌─────────────────────────┐
                                               │ Agent Host               │
                                               │ session + policy owner   │
                                               ├──────────┬──────────────┤
                                               │ pi       │ Rust host    │
                                               │ sidecar  │ core         │
                                               └──────────┴──────────────┘
```

| Zone | Trust assumption | Required boundary |
|---|---|---|
| Remote Client | Authenticated but UI and prompt data are untrusted | Scoped session or bearer credential; no secret authority by default |
| Gateway | User-hosted relay, routable and exposed | Authn, authz, rate limits, audit, transient buffers only, no raw host RPC |
| Agent Host | Trusted local authority beside the workspace | mTLS/device identity, signed route context, host policy, remote permission ceiling |
| Node sidecar | Agent runtime, not policy owner | Main/Host proxy allowlist |
| Rust host-core | Workspace, storage, tool, permission, and secret authority | stdio only; no public listener |

## 3. Identity and enrollment

### 3.1 Client to Gateway

The production Gateway MUST validate an established identity before routing.
D385 makes remote control user-local by construction. No project-operated
identity or account service is in the path: the only credential a client ever
holds is a device token issued by the user's own Host at pairing (§3.4). A
Gateway, if a user runs one, is self-hosted on the user's infrastructure and
admits clients with those same Host-issued device credentials; it validates
the token's Host id, expiry, and revocation state before routing. OIDC
federation and the pi-backend account service are out of scope for remote
control, and refresh tokens do not exist in this model.

Because a browser cannot set request headers on the `WebSocket` and
`EventSource` APIs, the Gateway offers two authentication profiles:

- **Header profile** for non-browser clients: the access token is sent in the
  `Authorization` header of every request and of the WebSocket upgrade.
- **Cookie profile** for browser clients: after device pairing the self-hosted Gateway or the Host issues an
  `HttpOnly`, `Secure`, `SameSite=Lax` or stricter session cookie; the
  WebSocket upgrade and the SSE request are authorized by that cookie plus the
  per-tenant Origin allowlist, and every mutation carries a CSRF token issued
  with the session. A browser client MAY instead stream events through `fetch`
  with the header profile.

In both profiles access tokens MUST NOT be placed in query strings, WebSocket
URLs, SSE URLs, attachment names, or event payloads. Bearer-only APIs still
validate Origin for browser requests.

The Gateway and the cookie profile belong to the unscheduled Gateway and
browser milestones (D375). The first remote topology uses the header profile
with a device token obtained through the SSH bootstrap pairing in §3.4.

**1.1, direct Host.** Desktop authenticates the user's devices itself:

- a LAN browser exchanges a one-time code, and a public browser the password, for
  an `HttpOnly`, `SameSite=Strict` cookie, plus `Secure` on HTTPS;
- a native app exchanges a single-use token from a QR code for a device token,
  inside the Noise channel only; and
- every credential resolves to one device record with roles, kind, last activity
  and revocation state. Only verifiers are stored.

Cookies are not isolated by port: another HTTP service on the same address
receives the cookie. The exact Origin check stops it from opening a socket
through the browser, but not from replaying a cookie it received. This is part
of the LAN risk stated in §5.1.

For the first trusted-device prototype, a one-time pairing code MAY bootstrap
the identity link. It MUST be short-lived, single-use, displayed out of band,
and exchanged over TLS. A pairing code MUST NOT become a long-lived API token.

### 3.2 Agent Host to Gateway

The Agent Host MUST open the production connection outbound. The Host link
uses mutual TLS with a per-host identity certificate or an equivalent signed
device credential.

- Enrollment credentials are one-time and expire after the enrollment window.
- Host credentials are scoped to one tenant and Host identity.
- The Gateway rejects a certificate or device credential after revocation.
- Credentials rotate without exposing provider secrets to the Gateway.
- The Host rejects a Gateway connection whose server identity is not pinned to
  the configured product trust roots.
- The Host never accepts an unauthenticated inbound control socket.
- The Host link authenticates the Gateway only. User authority on a relayed
  connection comes solely from the per-connection route context in §3.3.

Direct LAN or development connections still use TLS and an expiring device
token. Plain `ws://`, plain HTTP, and static shared tokens in URLs are not
supported. The exceptions are the LAN browser and native Noise profiles in §5.1.

### 3.3 Host capability context

After the Gateway authenticates a user, it issues a short-lived signed route
context for each logical client connection:

```ts
type HostRouteContext = {
  tenantId: string
  hostId: string
  subject: string
  clientConnectionId: string
  sessionScopes: string[]
  roles: string[]
  issuedAt: string
  expiresAt: string
  tokenId: string
}
```

The Agent Host verifies the signature, audience, Host id, expiry, and session
scope before executing any mutation. The Gateway's transport connection is not
itself authorization for a session, and a route context for one
`clientConnectionId` cannot be replayed on another.

### 3.4 SSH bootstrap pairing (first remote topology)

The desktop bootstraps a `aiuo-host` on a remote machine over the user's own
SSH session (`02-architecture/05-remote-agent-control.md` §5.2). The trust
argument is that an SSH login already proves shell access to that machine;
pairing binds each desktop device to the Host serving that account.

- On a fresh start, `aiuo-host --pair` issues a token for the enrolling device.
  A running Host issues a separate token for each additional device through
  `pairing.issue` on its private admin socket. Live pairing leaves the installed
  bundle, running process and existing device credentials intact.
- Both paths return an expiring, single-use token over SSH. Never put a token
  in a URL, a diagnostic message or a world-readable file.
- The desktop exchanges it once, over the forwarded loopback port, for a
  device token that it stores in its secure storage; the Host records the
  device as `owner` of that Host.
- The Host binds loopback by default and accepts a header device token only from
  a loopback peer. An operator may start it on another address; it then answers
  other peers through the Noise channel only (§5.1).
- Live pairing requires no bundle download or replacement. A Host advertising
  `pairingProtocol: 1` can serve a different Desktop release after Host identity,
  RACP compatibility and required workspace capabilities have been checked.
  A busy or unsupported owner stays running even if pairing fails.
- For installation or idle replacement, resolve the matching Desktop release
  and trusted SHA-256 over HTTPS. Before switching `current`, use the verified
  runtime to read SQLite `user_version` in read-only mode. Stop if the schema
  exceeds the target runtime's limit or the check fails.
  Prefer remote download. Only `download-failed` permits one bounded
  Desktop download, local verification and SSH upload of the same artifact.
  Authentication, integrity and version failures MUST NOT authorize fallback.
  Remote verification precedes extraction/install on either path. This limited
  executable-upload exception amends the original prohibition under
  [ADR 0326](../../adr/0326-verified-ssh-host-installation.md); it does not permit
  arbitrary executable uploads or bypass SSH host-key checks. SHA-256 is relative
  to the trusted release, not an independent signature-verification scheme.
- New bundles include native Node >=22 and `SHA256SUMS`. Stage privately, reject
  unsafe manifest entries and special files, verify installed files, and switch
  content-addressed `current` atomically under deployment/install locks. Reuse
  requires an external receipt matching version, archive digest and manifest
  digest plus read-only file verification; version equality alone is insufficient.
  System Node and remote GitHub access are not required for new bundles, but
  supported Linux ABI, POSIX/hash/archive tools and Linux `flock` still are.
- Daily readiness MUST NOT reinstall, re-pair or reset credentials — unless the
  running Host cannot serve this desktop release at all, which triggers the
  version realignment below. Validate loopback readiness/version and saved Host
  ID before forwarding, then validate the RACP identity. A legacy descriptor
  without Host ID remains readable.
- One version realignment per desktop release per host MAY re-run that same
  verified bootstrap from the stored SSH descriptor and the encrypted login
  password ([ADR 0327](../../adr/0327-remote-host-version-realignment.md)). The
  secret is read only from the encrypted record, is never returned to the
  renderer and never logged, a password host whose stored secret is gone is never
  replayed, a failed attempt waits out a cooldown before the next automatic try,
  and an explicit user reconnect may retry immediately. The artifact trust path
  is unchanged: same release, same published SHA-256, same remote verification.
- Live SSH pairing uses the private `aiuo-host/admin.sock` and requires the same
  owner as the data directory. The only pairing request is `{"op":"pairing.issue"}`.
  The running Host controls token lifetime and returns its live loopback address
  and a fresh single-use token over SSH. Never replay the startup token, log the
  response, start a second credential writer or stop the owner to retry. A
  missing published checksum prohibits installation even if the owner exits.
- Revoking the device token on the Host, or removing the Host from the
  desktop, ends the pairing; a new pairing needs a new SSH bootstrap.
- Provider configuration is copied only after explicit selection and consent,
  over SSH stdin as Host-local configuration; it never crosses RACP.

**SSH credential handling (ADR 0293).** The desktop MAY hold the SSH login
password for a host the user paired that way, under these rules:

- The password is supplied by the user in Settings, is passed to the system
  `ssh` client through OpenSSH's askpass helper, and is never an `ssh`
  argument, an environment variable value, or part of a URL.
- POSIX temporary password material exists only inside a `0700` directory as
  a `0600` file. Windows uses the bundled native helper and a local named pipe
  authenticated with a separate random capability, never a plaintext file
  ([Windows native SSH askpass](../../adr/windows-ssh-askpass.md)). Release
  material and pending clients as soon as no child can still prompt, including
  a failed forward and `dispose`.
- It is persisted at rest only through the same OS-keychain encryption the
  device token uses, and a password that cannot be decrypted costs the secret
  rather than the paired host.
- The renderer never receives it: `RemoteHostSummary` and
  `RemoteHostSshMetadata` carry no secret field.
- A password containing a line break cannot survive the askpass round trip and
  is rejected before any remote command runs. The Windows helper must not
  answer confirmation or notification prompts or initialize the normal Host.
- Password mode is exclusive: `PubkeyAuthentication=no` and
  `NumberOfPasswordPrompts=1`. Default identities are not tried, because an
  encrypted local key would consume the single askpass answer as a passphrase.
  A user with both a key and a password picks key mode.

### 3.5 Explicit provider import for the experimental MVP

- Only SSH-managed hosts offer copy. The renderer sends provider IDs and an
  explicit default-model choice, never credentials. Selection and consent start
  empty; changing selection invalidates consent.
- Main and Host validate the versioned payload, at most 32 providers and 1 MiB.
  OAuth, plugin-owned, CLI/local providers, local-only endpoint URLs, and reserved
  credential headers are excluded. Only selected eligible secrets are read.
- `aiuo-host provider-import` reads stdin and connects to the running Host's private
  `aiuo-host/admin.sock` (0600 inside owner-only 0700 directories). It never opens
  SQLite or starts a second host-core. An ownership lock also guards stale-socket
  recovery; connections, response sizes, import concurrency, and deadlines are bounded.
- The socket exposes one operation, not arbitrary host-core RPC. Import failures
  return sanitized codes; payloads, credentials and remote stderr are not logged or
  echoed. Model/header overrides, including zero values, retain their meaning.
- Import is additive: identical copies reuse the created ID, changed input creates
  a new row, and remotely modified/deleted rows are not overwritten. A private
  bounded receipt journal stores digests, not raw settings or keys. Uncertain
  creation returns `import_incomplete` on retry instead of risking a duplicate.
- Provider state remains owned by Rust host-core and uses existing provider and
  secret storage. No database schema or RACP credential surface is added.

### 3.6 Local-Agent remote workspace tools

For locally owned remote projects, all provider configuration and model requests
remain on Desktop. Provider import is a legacy remote-Agent operation and is not
used by this project workflow. The owner-only workspace tool service accepts no
provider or credential fields and has no provider, project or session mutation
endpoint. Local host-core first applies its existing permissions and admission;
Main then sends the admitted tool request to the selected paired Host. The Host
canonicalizes the root and reuses its pure tool runner with external paths denied.
A disconnected or unsupported Host cannot redirect execution onto Desktop.

Device/session namespace isolation prevents cross-device cancellation and tool
identity collisions. Connection disposal aborts active calls; invalid or late
responses remain errors. There is no automatic mutation retry or reconnect replay.
Remote paths never reach local attachment hydration, local instruction filesystem
resolution or mutation realpath probes. Trusted extensions still register local
model providers. Their implicit workspace `pi.exec` is rejected for a remote root;
local provider helpers must explicitly supply a local working directory.

Root repository instructions are returned by owner-only `workspace/files`
`operation: "instructions"`, bounded to 32 KiB of UTF-8 file content plus an
explicit truncation notice. Selection is root-only in recognized-name precedence,
and a symlink escaping the root is skipped. Desktop validates the response and
merges it after local global defaults; remote HOME defaults and nested directory
traversal are excluded. Instruction text is untrusted repository data, not a grant
of tool, filesystem or credential authority.

Project Skill access uses owner-only `workspace/files`. The Host accepts the
selected canonical root inside the browse root or as a registered project root.
If the selected path now resolves elsewhere, reject both listing and reading
even when the new target is also a browsable project.
Only `.agents/skills/*.md` and `.agents/skills/<directory>/SKILL.md` qualify.
The caller supplies no document path, glob, HOME override or write operation.
Reject escaping links and non-regular files. Bound enumeration to 1,024
directory entries, 256 records, 128 KiB per document and 768 KiB of list
metadata; an oversized or non-UTF-8 document is skipped, an exceeded catalog
limit fails. Validate replies before use. Skill text grants no new permissions;
a missing, moved, disabled or disconnected remote source cannot redirect a call
to a local document.

Loss of a Write/Edit/Bash transport reply yields the Desktop-side
`REMOTE_MUTATION_OUTCOME_UNKNOWN` error with `retriable: false`, not an automatic
retry or a rollback claim. Readiness for browse/files does not replay tools.
Remote picker and Settings errors use allowlisted localized categories rather
than raw SSH stderr, tokens, password/private-key paths or forwarded URLs.

## 4. Authorization model

### 4.1 Role matrix

| Operation | Viewer | Controller | Approver | Owner |
|---|---:|---:|---:|---:|
| List/get visible hosts, projects, and sessions | yes | yes | yes | yes |
| Subscribe to session or host events | yes | yes | yes | yes |
| Read session history | yes | yes | yes | yes |
| Create/attach as viewer | yes | yes | yes | yes |
| Start or queue a turn | no | yes | optional | yes |
| Stop, interrupt, or cancel a session turn | no | yes | optional | yes |
| Resolve tool approval (`allow-once`, `deny`) | no | no by default | yes | yes |
| Resolve tool approval with `allow-session` | no | no | policy | yes |
| Resolve Plan/Goal approval with permission mode | no | no by default | explicit policy | yes |
| Answer an input request | no | yes | optional | yes |
| Upload an attachment | no | yes | optional | yes |
| Revoke membership | no | no | no | yes |
| Archive a session | no | no | no | yes |
| Open or use a session terminal | no | policy | policy | yes |
| Advertise relayed tools | no | no | no | yes |

**1.1 roles.** A device holds a set of roles; `owner` implies the others, and
`approver` does not imply `controller`. `session/archive` moves to `controller`.
Configuration of providers, secrets, plugins, MCP, skills, schedules, updates
and devices is `owner` only. So are plugin pages, which keep the sandbox, grants and
egress policy Desktop applies and send a device only pictures. So is Live Voice: the provider credential stays on the
Host, a call answers only the page that started it, and removing the device ends it.
So is the embedded browser: its pages carry the user's
sign-ins and may show a local file. A client receives pictures of the page and
sends only taps, scrolling, text and named keys; cookies, documents, scripts and
DevTools commands have no operation.

New devices receive `owner` by default: apps, LAN browsers and public password
sign-ins. Pairing surfaces MUST state that this allows running commands and
changing any setting. Devices paired before the upgrade move to
the nearest role: approvals on becomes `controller + approver`, off becomes
`controller`. They become `owner` only by an explicit action on Desktop.

Role checks are necessary but not sufficient. The Host MUST additionally check:

- the Session belongs to the requested tenant and Host;
- the principal is allowed to use the Session's project;
- the operation is legal in the Session state;
- the durable permission/mode policy allows the proposed action;
- the remote permission ceiling has been applied to the turn; and
- the request's expected revision and idempotency key are valid.

### 4.2 No privilege escalation through protocol fields

The following client fields are advisory only or forbidden:

- `permissionMode` cannot upgrade a durable Session policy; the only accepted
  permission-mode field is the explicit selection on a Plan/Goal `approve`,
  and it is validated against `allowedPermissionModes`;
- `admission: "queue"` cannot bypass single-turn execution; it only places a
  bounded, cancelable entry in the Host queue;
- `workspaceRoot` cannot replace a Host-owned project binding;
- `toolName` cannot select a tool outside the Host catalog;
- `confirm` cannot replace an approval request or create an approval result;
- `providerApiKey`, secret values, and secret references cannot be supplied in
  a turn payload; and
- a client cannot claim another `principal`, `agentName`, `connectionId`, or
  `clientConnectionId`.

For legacy remote-Agent sessions, the Host chooses the effective model/provider
configuration from its own session and provider state. Locally owned remote
projects instead execute their model transport on Desktop (§3.6). Neither path
turns RACP into a credential relay.

### 4.3 Remote permission ceiling

A RACP turn bound by the remote ceiling runs under the lower of the Session's
durable permission mode and the Host's configured `remoteMaxPermissionMode`,
ordered `ask` < `accept-edits` < `auto`. The default ceiling is `ask`. The
Host operator may raise it; a principal may exceed it only when the principal
holds `approver` and Host policy allows approvers to use the session's own
mode. The applied value is reported as `effectivePermissionMode` and never
changes the durable session mode.

The Agent Host derives the ceiling from the authenticated principal, never
from client input, and host-core enforces it. `session.beginTurn` records the
ceiling on the durable turn, and a queued turn carries it in its queue record,
including across a restart. Every tool authorization takes the stricter of the
session mode current at that decision and the ceiling of the turn the call
belongs to, so a later session change, a subagent's own permission scope, or
delegated work that outlives the turn cannot broaden it. A session created
while a ceiling-bound turn of its parent is running inherits no broader mode,
and a session message sent during that turn carries no broader ceiling. Such a
turn cannot arrange an automatic background-job continuation, which would
start a later Desktop turn under the session mode. A turn
whose ceiling the Host cannot record does not run, and the client receives
`PERMISSION_CEILING_UNAVAILABLE`. Existing approvals, workspace and path checks
are unchanged; anything that needs a decision under `ask` uses the existing
local approval flow.

The ceiling applies to Gateway-routed principals. A desktop device paired
through the SSH bootstrap (§3.4) holds `owner` on that Host and is exempt:
an SSH login already grants shell access to the machine, so a ceiling would
withhold nothing. Its turns report the session's own mode as
`effectivePermissionMode`. The Host policy `applyCeilingToPairedDevices`
(default off) re-applies the ceiling to paired devices for an operator who
wants every remote turn to start at `ask`.

In **1.1** the Desktop Host, which serves the LAN and Public WebUI, sets
`remoteMaxPermissionMode: "auto"` and `applyCeilingToPairedDevices: true`, so
every remote turn, including an owner's, records an `auto` ceiling and keeps the
queue, delegation and continuation safeguards. `session/configure` may lower
the durable session permission mode as `controller`. Raising it, or creating a
session with a mode above Ask, also requires `approver`; otherwise an
operator could approve its own tools by selecting Auto. No turn parameter can
raise the mode. A session without a mode of its own follows the user's default,
and clients are shown that resolved mode. `extension/commandRun` starts only a
command the user's trusted extensions registered in that session.

`allow-session` is offered to a remote approver only when Host policy allows
remote session grants; otherwise the request's `allowedDecisions` omit it. A
session grant made remotely is the same by-tool-name grant as a local one
(frozen decision 18) and ends with the Session.

## 5. Network and transport protections

### 5.1 TLS

- Public HTTP, SSE, and WebSocket endpoints MUST use TLS 1.2 or newer; TLS
  1.3 is preferred. A reserved gRPC binding inherits the same rule.
- A `aiuo-host` bound to loopback and reached through an SSH port forward MAY
  accept plain `ws://` when both the bind address and the peer address are
  loopback and a valid device token is presented; the SSH channel provides
  confidentiality, matching the loopback rule of ADR 0203. Any other non-loopback
  bind requires TLS.
- **1.1 native profile.** On any non-loopback bind, a native client MUST use the
  Noise channel ([ADR](../../adr/racp-native-secure-channel.md)). It provides
  confidentiality, integrity and Host authentication and satisfies the TLS
  requirement on a LAN or private VPN. There is no plaintext fallback.
- **LAN browser exception.** A LAN browser uses plain HTTP and `ws://`. The page
  itself is unauthenticated, so nothing it runs can fix this. An attacker on the
  path can read the traffic, take the cookie, or alter the page and act with the
  device's full role. The product owner accepted this risk on 2026-12-29,
  including for the default `owner` role. The listener is off by default, binds
  one chosen address, and the pairing dialog states the risk.
- The production Host link MUST use mutual TLS or an equivalent device-bound
  authenticated channel.
- Certificate validation MUST include hostname or service identity validation;
  disabling verification is not a development shortcut supported by the
  product.
- WebSocket upgrade credentials, header or cookie, are validated before
  accepting the connection.

### 5.2 Origin and cross-site controls

- The Gateway maintains an explicit browser Origin allowlist per tenant and
  checks it on every WebSocket upgrade and SSE request from a browser.
- Local-only endpoints bind loopback and validate loopback Origin as required
  by ADR 0203.
- Cookie-profile sessions use `SameSite` protection and a CSRF token on every
  mutation, including mutations sent over an already-open WebSocket.
- **1.1** checks Origin once, on the WebSocket upgrade, for the direct cookie
  profile: it MUST be present and equal the serving origin. With
  `SameSite=Strict` this replaces the CSRF token on socket mutations. HTTP
  sign-in, pairing and sign-out routes keep Origin and CSRF checks.
- A bearer token in a URL is always rejected.
- CORS exposes only the required methods, headers, and response types.

### 5.3 Request binding and replay protection

Every mutation carries a principal-bound idempotency key. The Host stores the
key and result for at least the active turn lifetime and rejects reuse with
different payload bytes. A Gateway retry MUST preserve the key and trace
context.

Requests with an expired route context, stale session revision, or revoked
connection fail before they reach the Agent runtime.

### 5.4 Public WebUI reverse proxy profile

The [Public WebUI](../../adr/public-webui-reverse-proxy.md) is a dedicated
direct-to-Desktop browser surface, not a Gateway. In **1.1** it serves `RACP-WS`
on the same loopback listener and a password sign-in creates an `owner` device
by default. The bind, authority, proxy, password, retry and 12-hour session rules
below are unchanged; the proxy must also forward WebSocket upgrades.

- Bind only `127.0.0.1`. Require a loopback peer, one valid Host authority
  and `X-Forwarded-Proto: https` overwritten by the local TLS terminator.
  Do not trust forwarded hosts, and never treat a client address as
  authorization: the rightmost valid `X-Forwarded-For` entry, which the
  trusted proxy appends, only selects the password retry bucket. Without that
  header every request shares the loopback bucket. No static external address
  list is required. Compare Origin to the HTTPS origin of the current Host,
  including any non-default port. Only GET may omit Origin. Do not rewrite
  Origin, enable cross-origin reads, accept LAN codes or relax LAN guards.
- A password must have at least 15 code points after trimming for the length
  check and at most 256 UTF-16 code units. Verify the original input. Persist
  only a versioned port, random 16-byte salt and 32-byte scrypt verifier
  (`N=65536, r=8, p=2`) in a separate private file. No passwords in URLs,
  admin responses or logs. Bound login bodies to 4 KiB. Allow one verification
  at a time and limit each client address to five failed passwords in a
  rolling minute, answering `LOGIN_LIMIT` (429) for that address only until
  the window slides. A successful login clears that address's failures; other
  addresses, including a correct password from one of them, are unaffected.
  The failure map is in-memory only, bounded to 1024 addresses (oldest evicted
  first), and cleared by a restart or password change.
- Issue an opaque `__Host-pi_web` cookie with Secure, HttpOnly, SameSite=Strict
  and Path=/, bound server-side to the login authority. Require a CSRF token
  on authenticated writes. Keep browser sessions in memory only, for at most
  12 hours. Revoke streams with the session. Password rotation invalidates
  outstanding browser logins and all browser sessions without affecting LAN
  devices or Noise-paired phone apps.
- Public WebUI MAY also pair native apps directly over the same loopback
  listener without enabling LAN WebUI. The user supplies their public HTTPS
  domain/origin (HTTP and `ws://` URLs are rejected); Desktop encodes
  `wss://<host>/v1/racp/ws` (plus the LAN endpoint as fallback when LAN WebUI
  is also running) into the single-use `aiuo://pair#...` QR code. Native app
  upgrades on `GET /v1/racp/ws` require the proxy headers (`X-Forwarded-Proto: https`
  and valid `Host`) and authenticate inside the Noise channel using Desktop's
  sealed Host key and a single-use pairing token or device token. Persisted
  device records in `public-webui.json` hold only Noise `kind: "app"` devices
  (hashed tokens, never browser cookies); resetting the Host key revokes all
  paired apps across both LAN and Public listeners.
- Apply the same local-project, attachment and permission boundaries as the
  LAN WebUI. Public devices hold the same roles; Desktop
  may lower one per session. Auto remains subject to Desktop policy.

## 6. Workspace, file, and attachment security

1. Legacy remote-Agent requests identify a Session. The owner-only local-Agent
   workspace service identifies an owner-selected root and revalidates it (§3.6).
2. The Host resolves every tool path against that Session's durable project or
   scratch root.
3. Remote clients send attachment bytes or opaque attachment ids, never local
   absolute paths or `file://` URLs.
4. The Host validates declared size, actual size, MIME policy, SHA-256, and
   expiration before a turn can reference an attachment.
5. Attachment storage is private to the owning tenant, Host, and Session.
6. Uploads are not executable and are not automatically added to a tool root.
7. Gateway URL fetches are not accepted as an attachment source, preventing
   SSRF through a remote-control request.
8. Workspace reads and writes continue to use the current host sandbox,
   ignore rules, path checks, and permission policy.
9. Behind a Gateway the upload target is served by the Gateway. The Gateway
   enforces only the size bound, relays the bytes to the Host in bounded
   chunks, deletes its copy when `attachment/complete` succeeds or the upload
   expires, and never inspects, persists, or serves those bytes elsewhere.

The direct-to-Desktop [LAN WebUI](../01-product/03-lan-webui-mvp.md) uses the
same RACP uploads. Main writes exclusive generated files under the session's
existing scratch root and checks raster headers before considering image
inlining. The turn's existing permission ceiling and path checks still apply;
uploads never add a workspace root.

## 7. Tool and approval security

Remote control MUST use the existing host-owned tool execution path. It MUST
NOT expose:

- raw `host.proxy` calls;
- raw Rust host-core methods;
- generic Electron IPC invocation;
- reading a provider secret, and in 1.0 also setting or deleting one;
- arbitrary process spawning; or
- a remote equivalent of a disabled permission mode.

**1.1** lets an `owner` set, replace, delete and test provider secrets. The Host
never returns, echoes, publishes or logs a value, including in errors and in
idempotency records. A sentinel-secret test runs every operation and fails if the
value appears in any output. A proxy password in app settings follows the same
rule, and the Host never sends a saved one to a different proxy address. So do
MCP environment and header values. A secret written into an MCP argument or URL is
visible to an `owner`; use a header or variable instead.

Plugin manifests do not mark credentials. A text or JSON plugin setting whose key
or title names one (key, token, secret, password, cookie) follows the rule above;
any other plugin setting is visible to an `owner`. An `owner` accepts the same
permission review for an install as on Desktop, and the plugin sandbox is unchanged.
Channels that only the main window may call stay closed to every other renderer.
Main can bind one to a named `owner` operation; the local MCP control surface keeps
its fixed list and gains none of them.
An uploaded package grants what its manifest declares, as a package chosen on
Desktop does. The handlers read only finished uploads inside the Host's own upload
directory, resolved without following a link out of it.

Each operation is bound to its handler explicitly. A generic operation that
selects an IPC channel, RPC method or tool by name remains forbidden.

Approval requests contain a bounded, redacted summary. The client submits a
decision for a live request; it does not submit a tool invocation to be
executed after approval. The decision vocabulary is the local one:
`allow-once`, `allow-session`, and `deny` for tools; `approve` with an
explicit permission mode, or `reject`, for Plan and Goal contracts. The Host
verifies request id, Session id, turn id, principal role, expiry, allowed
decision, permission-mode selection, and current state in one operation.

Pending requests are Host state. Rust host-core keeps the pending permission
table; the Agent Host reads it through `permissions.pending`
so a late-attaching client receives open requests. That read is redacted the
same way as the request event and never returns tool arguments beyond the
bounded preview.

Approval lifetime is Host policy. Local desktop permission requests have no
automatic deadline and remain pending until a decision, cancellation, or
shutdown. While a remote subscriber is attached, the remote approval record
defaults to 30 minutes (D375); the operator may shorten or lengthen that
bounded remote lifetime, and a client disconnect never extends it.

An approval response that arrives after disconnect, expiry, abort, crash, or
turn completion is a no-op or a structured stale/expired error. It never
restarts the turn. The first valid decision wins across local and remote
clients; later valid responses receive the stored result.

The [LAN WebUI](../01-product/03-lan-webui-mvp.md#6-access-and-privacy-w06) is a
direct-to-Desktop profile. A paired device answers with `approval/respond` under
the `approver` or `owner` role, and Desktop can lower or revoke it at any time.
The page shows a card, with a bounded operation label and no arguments, only for
`Bash`, `Write`, and `Edit` requests of the device's own active turn. Host-core
applies the existing local request lifetime and settles the request at most once.

A remote session's catalog contains the remote Host's tools plus the tools
the paired desktop advertised for relay: its user-configured MCP servers and
plugin tools that do not require the session workspace. A relayed tool
executes on the desktop under the desktop's own plugin permissions and
confirmation rules, never on the Host and never against the remote workspace;
the Host's permission decision precedes the relay request, the Host sends only
the Agent's arguments and never a secret, and a lost relay connection fails
the tool without interrupting the turn. Provider secrets never cross RACP in
either direction; the remote Host's providers are configured over the SSH
bootstrap channel (§3.4).

A session terminal is a shell on the Host machine running as the `aiuo-host`
user with the session root as its working directory. Only the SSH-paired
owner device or a principal holding the explicit `terminal` scope may open
one; Gateway-routed principals need that scope from policy. Terminal output
is ephemeral and recoverable only from the terminal's bounded replay ring.

## 8. Gateway and tenant isolation

The Gateway milestone is unscheduled (D375). These rules bind when it is
scheduled and are retained so the contract does not drift.

- Every route is keyed by `(tenantId, hostId, sessionId)`.
- A user-local deployment has exactly one tenant, the Host itself; PI never
  operates a shared Gateway (D385).
- The first deployment is single-tenant. Routes already carry `tenantId` so a
  second tenant is an operational change, not a protocol change; cross-tenant
  isolation tests run once a multi-tenant harness exists.
- A client cannot enumerate Host or Session ids outside its signed scope.
- Gateway caches contain opaque ids and routing metadata, not provider secrets.
- A Host reconnect replaces the old connection only after identity and tenant
  match; stale links are closed.
- A tenant's rate limits and event queues are independent of other tenants.
- Logs and metrics carry tenant/host/session identifiers only where the
  retention policy permits; prompt and tool content is excluded by default.

## 9. Abuse controls and resource bounds

The Gateway and Host enforce the lower of their configured limits:

| Resource | Initial target |
|---|---:|
| Control requests per principal | 120/minute |
| Turn starts per Session | 20/minute |
| Queued turns per Session | 8 |
| Concurrent clients per Host | 16 |
| Concurrent subscriptions per connection | 8 |
| Request/event frame | 1 MiB |
| Prompt payload | 256 KiB |
| Attachment | 50 MiB |
| In-flight attachment uploads per principal | 4 |
| Event send queue | 4 MiB or 1,000 durable events |
| Open terminals per Session | 2 |

Connections that have not finished the handshake and authentication are counted
and timed separately and never use the client allowance.

Rate-limit responses include a retry hint but never disclose another tenant's
quota. Slow clients lose ephemeral events first and are disconnected with a
resumable cursor before a durable event is lost. The Host never blocks the
Agent turn indefinitely on a remote client that stopped reading.

## 10. Audit and observability

Every remote control mutation produces a structured audit record containing:

- `traceId`, `connectionId`, `clientConnectionId`, `principal`, `tenantId`,
  `hostId`;
- Session and turn ids;
- operation and outcome, including the admission mode and
  `effectivePermissionMode` of a started turn;
- authorization decision and role;
- idempotency key hash, not the raw key;
- event epoch and sequence range, when applicable; and
- error code, or approval decision with the selected permission mode.

Audit records MUST NOT contain provider credentials, raw prompt text, raw tool
arguments, raw tool output, attachment bytes, or approval secrets by default.
The runtime logger may record bounded redacted summaries under the existing
redaction policy.

Metrics SHOULD cover connection count, reconnects, authentication failures,
authorization failures, event lag, replay/resync counts, epoch changes, queue
depth, turn admission latency, approval latency, queue drops, and Host
availability.

Trace propagation uses W3C `traceparent` where the selected transport supports
it. A Gateway MUST preserve the trace id across the Host link.

## 11. Revocation and incident response

The Gateway MUST be able to revoke:

- a user session;
- a Host device;
- a client connection;
- a Session membership; and
- a pending attachment or upload target.

Revocation closes active connections, prevents new mutations, cancels queued
turns the revoked principal submitted, and leaves the Agent Host's local turn
policy unchanged. A running turn is interrupted only when the revoked scope or
incident policy explicitly requires it; revocation must not silently replay or
roll back a completed turn.

A direct Host applies the same rule to `session/revoke`. It also drops frames
that arrive while a revoked socket closes, refuses an upgrade that was
authenticated before the revocation, and cancels a turn whose admission was
still in flight.

Provider credential rotation remains an Agent Host operation. Remote clients
cannot use the control protocol to export, test, or replace a secret unless a
separate, explicitly specified credential-management capability is added.

## 12. Security acceptance gates

1. Plain HTTP and `ws://` are rejected outside an explicitly isolated local
   test harness, loopback behind SSH or the user's TLS proxy, the LAN browser
   exception, and the Noise channel (§5.1).
2. Rust host-core has no public listener and cannot be addressed by a remote
   client.
3. A viewer cannot start a turn or resolve an approval.
4. A controller cannot select an unauthorized Session, workspace, tool, model,
   permission mode, or provider secret.
5. A prompt-injected tool result cannot change the authenticated principal or
   role.
6. Duplicate mutation keys cannot create duplicate turns or approvals.
7. An expired/revoked credential cannot resume a connection or upload bytes.
8. Cross-tenant Host, Session, event, attachment, and audit access is denied
   once a multi-tenant harness exists.
9. Event replay never crosses a Session or principal scope.
10. Gateway and Host logs contain no provider secrets or unredacted tool data.
11. Slow clients cannot exhaust Host memory or stall an Agent turn.
12. Host crash, Gateway reconnect, and client reconnect do not replay an
    already-admitted execution.
13. A remote-initiated turn never reports an `effectivePermissionMode` above
    the configured ceiling, and `allow-session` is absent unless policy
    allows it.
14. Browser WebSocket and SSE connections succeed only on the cookie profile
    with Origin and CSRF checks, or on the header profile through `fetch`;
    URL tokens fail in both. Applies when the browser milestone is scheduled.
15. A relayed server-initiated approval request is answered exactly once, and
    the answer reaches only the Host that raised it. Applies when the Gateway
    milestone is scheduled.
16. A `aiuo-host` bound to loopback accepts only loopback peers with a valid
    device token; a non-loopback bind serves nothing but the Noise channel.
17. A pairing token is single-use, arrives only over the SSH channel, and
    cannot be exchanged twice or from a non-loopback peer.
18. A remote session exposes only the remote Host's tool catalog; desktop
    plugin tools and desktop MCP servers never execute against a remote
    workspace, and provider secrets never cross RACP. In **1.1** an `owner` may
    submit a secret; none is ever returned.
19. A relayed tool never executes on the Host and never receives a Host
    secret; the Host's approval precedes the relay request; a lost relay
    connection fails the tool without interrupting the turn.
20. A session terminal opens only for the SSH-paired owner or a principal
    with the `terminal` scope, with its working directory inside the session
    root.
21. An SSH login password is supplied only by the user, reaches `ssh` only
    through the askpass helper, is stored only encrypted, and never appears in
    a process argument list, the renderer, or a log line.
22. **1.1**: the listener refuses a header token from a non-loopback peer, a
    cookie upgrade with a missing or foreign Origin, a replayed, altered or
    wrong-key Noise handshake, and a used or expired pairing code.
23. **1.1**: an upgrade from an earlier release never makes an already paired
    device an `owner`.

## 13. Amendment history

D374 (2026-09-10) added the browser cookie/header authentication profiles,
the two accepted identity sources, the remote permission ceiling, the local
decision vocabulary, the remote approval lifetime policy, the Host link and
Gateway attachment relay rules, the single-tenant-first clause, and gates
13–15.

D375 (2026-09-10) added the SSH bootstrap pairing (§3.4), the loopback rule
for `aiuo-host` behind an SSH port forward, the ceiling exemption for
SSH-paired owner devices, the remote tool-catalog and provider-configuration
rules, gates 16–18, and marked the Gateway and cookie-profile clauses as
belonging to unscheduled milestones.

The D375 design-gate answers, recorded the same day, fixed the identity
source to the PI account service, the GitHub Releases download for
`aiuo-host`, the relay and terminal rules with gates 19–20, the 30-minute
remote approval lifetime, and the `applyCeilingToPairedDevices` policy.

D385 (2026-09-10) withdrew the first-party identity source: remote control
is user-local by construction, every credential is issued by the user's own
Host, and any Gateway is self-hosted and admits clients with those device
credentials.

D454 (2026-09-19) added SSH password authentication for the bootstrap (§3.4,
ADR 0293): the credential-handling rules above and gate 21. It relaxes
`BatchMode=yes` for a password target only, with `NumberOfPasswordPrompts=1`
and `PubkeyAuthentication=no`, and keeps a key or agent as the default path.

D696 and D697 (2026-12-29) accepted direct control of Desktop by the user's own
devices: device role sets with an `owner` default, the LAN browser plaintext
exception, the Noise profile, write-only provider secrets, the Origin check in
place of socket CSRF tokens, the Desktop ceiling policy, and gates 22–23.
