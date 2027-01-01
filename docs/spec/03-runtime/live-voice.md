# Live Voice v1

## Scope

Live Voice is an optional, app-owned real-time audio path. It is separate
from local Dictation and Host Speech, and is disabled by default. v1 supports
three explicit bindings:

| Adapter | Credential owner | Transport |
|---|---|---|
| Codex Live | Existing Codex Provider row through `VendorOAuth.resolveAuth` | Renderer WebRTC, Main-process SDP negotiation |
| Gemini Live | Google Generative AI API-key Provider | Main WebSocket and renderer PCM port |
| OpenAI Realtime | API-key Provider with a configured endpoint | Main WebSocket and renderer PCM port; GA and compat-v1 are separate profiles |

The public settings value is `liveVoice: { enabled, selectedBindingId?,
bindings }`. It contains provider IDs, model/voice choices and protocol
profile only; it never stores credentials. Existing `voice` and `speech`
settings retain their prior meaning. Host Core owns the persisted settings
JSON and merges the Live value with unrelated settings.

The voice-only Live profile does not create an Agent turn, call AgentHost or
MCP, access workspace files, execute model-generated functions, store
recordings, or persist transcripts. Transcripts stay in a bounded renderer
memory buffer for the current call. Provider delegation/function-call requests
are rejected or cause a protocol error unless the user explicitly starts a
separately scoped Live Work call; its execution and permission contract is
defined in [Live Voice Work Session Integration](live-work-session.md).

A separately scoped Live Work call may also resolve the bound session's single
open AskTool question, and only by selecting among the option labels that
question itself offered; permission and Plan/Goal approvals remain desktop-UI
decisions (see [Live Voice Work Session Integration](live-work-session.md) and
[ADR 0315](../../adr/0315-live-voice-spoken-asktool-answers.md)).

Live Voice holds no computer-use authority of its own. A spoken request can
reach the `Computer` tool only as an ordinary work request on the bound session,
executed by the Agent turn under that session's policy; minting a scope grant
stays a desktop-UI decision, which a call may ask for but never make, and the
call bar only reports that the app needs attention. Voice-driven computer use is
task delegation, not per-frame teleoperation
([Computer Use](computer-use.md), [ADR 0342](../../adr/0342-os-computer-use-capability.md)).

## Ownership and security

Electron Main owns the one-call slot, selected account, credential resolution,
provider invalidation, capture lease, cancellation, protocol adapters, network
transport and terminal cleanup. Renderer owns user interaction, WebRTC/PCM
media and transient transcript display. IPC derives ownership from the invoking
trusted main frame; payloads cannot provide an owner identity. Live events are
sent only to the frame that owns the call.

OAuth tokens and API keys remain in Main. SDP, audio and transcript content are
not logged. Main WebSocket endpoints are validated before connection and use
the configured desktop network proxy. Unsupported proxy routes fail closed.
Codex SDP negotiation stays HTTPS-only and the Gemini endpoint is third-party
and requires `wss`. The OpenAI Realtime Provider base URL is user-supplied
(ADR 0304): an `https` base URL connects over `wss`, and an `http` base URL
connects over plain `ws` only when the network guard accepts it under
`networkPolicy.mode` (`relaxed`, the default; `strict` refuses it). A plain `ws` endpoint is never sent through a
proxy tunnel; a proxied route for it fails closed with
`LIVE_NETWORK_POLICY_UNSUPPORTED`. Base URLs with credentials, a query or a
fragment are refused.
The PCM port exists for one prepared call, has bounded frame sizes and credits,
and carries no credentials.

Live and Dictation share a Main-process microphone lease. Local mute gates
capture before the IPC request; Main independently rejects muted or stale
capture epochs. Ending, renderer loss, window hide/navigation/crash, system
suspend/lock, provider change, disable and app quit stop media and close the
adapter. If renderer media release is not confirmed, Main quarantines the
microphone lease instead of reusing it blindly.

A call may instead belong to a page of a paired owner device, which then holds the
microphone and speaker ([ADR](../../adr/racp-live-voice.md)). The microphone lease,
widget and window lifecycle above do not apply to it. Locking the computer leaves it
alone; removing the device or 20 seconds of silence from it ends it.

