# LAN WebUI MVP: a companion to the running desktop

**Status: MVP implemented behind an off-by-default Desktop setting; real-device
acceptance is still open (see §9).** “MVP” here
means the first release of the WebUI, not the frozen [Desktop MVP](../00-baseline.md).
It does not schedule a public Gateway or change the existing SSH or loopback MCP
profiles. The [remote rollout](../06-delivery/07-remote-control-rollout.md) and
[ADR 0205](../../adr/0205-remote-agent-control-boundary.md) remain in force.

## 1. Release promise

A person leaves PI-Desktop running, pairs their phone on the same Wi-Fi, picks
an **existing** project, creates a session in it, and sends a message. They can
put the phone away, return to the same conversation on either device, and
organize it. This is not screen sharing: choosing a project on the phone must
never switch the desktop user's current project, session, draft or scroll position.
A computer browser on the same LAN can use the same interface.

The following are **P0 release requirements**, not optional polish. Scenario
numbers refer to the [WebUI acceptance catalog](../06-delivery/e2e/live-and-remote.md#lan-webui-mvp-acceptance).

| ID | What the user must be able to do | Acceptance |
|---|---|---|
| W01 | Enable intentionally, pair over the LAN, disconnect or revoke | E2E-269, E2E-274 |
| W02 | Find, switch and organize existing shared projects | E2E-270, E2E-274, E2E-275 |
| W03 | Find, create, rename, pin, archive and restore sessions in the right scope | E2E-270, E2E-271, E2E-275 |
| W04 | Continue a real desktop chat, see progress, decide eligible tool requests when authorized, send file attachments, answer ordinary questions and stop work | E2E-271, E2E-272, E2E-277 |
| W05 | Move between clients, refresh or reconnect without losing or repeating work | E2E-270, E2E-271, E2E-273 |
| W06 | Follow the Desktop permission mode, decide eligible tool requests by default, and manage device access on Desktop | E2E-269, E2E-272, E2E-274 |
| W07 | Complete the journey on a phone, with a keyboard or screen reader, and with long histories | E2E-276 |
| W08 | Retain existing names, organization, transcripts and local behavior across upgrade and disable | E2E-275 |

## 2. Enable, pair and leave (W01, W06)

1. On Desktop, **Settings → System → LAN WebUI** shows the service off on a
   fresh install. The user chooses an IPv4 interface address (or loopback)
   from the candidates: RFC 1918 private ranges plus the RFC 6598 shared/CGNAT
   range 100.64.0.0/10 (WireGuard tunnels such as Tailscale/Netbird), and
   port, and sees the exact origin after starting. Bind only the selected
   address; never fall back to a wildcard, another adapter, or public
   exposure. IPv6-only networks are outside this first release.
2. **Transport decision (product owner, 2026-11-25): plain HTTP on the LAN; no
   certificate or HTTPS validation in the MVP.** Traffic on the local network is
   therefore not encrypted, and the settings copy says so. In place of TLS the
   listener rejects any request whose `Host` is not the bound origin (DNS
   rebinding) or whose `Origin` is foreign, requires a CSRF token on every
   authenticated mutation, and serves a restrictive CSP. Adding HTTPS later must
   not change the browser API.
   Use the displayed address directly on a trusted LAN or private VPN. The LAN
   listener does not support proxies; forwarding headers grant it no trust.
   Use the separate Public WebUI listener below for reverse proxy access.
   For a rejected browser navigation to `/` or `/index.html` requesting HTML,
   return a non-cacheable, script-free 403 page with `FORBIDDEN_ORIGIN` and
   connection guidance, without reflecting the request or revealing the bound
   address. API errors retain their JSON code. The browser explains the same
   restriction if the proxy passes the page request but pairing fails the
   Origin check. No pairing attempt is consumed by a rejected origin.
3. Once the listener is on, **Add device** shows the address and a copyable
   one-time 6-digit code. For a LAN address, Desktop generates a QR code locally.
   Scanning opens the browser with the code prefilled, not submitted. The
   dialog discloses access to local and temporary conversations, the Desktop
   permission mode, and eligible tool approvals. A valid code immediately
   issues the device cookie. No project data is sent before pairing. Each
   code lasts five minutes at most and is invalidated after use
   or five failed attempts. Only Desktop can generate a code. The browser accepts
   pasted digits with spaces, dashes or full-width forms and does not consume
   attempts for malformed input or duplicate submits while pairing.
   **Phone app** in the same dialog shows a different QR code for the installed
   app. It carries the Host key and a single-use token that expires after five
   minutes, and the app connects through an encrypted channel
   ([ADR](../../adr/racp-native-secure-channel.md)). A paired app stays paired until
   it is removed or the service is turned off, and keeps its pairing when the
   computer's address changes. **Reset app key** removes every paired app and
   leaves browsers alone.
4. Devices shows the label and last activity of each paired browser. **Remove**
   and browser sign-out invalidate that device's cookie and streams. Turning
   off in Settings closes the listener and revokes every pairing. The next
   launch stays off and retains only the last binding for manual enablement.
   Closing a browser tab is not sign-out.
   Each device has an access level: **View only**, **Operate**, **Operate and
   approve** or **Full control**. New pairings get Full control, which the pairing
   dialog states. Desktop can lower it at any time, and an open connection closes
   at once. Pairings from before access levels move to the nearest one.
5. Minimizing or hiding Desktop does not stop the service. Phone backgrounding,
   Wi-Fi loss or closing a tab does not stop it. A browser cannot generate a
   pairing code. Sleep makes
   Desktop unreachable. Quitting Desktop closes the listener. On its next launch,
   Desktop tries the last explicitly enabled address and port, and the same
   browser can reconnect without a new code while its pairing is valid.
   An unavailable address or port leaves the listener down without changing
   the saved preference. Settings shows the cause and lets the user retry or
   turn it off. Selecting a different binding requires fresh pairing. Do not
   promise active turns survive process exit.

Show actionable failures on the side that can fix them: no eligible interface,
port occupied, client isolation/firewall,
wrong/expired code, device limit, revoked device or desktop offline. A phone
unable to reach the Host cannot diagnose why; offer the address and local
network checks, not a false claim that the desktop quit. Never open firewall or
router ports, use UPnP, or set up a tunnel automatically.

Desktop administration stays on the main-window-only LAN admin IPC channel.
The payload-free `lanWebUiChanged` event asks the renderer to refetch after
listener, code or device changes. `POST /pair` returns `{ state: "paired" }`
and sets the session cookie in the same response. `/pair/status` checks an
already-established cookie for older browser tabs; there is no pending state.
`GET /session` retains the former access flags as fixed compatibility metadata.

### 2.1 Public WebUI via a same-machine HTTPS proxy (W01, W06)

**Settings → System → Public WebUI** is independent of LAN pairing and off
unless explicitly enabled. Choose a loopback port (default 37181, range
1024–65535) and confirm a password. Do not ask for an external address or
provide a tunnel. Display the copyable upstream, proxy requirements and the
scope of access. Any HTTPS domain or IP and valid external port may be used.
The operator supplies a dedicated HTTPS site at `/` and a trusted proxy on
the Desktop computer. Never publish the LAN pairing port.

The main-window `public` admin actions start, stop, retry, change the password,
revoke a session or change its access level. The optional
`publicAccess` view has only enabled/running state, port, devices and error;
older LAN clients can ignore it. Store the opt-in and password verifier
separately. Restore the exact loopback binding on restart, never fall back
to a different interface or port. A failed restore can be retried or disabled.
Turning access off forgets the verifier and does not touch LAN state.

`GET /session` advertises `X-PI-WebUI-Auth: password` even on 401 for this
listener. The HTTPS browser submits `POST /login` with a password and optional
device label instead of a code. Success returns the same paired state and
WebUI access as LAN, including Full control by default.
This is not read-only access and does not override Desktop Auto mode. Public
sessions last at most 12 hours, do not survive a Desktop restart, and end on
sign-out, revocation, password change or disable. Only a password change or
disable prevents reuse of a known password. See the [security profile](../05-security/02-remote-control-security.md#54-public-webui-reverse-proxy-profile).

The listener limits password retries per client address: five failures in a
rolling minute answer `LOGIN_LIMIT` (429) for that address only until the
window slides, and a successful login clears that address's count. The count
is in-memory only, bounded and cleared by a restart or password change; other
addresses, including a correct password from one of them, are unaffected. The
proxy must append the real client address to `X-Forwarded-For`; without it
every client shares the loopback bucket. Settings shows an error left by an
earlier action only outside the password dialog, which reports its own
attempt's result.

## 3. Projects and sessions (W02, W03)

| Surface | Required behavior |
|---|---|
| Projects | Show all eligible local desktop projects, including closed or archived ones and projects added after pairing, not just the visible sidebar. A logical multi-root group is **one** project. Search by display name across the catalog, switch, rename the display name, pin/unpin, archive/restore. Show pinned first, then recent; distinguish “no local projects”, “no matches” and “no sessions”. Do not show absolute paths. |
| Project sessions | Enter a project to see its sessions; search by title, open history, rename, pin/unpin, archive/restore. Show running, waiting, interrupted or failed status from the Host. Stable IDs, not names or list positions, distinguish equally named records. Use bounded pages; search is not limited to the first loaded page. |
| New in project | A project's **New session** targets that explicit project, even if the desktop or a second tab is viewing another. Use desktop defaults and the normal local Agent. Only reuse an existing empty conversation if it meets Desktop's pristine, same-scope reuse rule; never attach to a running session or another pending submission. Double-tapping one intent cannot create two sessions. |
| Temporary | Any paired device can list, organize and continue ordinary temporary conversations and create one through the Temporary conversations entry. A temporary conversation has no project and uses normal temporary workspace isolation. It never inherits the last Desktop project. |
| Archive | Archiving is reversible organization, not deletion, cancellation, folder movement or transcript modification. Inspect archived items via an explicit filter without restoring them. Restore an archived parent project before creating or sending; restore an archived session before sending. A conversation whose project is archived stays readable, names the project as the record to restore, and offers no Send or Queue; the parent's archive is reported separately from the session's own flag. Send and queue check the current archive state at admission, so a stale tab starts no turn. Restoring a project preserves each session's own archive/pin state. Decline a web archive if the target session, or a project descendant, is running, queued, waiting for input or still being admitted from the WebUI; whichever of archive and send is decided first wins. Never stop work to make archive succeed; cancel and stop stay available for already admitted work. |

Only existing locally owned, local-workspace projects and ordinary local Agent
sessions, including PTC, Plan, Goal and Expert ones, are writable. Local-Agent projects backed by an SSH workspace,
legacy remote-Agent sessions, and sessions outside a registered project or
the Temporary scope are **not exposed**. A PTC, Plan, Goal or
Expert session names itself in lists and in the conversation bar (`mode`) and
takes messages and decisions like any other; its model and reasoning level are
changed on Desktop. Never convert it to Agent or change its workspace. A session
another program writes, such as an imported one, stays `readOnly`.
Model and reasoning writes recheck the slot, including the Host's guarded
write, rather than trusting the mode previously displayed by the browser. A send
is an ordinary RACP turn under the device's role: the Host admits it as it would
one from Desktop, in the session's current mode.
A shared folder's sessions follow its primary owner for listing, archive
checks and turn admission regardless of catalog order. An exclusive secondary
keeps its existing chats visible. A secondary shared by several groups with
no primary owner is outside the WebUI catalog.
Desktop-only deletion or a change of project membership must
invalidate stale rows and deep links; do not redirect to a different session.

## 4. Conversation (W04)

- Show the project and session identity, active model label and run state.
  A new session inherits the configured desktop default; an existing one uses
  its own configuration. If no usable model exists, preserve the draft and
  point to model setup on Desktop. Never ask the phone for a provider key.
- The conversation bar's **Session context** control opens a read-only card with
  the checkout branch, the files this session changed (file name, folder, root
  label and +/− line counts) and the live todo checklist with its progress.
  Fetch it only while the card is open and refresh it as committed work
  changes; a branch alone never pops it open. Send no native path,
  parent-escaping path (show `.../<file name>`) or snapshot id. Phones show a
  full-width drop-down under the bar; tablets and larger windows anchor a
  compact card to the bar's right edge. **All N** expands the preview in place,
  each group folds, and the close control, Escape or a press elsewhere dismisses
  it and returns focus to the toggle. A failed read keeps the rest of the card
  and offers **Try again**; a session with no context says so. The browser has
  no control to change the branch, files or checklist.
- In an idle, writable local Agent conversation, tap the model chip under the
  draft to search the Desktop's configured chat models by model or service.
  The picker marks the session's saved selection and applies a new choice to
  that conversation's next turn, without clearing the draft or changing
  Desktop defaults. Keep the previous binding on failure and let the user
  reload the choices. Running, queued, waiting, archived, scheduled, and
  extension-owned sessions cannot be changed from this picker.
- Beside the model chip, the reasoning chip names the level the next turn
  applies and opens a sheet of the levels the current model accepts (Desktop
  Composer's list, including "Do not send"). It is hidden when the model offers
  a single level and follows the model picker's eligibility and idle rules.
- Page older history backwards without losing the reading position. A page
  requested before navigating away must not change the new view's messages,
  pagination cursor or scroll position. Render
  user/assistant text, safe Markdown, code and bounded tool summaries in order.
  Files and images in history are non-executable filename and size chips;
  do not fetch embedded remote images or open local files from transcript text.
- Send text or attachments once, show admission/queued status separately from streaming, and
  reconcile optimistic text with the Host record. When busy, expose a distinct
  **Queue message** action if offered; otherwise keep the draft and say busy.
  Show queued entries and allow cancellation of an authorized, not-yet-started
  turn. **Stop generation** targets the named active turn (RACP `turn/interrupt`),
  preserves partial output and never stops a different turn after a race.
- **Attach files** selects one or more local files in a writable ordinary local
  Agent conversation, including Temporary conversations. Show name and size
  and let the user remove any selection before sending. Keep those files in
  the open tab's session draft; upload only on **Send** or **Queue message**.
  A file-only message is valid. Show upload status and keep the files and text
  after a failed send without automatic replay. Keep a selection across route
  refreshes within the open tab, not across a full page reload or sign-out.
  Supported raster images use the existing model-aware Desktop transport;
  other uploads are ordinary file references for the existing tool path.
- A conversation that waits shows one card above the composer, for whatever turn
  asked, including one started on Desktop. The first valid decision or answer
  wins; a later one says the request was already handled. Only the needed role
  receives the content; other devices see that the conversation waits.
  - **Tool request** (`approver`): tool, risk, reason, asking subagent, how many
    more wait, and the arguments with command and path first (each cut at
    16 KiB). **Allow once** or **Deny**, never a session grant.
  - **Question** (`controller`): choices with their descriptions, an own answer
    for each question, **Answer** or **Skip**. A single question is the card's
    title.
  - **Plan or Goal** (`approver`): the full text, the permission mode to work
    under (Ask is preselected), **Approve and start** or **Reject**.
  - **Expert result** (`approver`): its summary, the actions the expert offers
    and an optional note.
  While the card is open the composer folds to one line without its choosers.
  A refresh keeps the card, a half-written answer, focus and reading position.
  Native dialogs and credential prompts stay on Desktop. A reload, lost
  connection or dismissed page never consents or resubmits.
- An idle conversation without a task of its own offers **Task** beside the model:
  an ordinary reply, **Plan first** or **Work on a goal**. The choice applies to
  the next message only: a Plan is entered before the send, a goal travels with it
  (`turn/start` `input.startGoal`). The conversation menu can leave Plan; the
  file is kept.
- **Changes**, in the conversation menu and the context card, opens a full-screen
  list of the files one exchange changed, newest exchange first, with every
  recorded line. A `controller` can undo one change after a second tap; a file
  that changed since is left alone and the page says so.
- **Background work** lists this conversation's subagents and background commands
  with state, duration and output, refreshed every two seconds while the page is
  in front. A `controller` can stop each one.
- A finished tool step names the tool and, on one line, its command, file or
  search; a failed step says so.
- Preserve in-progress drafts per session within the open tab across navigation
  and transient network loss. Do not silently send drafts on reconnect. Refresh
  restores **accepted** work from the Host, not a promise of offline draft storage.

## 5. Authority, consistency and compatibility (W05, W08)

The web page is another client of the **running desktop's** sessions. The
network edge is scoped to WebUI operations; it is not a way to call arbitrary
Electron IPC, `host.proxy`, local MCP, Rust RPC or SQLite. Rust remains the
only SQLite owner. No second `aiuo-host` against the desktop profile, second
transcript store, remote provider copy, or browser-owned execution/queue.

| Shared, authoritative state | Local to each view |
|---|---|
| Project/session IDs, membership, labels, pins, archives, transcripts, turns, queue, pending interactions and their resolutions | Selected project/session, route, filters, sidebar expansion, scroll, focus and unsent draft |

When a turn the WebUI admitted ends, Desktop re-reads that session's open
conversation once, so the phone's prompt appears there. Turns started on Desktop
already hold their live rows: their end re-reads nothing, whether or not the
WebUI service is enabled.

The page talks to Desktop over `RACP-WS` at `/v1/racp/ws`. It reads and organizes through
`project/catalog`, `project/organize`, `session/catalog`, `session/organize`,
`session/conversation`, `session/transcript`, `session/models`,
`session/selectModel`, `session/selectThinking` and `session/context`, and acts
through `session/create`, `turn/*`, `attachment/*`, `approval/respond`,
`input/respond` and `expert/confirmResolve`. It
refetches a view when a Host or session event arrives. HTTP serves the static
page, `/pair`, `/login`, `GET /session` (sign-in state) and `/logout`. Any other
`/v1/*` request is a page from before RACP and answers `410 RELOAD_REQUIRED`;
the pairing stays valid, so reloading the page is enough.

These views map onto existing Desktop handlers. `session/catalog` without a
`projectId` lists every visible scope (running first, then most recent; sessions
of archived projects only with `archived`), and each session carries its
display `projectLabel` (`null` for Temporary) so cross-project rows say where
they live. Catalog changes, including a pin, archive or rename made in the
Desktop sidebar, reach other clients even when they are not subscribed to that
conversation; clients invalidate and
refetch a scoped view rather than streaming every transcript. A deep link
restores only the browser's navigation, after fresh authorization.

The listener compresses text files for browsers that accept gzip. The entry page
names its scripts and styles by content version, so an unchanged file is not
requested again; other files are revalidated with an ETag. Larger `RACP-WS`
frames are compressed too. A change notice never discards a read in progress:
the page finishes it and reads once more, and a notice that changes nothing
shown leaves the conversation in place. Opening Settings does not read the
conversation list.

`session/models` returns the configured model choices, the saved
selection when it is still listed, and an opaque revision. The choices carry
only provider/model IDs and display labels. `session/selectModel` accepts
only `{ providerId, modelId, revision }` for that session.
The server revalidates session eligibility, idleness, and the binding against
the current local catalog. A stale selection returns `CONFLICT` rather than
overwriting a newer edit. The check and the write share one hold of the session
operation, which is not reentrant. See [LAN model selection](../../adr/lan-webui-session-model-selection.md).

For the same eligible conversations, `session/conversation` adds
`thinking: { level, levels, revision }`. `session/selectThinking`
accepts only `{ level, revision }` for that session; it saves the
level with the model the next turn resolves to. A level the model no longer
offers returns `THINKING_UNAVAILABLE`, running or queued work
`THINKING_BUSY`, and a moved model or project `CONFLICT`. See
[LAN reasoning level](../../adr/lan-webui-session-reasoning-level.md).

`session/context` returns the session context card's read-only
projection for a visible local session: `{ branch, detached, changes: { total,
files }, todos: { items, done, total } | null, failed? }`. Each file carries
only its workspace-relative `path` (anything outside becomes `.../name`), a
`root` label that is only a name, and line counts; snapshot ids, hunks and
native paths stay on the Desktop. Todo items carry text and status, and `total`
excludes cancelled items. The three host reads (git, file review, checklist)
fail independently, so a partial result sets `failed: true` while the rest
stays readable. The browser fetches it only while the card is open.

`session/conversation` adds what the asking device may settle now, or `null`:
`toolApproval`, `input`, `proposal` and `confirmation`. The page answers with
`approval/respond`, `input/respond` and `expert/confirmResolve`. A later decision
reports `alreadyResolved` and runs nothing.

`session/conversation` advertises `attachmentLimits: { count, fileBytes,
totalBytes }` only when uploads are supported for the session, and may include
`attachments: [{ kind, name, size? }]` on history messages and queued entries.
On Send the page uploads each file with `attachment/create`, `append` and
`complete`, then names the attachment ids in `turn/start`. Its UUID v4 key is
both the idempotency key and the id of the optimistic user row: retrying the
same payload returns the same turn, and different input on that key conflicts.
No path is accepted. An upload belongs to its device and session, and one that
no turn uses is removed after an hour.

- Mutations carry a principal-bound idempotency key; organization edits carry
  the last observed resource revision and an **explicit desired value**, not
  “toggle”. A lost reply is reconciled with the Host; a proven same-key retry
  returns the original admission/result. Different input on the same key or a
  stale revision fails, refetches, and allows an explicit new choice. Never
  blindly resend chat, append duplicate output or claim external tools ran
  exactly once when their outcome is unknown.
- Across clients a session has at most one active turn. Distinct simultaneous
  sends are distinct intents: admit one; queue the other only if its request
  explicitly allows it, otherwise report busy without dropping the draft.
  Chat can interrupt the named active turn or cancel a specified queued turn in
  its authorized session, even if it was submitted on Desktop. Neither action
  may apply to a different session or a subsequent turn.
- Change notices carry at most a session id the device may see. On any notice,
  reconnect or foregrounding the page refetches the authoritative view
  (committed messages, live assistant text, queue and pending interactions);
  it never reconstructs text by replay. Late results for an old route are
  discarded.
- On loss, mark the view stale, keep the visible draft, disable mutations, and
  reconnect with bounded backoff, also when the first connection fails. Reattach
  at once on foregrounding or network return. `UNAUTHORIZED`
  requires pairing again; scope loss clears affected data; `CONFLICT` refreshes
  the record; busy/limit responses retain the draft and honor retry hints.
  Show meaningful terminal state after a desktop restart, not endless “running”.

**Organization ownership.** Pins, archives and display names stay in the
existing Desktop sidebar record ([ADR 0016](../../adr/0016-sidebar-organization-and-multi-project-tabs.md));
logical groups keep their [host-owned identities](../../adr/0249-chatgpt-style-logical-project-groups.md).
LAN and Desktop use the same case-preserving normalized keys for project
metadata, including ordinary and extended UNC paths. Host catalog membership
and archive admission do not infer access from a case-only match.
A browser edit is written to that record by Electron Main and kept pending until
the open Desktop renderer acknowledges it, so an older sidebar snapshot cannot
overwrite it. Session and group renames go through the existing host calls.
Temporary sessions are created with no project and never inherit the active
workspace. Existing IDs, group membership, names, pins, archives and transcripts
are untouched; view-only preferences (collapse, sort, open tabs) stay private.
Stopping the WebUI removes access, not data.

## 6. Access and privacy (W06)

Follow the [code-only pairing decision](../../adr/lan-webui-code-pairing.md)
and the applicable [remote permission policy](../05-security/02-remote-control-security.md).
Successful pairing gives every device the same base WebUI access: eligible current
and future local projects, archived history, and temporary conversations.
Disclose that scope before displaying a code. Chat, Organize and eligible
tool approvals are included by default.
History may contain sensitive text the user or model already put in the
conversation; sharing is not an automatic redaction of authored messages.
Never enrich it with credential records, absolute workspace paths or raw tool
diagnostics that the safe transcript projection does not already expose.

| Operation | Available after pairing | Not exposed by pairing |
|---|---|---|
| View | Local project and temporary catalogs, safe history, activity and scoped events | Remote project metadata, paths, secrets or arbitrary file reads |
| Chat | Create, select a configured model and its reasoning level in an idle local Agent conversation, send/queue text and bounded attachments, interrupt, cancel queued work, answer questions | Host-file uploads by path, attachment downloads, shell endpoint, raising permission mode without `approver` |
| Organize | Rename, set pin, set archive/restore on eligible objects | Permanent delete, project registration/root editing, granting roles |
| Decisions (`approver`, `owner`) | Allow once or deny any pending tool request, with its arguments; approve or reject a Plan or Goal; settle an expert confirmation | Remembered grants |

Check the device credential, live resource scope, object state, and policy on
every command, page, attachment placeholder, catalog notification and stream.
Guessing an ID must reveal no more than a missing record. Revoking a device
closes its streams and rejects subsequent requests or in-flight results. The
release also requires canceling its not-started queued work. Already admitted
running work follows the Host incident policy; never silently replay or undo
it. Clear protected views on authorization loss; already seen text cannot be
remotely erased. For writable local Agent conversations, Host-core applies the
same tool policy as Desktop, including the global default for sessions set to
inherit. An Auto session allows tools according to that policy. The
Desktop Host records the maximum `auto` ceiling for every remote turn, which keeps
the durable turn and queue safeguards active. Previously queued turns keep
their recorded ceilings. If the Host cannot record the ceiling, it refuses
the turn with `PERMISSION_CEILING_UNAVAILABLE` and the browser keeps the draft.
The session permission setting can be changed only on Desktop.

Deciding needs the `approver` or `owner` role; other devices leave it to Desktop or
such a device and receive no arguments, plan text or expert summary. The session
permission mode governs when approvals are needed. Host-core resolves each
request ID once; a competing decision or cancellation wins if it removed the
request first. Ending the turn withdraws its card.

Uploads remain bound to one device and session. Main generates new paths under
its private scratch directory. Nothing overwrites a project file. Turn admission
rechecks the archive state. Files of an admitted turn, or one whose outcome is
unknown, stay under the existing scratch lifecycle so transcript and queue
references are not broken; unused uploads expire. No upload contents or
filenames enter LAN logs.

The page archives through `session/organize`, which checks the current local
catalog and only writes the same Desktop organization record the sidebar uses
(§5).

Use a Host-issued `HttpOnly`, host-only, `SameSite=Strict` cookie (no `Secure`
flag because the MVP is HTTP), exact Host/Origin validation, and CSRF tokens
for authenticated mutations. Both browser and server expire the pairing after
30 days from redemption. Desktop stores a verifier of the random cookie, not
its value, in a machine-local profile file with the listener preference and
device metadata. Pairing codes, streams and in-flight request state are never
persisted. An explicit disable, removal or sign-out is saved before it is
acknowledged. Invalid saved state is not used to open the listener. No session
credentials in URLs, local storage or logs. A QR may include the one-time
code in a fragment; the browser removes it before sending requests, and
submits it only in the pairing POST body. Serve assets locally
under a restrictive CSP; never cache authenticated data (`no-store`). Logs
record only start/stop and failure codes, not prompts, history, codes or
cookies. Bound HTTP bodies (4 KiB), prompts (256 KiB), pages (50 items) and
devices (16). The page limits attachments to 5 files, 10 MiB per file and
20 MiB total; the Host applies the RACP attachment limits. Never silently
truncate incoming files.

## 7. Phone usability and service targets (W07)

- Phone: a visit opens a new conversation (the Desktop mascot, a greeting and
  the same composer card a conversation has) in the most recent project. The
  underlined project name or “temporarily” in the greeting opens a searchable
  picker, with Temporary first and the current scope checked. It uses the
  active project catalog, not native paths. Switching keeps the new draft and
  its files without creating a conversation. The bar's menu opens recent conversations, projects, Search, the
  archive and Disconnect as a modal drawer. The conversation is created only
  with its first message, a model or a reasoning choice, takes the page's place
  in history and then sends that message or opens that chooser itself. A failed
  start keeps the draft and its files, and a retry reuses the same request, so
  one draft never creates two conversations. Projects → Sessions → Conversation
  stays usable with one hand: Browser Back returns to the prior list and
  position, New conversation and Send stay in reach, row actions sit in a
  labeled menu, and the composer stays above the keyboard and safe area.
  Desktop browsers keep a persistent project/session rail. Do not hijack
  standard browser navigation, zoom or copy.
- The first Send captures the submitted text and locks that draft and its
  files until creation succeeds or fails. Touch keyboards offer a newline;
  the visible Send button submits. When space runs short, collapse the mascot
  and greeting before hiding the project switch. Model, reasoning and task
  controls keep readable labels. Back dismisses the phone project picker
  before navigating away. Settings opens in a separate tab so the chat tab
  retains its route, draft and files without storing them on disk.
- Swipe right from the left edge for the drawer, left to dismiss. A left
  swipe on a conversation list row offers pin and archive or their inverses;
  the swipe itself never changes a record. Holding a settled message offers
  Copy and, in a writable chat, Quote. A user's message also offers editing
  its text for resending. Append to the existing draft; never resend or
  reattach history automatically. Local raster previews open full screen
  before submission. Undecodable files retain ordinary attachment controls.
- The same-origin web app manifest opens `/` standalone in supporting browsers,
  without a pairing fragment, deep link or credentials. Home-screen launch
  uses normal authentication and needs a running Host. No offline cache.
- Support 320 CSS px width, portrait/landscape, 200% zoom, visible keyboard
  focus, 44 × 44 CSS px action targets (mouse menus and wide windows with a
  mouse excepted, see below), descriptive control names and status
  text independent of color. Announce actionable state changes, not every
  token. Preserve Chinese IME composition; Enter for candidate selection must
  not submit. Ship localized controls/errors via Desktop's catalog conventions,
  with English fallback; verify English and Simplified Chinese.
- The page follows the Desktop visual system
  ([UI design system](../04-ux/07-ui-design-system.md)): the neutral
  monochrome palette, divider-free tonal tiles, stroke plus shadow only on
  floating layers (action sheet, toast, status pill), Lucide icons, and the
  shared radius, type and motion ramps, mirrored as tokens in the page's own
  stylesheet. Light or dark follows the phone's system preference. Phone-only
  deviations: 16 px reading size for answers, rows and form fields (iOS does
  not zoom a 16 px field on focus), a light page on a soft grey plate under
  white composer, sheets, drawer, fields and code cards, a New session capsule
  pinned within thumb reach on lists, a floating composer pill, list pages that lead with a large title
  handing over to the bar on scroll, and rename in the action sheet instead of
  a native prompt. Floating layers enter with a fade and at most 8 px of
  travel, so their actions are tappable from the first frame; a sheet can also
  be pulled down to dismiss. A live refresh keeps the focused field, caret and
  draft; Back restores the list scroll position and closes any open menu.
  Wider windows keep one readable column under a full-width bar, move New
  conversation into the bar, and show sheets as centred dialogs. With a mouse,
  a list of choices and the model chooser hang from the control that opened
  them, inside the window; a confirmation stays a centred dialog. Arrow keys
  move through a sheet, Tab stays in it, and Escape or a press outside closes
  it. A conversation's menu groups what it shows, what changes its course and
  how it is organized; archiving can be undone, so it is not marked as
  dangerous. Windows at
  least 1024 CSS px wide add a persistent rail beside the page, like the
  Desktop sidebar (the same contents as the phone drawer), with the open page
  marked and a secondary click opening the row's organize menu. The rail
  shows loading rows until its lists arrive, which it asks for again as soon as
  the page connects. From 768 CSS px the greeting and the composer of a new or
  empty conversation form one centred block; the first message returns the
  composer to the bottom. At 1024 CSS px and with a mouse, the
  new-conversation and search pages open with their field focused; elsewhere
  focus goes to the page title, so no keyboard opens unasked. The page drops
  its Back and menu controls, reads on Desktop's
  760 px chat column and gives the composer more room. With a mouse, the whole
  page uses Desktop density (14 px text, 32 px controls and rail rows), and
  menus hanging from a control use 30 px rows at any width; touch keeps
  44 × 44 px targets. Narrower windows and phones never show the rail.
- The project and conversation list (`#/projects`, Search in the menu) leads
  with Recent conversations across projects (running work always listed), then
  Projects with Temporary first. One search covers project names
  and conversation titles and can be cleared in place. Row menus also open on
  long-press or secondary click. Archived items sit behind one Archived entry
  per list (`#/archived`, `#/p/:id/archived`) instead of a sticky filter.
  New conversation on a list opens the new-conversation page for that list's
  project. The menu names the paired device beside Disconnect, and
  disconnecting asks for confirmation.
- A conversation names its project and run state in the header and its model
  in the composer (or the header when it is not editable). An empty one greets
  as the new-conversation page does. In an editable empty conversation the
  same picker opens a new draft in another scope; it never moves the existing
  conversation or takes its draft. Selecting the current scope only dismisses
  the picker. Read-only greetings are plain text. Answers render the safe Markdown subset
  (no HTML, no remote images, only `http(s)` links opening in a new tab);
  progress notes and tool calls before the latest reply in each exchange fold
  into one expandable summary with tool count, names and how many failed.
  The latest update stays visible; consecutive trailing calls still group together.
  Code blocks and the last
  answer of each exchange offer Copy, confirmed on the control itself (with a
  non-secure-context fallback); content that arrives while the reader watches
  fades in, while refreshes and settling records stay still. A
  sent message appears immediately and yields to the Host record, the queue
  entry, or a 30 s timeout; a failed send restores the text to the draft.
  While a reply runs without streamed text a working cue shows; the composer
  offers Stop alone until text is typed, then Queue. Jump to latest appears
  once the reader scrolls away. Send and starting a conversation wait while
  offline.
- Qualification: physical iPhone/Safari and Android/Chrome on the same LAN,
  plus desktop Chromium; record browser/OS/build versions. Qualify listener
  start, shutdown and restart on every Desktop OS advertised as supported.
- On a healthy LAN (RTT ≤50 ms, warm assets, fixture provider), test 100
  projects, 1,000 sessions and one 2,000-message history. Across 30 runs, p95
  first usable catalog and committed cross-client metadata visibility must each
  be ≤2 seconds. Initial chat fetch loads at most 100 history items, not the
  entire transcript. Do not count model latency in these targets.

### 7.0 Conversation work

- Search on the projects page also finds message text and quotes the match. SSH and
  imported tool sessions are not listed.
- A conversation's menu moves it to another project or out of one, shows its goal with
  pause, resume and remove, and for an isolated session previews and merges its
  checkout or syncs it from the project. A conflict is named and offers only sync.
- **Plugins** in that menu lists the views and panels installed plugins offer for the
  conversation's project. Each opens as a page of its own, laid out for the phone and
  used like the browser, without touching what is open on the computer.
- **Voice call** in that menu opens a Live Voice call that uses the phone's microphone
  and speaker with the computer's account, for a device with Full control. It offers
  start, mute, end, the transcript and the work the call started. Browsers allow the
  microphone only on HTTPS pages, so a plain LAN page does not show it.
- **Browser** in that menu shows the conversation's embedded browser tabs to a device
  with Full control, as pictures of the page on the computer. Tapping, swiping,
  typing, Enter and delete act on that page; the address field and the tab list open
  and switch pages. Pictures are requested only while the panel is in front.

### 7.1 Settings

A device with Full control sees **Settings** in the menu and rail. It opens
`/settings.html`, a separate page built from Desktop's own Settings components,
with a bridge that maps each IPC channel they use to one RACP operation.
Settings and uploads must work over LAN HTTP even when the browser lacks
`crypto.randomUUID`; the page uses `crypto.getRandomValues` for UUID v4 instead. It
offers **Conversation**, **Behavior**, **Models**, **Instructions**, **Skills**,
**MCP**, **Subagents**, **Projects**, **System**, **Cloud sync**, **Remote hosts** and
**Info**; a destination is added when its operations exist, and a
control without one is not shown. File dialogs and the file manager stay on the
computer. A switch at the top opens **Extensions** and **Scheduled**, Desktop's own
pages.

- A save sends only the fields that changed. The page re-reads settings and
  services after a Host notice, so changes made on the computer appear.
- Keys are entered, replaced and tested, never shown. MCP environment and header
  values appear as `********`. Saving keeps them while the server's origin or
  program is unchanged; otherwise they must be entered again.
- Vendor account and MCP server sign-in open the sign-in page on this device. One that
  redirects to the computer's own address cannot reach it from here, so the page
  asks for the final address or code to be pasted. The computer opens no browser
  and stores the credential; the page receives only progress and the account label.
- Plugins can be installed, updated, configured and removed. The permission review
  is accepted on this device, which then follows the download and can stop it.
  A package file or a Markdown skill is chosen on this device and uploaded. Loading a
  folder, creating from a template and plugin panels stay on the computer. A plugin setting whose name says it is a key, token
  or password appears as `********`; one with an unclear name is shown.
- Scheduled tasks can be created, edited, paused, run and deleted. Times follow the
  computer. A run shows its text here and opens as a conversation.
- Updates can be checked, downloaded and installed; the cache and old storage
  backups can be removed. The computer restarts for the last three, and the page
  reloads once it is back. Moving the storage directory, pairing devices, logs and
  developer tools stay on the computer.
- Computer use can be configured under **Behavior**. While the agent operates the
  computer, the page names the window and offers **Stop**, which revokes the grant
  and interrupts its turn. macOS permission is granted at the computer.
- The menu lists **Notifications**: turns that failed, as in Desktop's inbox. One
  opens its conversation; a device that can send may mark them read or clear them.
- Cloud sync can be set up, run, paused, unlocked and restored.
- Projects can be added from a folder, cloned, renamed, given folders, instructions and
  memory, and deleted. Choosing a folder browses the computer's folders here, below
  the user's home. Pins and archive are on the home page.
- Remote hosts can be paired, installed over SSH with the computer's SSH
  configuration or a password, reconnected and removed. Choosing a key file and
  opening their projects stay on the computer.
- Importing Chrome cookies needs someone at the computer when macOS asks for the
  keychain. Only profile names and counts reach this device.
- Below 720 px the rail becomes a row of destinations above the page, dialogs fill
  the window and fields use 16 px text. Theme follows the browser.
- A device without Full control gets an explanation and reads nothing. An unpaired
  browser returns to pairing.
- The listener serves the page and the renderer files listed in the build's asset
  directory, nothing else. This page's CSP also allows inline styles and its own
  fonts; scripts still come only from the serving origin. Running Desktop from the
  development server has no build, so the page answers `404` there.

## 8. Delivery and release decision

1. **Boundary (done):** a WebUI-specific edge in Electron Main calls the
   existing Desktop handlers (Agent Host turn admission, session create/rename,
   project rename, abort) and host-core reads. It exposes no generic IPC, RPC or
   SQLite access. Organization edits use the existing sidebar backup as the one
   durable record (§5). An ADR is still owed for this boundary and for the HTTP
   transport decision.
2. **Deliver the basic workflow:** implement W02–W04 against the same durable
   records, then exercise both clients together, including empty/new/existing
   projects and sessions, device revocation and a lost reply. Do not count an
   independent headless session or a mock renderer as the real user journey.
3. **Release gate:** all P0 rows and E2E-269 through E2E-277 must pass on the
   candidate, including physical iPhone/Safari and Android/Chrome on a real
   LAN. Use isolated profiles, deterministic model/tool fixtures, no real
   secrets or paid providers. This document supplies no real-device evidence.

Later slices added settings, plugins, projects, goals, the embedded browser and voice
(§7.0, §7.1). Terminal, offline sending and Plan or Goal authoring have no page yet.
There is no hosted relay, account service, direct public listener or
standalone WebUI Agent. Internet access requires the separate §2.1 profile.

## 9. Implementation status (MVP)

Code: `apps/desktop/electron/main/lan-webui/` (listener, pairing, scope checks,
workspace edge, organization owner), `apps/desktop/resources/lan-webui/` (phone
page), `apps/desktop/src/features/lan-webui/LanWebUiSection.tsx` (Desktop
settings) and `apps/desktop/src/features/lan-webui/lan-catalog-sync.ts`
(applies browser edits to the open Desktop sidebar without navigating).

| Area | Delivered | Not yet |
|---|---|---|
| W01 | Independent opt-ins for LAN code pairing and password sign-in behind a local HTTPS proxy; explicit disable revokes that profile | Built-in TLS termination |
| W02/W03 | Local projects and temporary conversations; search; archived filter; rename, pin, archive/restore with revision conflicts; new session in the explicit project; conversations of an archived project read-only until the project is restored | Reuse of an existing empty session |
| W04 | Paged history; live assistant text; send/queue text and attachments; cancel queued; stop the named turn; device-scoped one-time tool approvals with Desktop fallback, “waiting on Desktop” when the grant is off or input is required | Answering ordinary questions from the browser |
| W05 | Idempotency keys for sends, uploads and other mutations; RACP events with cursor replay and refetch; reconnect banner | — |
| W06 | Device revocation, which cancels its queued turns; Desktop permission policy for eligible LAN turns with a durable ceiling; default approvals for the initiating device; Plan/Goal and remote sessions read-only or hidden | Idle (30 min) session expiry |
| W07 | Phone-first layout, 44 px targets, English and Simplified Chinese, IME-safe Enter | Screen-reader and large-catalog qualification |
| W08 | Existing names, pins and archives keep working; browser edits survive stale sidebar writes | — |

Automated coverage: `apps/desktop/test/lan-webui-organization.test.mjs`,
`lan-webui-restart.test.mjs` (saved startup, pairing lifecycle, per-client
password retry limits and public session expiry),
`lan-webui-user-path.test.mjs` (real listener, RACP server and Agent Host over a
fake host-core; retired `/v1/*` routes),
`lan-webui-archive-admission.test.mjs` (archived-parent read-only, archive/send
ordering, refused ceiling), `lan-webui-attachments.test.mjs` (scope, limits and
file preparation), `lan-webui-tool-approvals.test.mjs`
(device and turn scoping, lowered roles, revocation, one-time decisions), and
`lan-webui-settings-user-path.test.mjs`
(isolated Desktop System settings).
The phone-size Electron Chromium journey runs separately with
`pnpm test:e2e:lan-webui` on the Electron-equipped CI runner.

## 10. Migration to RACP 1.1

The migration is complete. Where sections 1–9 describe a narrower scope, this table
and §7.0 to §7.1 apply.
[Unified control](../../adr/racp-unified-control.md) changes:

| Area | Before | Now |
|---|---|---|
| Transport | Private `/v1/*` REST and SSE | `RACP-WS` with cursor replay; HTTP keeps static assets, `/login`, `/pair`, `/session` and `/logout` |
| Access after pairing | Same base access for every device | Device roles, **Full control** by default; lower or revoke on Desktop |
| Tool approvals | Per-device switch, own turns, `Bash`, `Write` and `Edit` | `approver` or `owner`, any request the session shows, including Plan and Goal |
| Scope | Local projects and ordinary Agent conversations | Everything the Desktop user can do except the Desktop shell |
| Provider keys | Never requested | Write-only entry in Settings |

- A paired browser stays paired. It moves to the nearest role and gains full
  control only by an explicit action on Desktop.
- The pairing dialog states that Full control can run commands and change any
  setting, and that a LAN browser connection is not encrypted.
- Remote operations still never change the Desktop user's current project,
  session, draft or scroll position.
- Both listeners serve `RACP-WS` at `/v1/racp/ws`. A Public WebUI proxy must
  forward WebSocket upgrades.
- E2E-269 through E2E-277 keep passing, updated only where the table above changes
  the expected result.