## Interaction states

Live Voice uses four presentation states without changing the call protocol or
persisted settings:

1. **Disabled:** no Live Voice or Live Work icon appears in the Composer. The
   only enablement entry is Settings → Voice, subject to its existing developer
   mode and development-build gates. Enabling the feature does not start a call.
2. **Enabled and idle:** one Live Voice icon opens a compact preparation surface.
   Opening, closing, or expanding it never invokes prepare, requests microphone
   access, creates media resources, or contacts a voice provider. It identifies
   the exact selected binding and its readiness reason; another ready binding
   does not make an unavailable selected binding usable. Start is explicit and
   starts muted. The current Composer session is the default work target when
   present; there is no per-call work-access checkbox or mandatory target
   preselection. The user may switch targets by voice after the call starts.
   Optional bounded session-context sharing remains a separate, default-off
   consent and grants no work permission.
3. **Call in progress:** a stable global compact bar shows startup with Cancel,
   connected state with mute/unmute, End and Details, and stopping with an
   explicit Ending state. The bar is drawn by its own frameless, transparent,
   always-on-top desktop widget window rather than by AppShell: it floats above
   other applications, keeps the call visible while the user works elsewhere,
   and in-app navigation cannot hide the call controls because they are not
   inside the app window. The widget owns no part of the call: its presses are
   forwarded to the main window, which stays the owner of the microphone, the
   media and the call-scoped work, and a failure only that frame can observe is
   reported back so the bar names it.
   Playback blocking and errors, including playback-resume failure, are visible
   directly in the bar instead of requiring Details. The bar pairs the
   localized message with the verbatim `LIVE_*` error code, so a failure whose
   code has no localized message is still attributable from a screenshot or
   bug report; the raw reason behind that code never reaches a view and stays
   in the redacted `provider` log instead. Non-terminal action or
   missing-work-binding warnings do not falsely say the call has stopped.
4. **Details open:** an explicitly opened secondary surface contains the
   transient transcript, provider identity, and any scoped work actions and
   results. Startup and connection never open it automatically. Close, outside
   press and Escape dismiss only this surface, not the call, and return focus
   to an available trigger. The compact bar remains the call-control surface.

Cancel, End, feature disable, and automatic termination retain the stopping bar
until both Main termination and renderer media cleanup have settled. A Main
terminal event alone is not proof that local media has been released. An
unconfirmed release remains an observable error, suppresses another Start
until the app is restarted, and stays visible because Main has quarantined the
microphone lease. Hiding or dismissing the UI cannot clear that quarantine.
Turning the feature off removes idle entry points, not pending cleanup
visibility. In-app page/session navigation is distinct from renderer
navigation or loss, which keeps its existing termination policy.

The configurable Live Voice toggle shortcut deliberately starts a call
directly from idle and ends an active call, preserving the existing shortcut
contract. Its initial work target is the current Composer session, when
present; it does not inherit a preparation surface's context consent.
The startup-cancel shortcut (Escape by default) cancels startup only if an open
popup has not consumed that key. Escape never ends a connected call.

## Calls and media

The call state is `preparing → acquiring-mic → negotiating/connecting →
connected → closing → ended|failed`. A request ID makes prepare idempotent and
allows cancellation before a call ID arrives. Every startup, handshake,
heartbeat, interruption acknowledgement and release wait is bounded. There is
one active call per desktop instance; a later call is an explicit user action,
with no automatic provider, model or billing fallback.

Codex Live uses its dedicated Codex OAuth endpoint and WebRTC answer exchange;
its browser data channel only handles normalized protocol events and the
unsupported-delegation response. It does not use public GPT-Live session
events. Gemini Live waits for `setupComplete` before sending 16 kHz mono
PCM16. Gemini work tools use its OpenAPI Schema subset, excluding
`additionalProperties`; OpenAI retains its strict JSON Schema and Host argument
validation stays strict for both. Gemini closes with codes 1002/1003/1007/1008/1009
are protocol failures rather than network failures. A close or transport error
rejects pending setup immediately and reports one root cause. Its code and UTF-8
reason go only to the redacted provider log; connection rejections, call views
and Renderer controls carry the public error code without raw provider content.
Realtime waits for `session.updated`, sends 24 kHz mono PCM16, and
selects an explicit GA or compat-v1 wire profile. The supported models and
voices are editable per binding; defaults are candidates, not claims of
account access or service availability.

PCM capture uses an AudioWorklet with the actual `AudioContext.sampleRate`, a
stateful anti-aliasing resampler and bounded 20 ms worklet frames. PCM output is
queued in a separate playback path with per-item played cursors; interruption
advances a playback epoch and drops stale queued audio. If browser playback is
blocked, the compact call bar offers a user gesture to resume it and reports
resume failure there. Input never loops back to local speakers.

Mute, barge-in and end are distinct actions. Mute gates only new input and
keeps provider output available. Codex uses its provider-native full-duplex
media behavior; Gemini interruption resets its local output queue; Realtime
uses the played cursor to cancel and truncate its current response. Ending
stops all local tracks, playback and ports before releasing the lease.

## Settings and compatibility

Voice is a regular Preferences destination in both development and packaged
builds: no Experimental badge, no developer mode, no build gate. Live Voice
remains off by default, and enabling the setting does
not start microphone capture. Composer offers an Open settings action when
setup or account recovery is needed. Cloud sync and Remote Hosts retain their
separate development-only gates.

Account-list loading, failure with explicit retry, and an empty compatible
account list are distinct states. A loading failure never clears saved bindings.
The settings page links to the existing Model configuration destination for
account login and management, from the enable card's heading line rather than
from a control among its rows. Call errors distinguish missing authentication,
account access denial, unsupported protocol, network/rate limits and microphone
failures without displaying provider response content or credentials.

The Voice settings destination exposes only Live Voice: users can bind an
existing compatible Provider, choose the next-call binding, and set model, voice
and Realtime profile. An account card with no bound provider shows only its
picker; the next-call, model, voice and profile rows appear with the binding
rather than as empty disabled controls. A currently active binding cannot be
rewritten while its call is running. Turning Live Voice off ends the call.
Provider credentials stay in the existing Provider/secret or VendorOAuth
systems. Legacy local Dictation
settings and its Composer entry are hidden; existing `voice` values and the
underlying Dictation capability remain unchanged and are not deleted or rewritten
by the UI. Old settings with no `liveVoice` value read as disabled with no
bindings.

The retained Dictation service sends controller state and model download
progress to the main window on `IPC.event.voiceStateChanged` and
`IPC.event.voiceModelProgress`, respectively. Both use the existing preload
allowlist; neither enables a hidden UI entry or a Live Voice session.

When the hidden local Dictation capability loads an STT model, it releases the
model after ten minutes in a terminal phase without a new recording. Starting a
recording cancels a pending unload; a later recording lazily reloads the model
from its on-disk cache. This changes idle memory use and the first-recording
latency after a long idle period, but does not alter Dictation settings or the
downloaded model files.

Live DTOs and IPC contracts live in `packages/shared`. Pure wire parsing and
PCM math are exported only from `@pi-desktop/voice-runtime/live`; they do not
enter the old local transcription runtime. Electron Main remains an
orchestrator and does not transfer credential or storage ownership.

## Verification and limits

Automated coverage exercises PCM encoding/resampling, provider message
parsing, owner checks, prepare/connect/mute/end, request cancellation,
active-binding write protection, transcript bounds, reject-only delegation,
and mutual exclusion with Dictation. Desktop UI tests and targeted Electron
process tests cover the user path when available. A green fixture suite does
not certify real provider access or account entitlement.

Codex endpoint/model/voice details follow the referenced Piwin snapshot and
are not a public API stability promise. Gemini and OpenAI Realtime require a
compatible model, account and endpoint. Real-account calls, microphone
permission prompts and hardware playback must be reported separately from
automated fixture results; they may incur provider usage and require explicit
user authorization.
