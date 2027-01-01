# Image generation and editing

The desktop exposes `AppSettings.imageGeneration` as the current default image-generation binding and `AppSettings.imageGenerationModels` as the optional list of models marked for image generation. The legacy single binding remains supported: when the list is absent, it is treated as the only candidate. A null or empty current binding means no default; host-core validates and persists both fields through the existing settings store. No schema bump is needed. A reference that no longer matches an existing provider row is not persisted: host-core drops the current binding and the matching candidate on every settings read and write, mirroring the reference rule config sync applies when it applies a bundle, so a deleted provider cannot leave behind a default the runtime must reject. Each candidate is independent of the conversation default and references an existing enabled API-key or no-auth provider and one of its configured models.

## Configuration

Saving a provider confirms the provider was saved or updated, including when
image capabilities were marked or unmarked. It must not claim that an image
model was selected after deselection. Choosing an image default from the
summary menu retains the image-selection confirmation. A pick the menu can no
longer offer — the stored candidate list changed between the menu rendering and
the click — reports that the image model could not be saved instead of silently
keeping the previous default.

Model Advanced exposes **Set as image model** alongside the image and document
attachment capabilities in the model capability group, not as a separate control
row. The checkbox is multi-select: saving a provider persists every checked model
in `imageGenerationModels`; Cancel leaves settings unchanged. Saving candidates
does not replace the default conversation model. Unchecking every image model on
the provider that holds the current default clears that default, even when
another provider still has a runnable candidate. The Models page drops the check
and does not select the other candidate automatically. Unchecking the current
model while another model on the same provider stays marked moves the default to
the first runnable marked candidate. The unmarked model is available for chat
again after saving and reopening settings. Saving another provider preserves a
still-runnable image default.

The **Image generation model** row in Models settings stays visible. With no
candidates it points to **Set as image model** in the provider's model settings.
With candidates but none runnable it shows **Currently unavailable**, even if no
default is selected. Neither state shows a picker. With runnable candidates the
row shows the selected provider and model, **Not configured** if no default is
selected, or **Currently unavailable** if the selected candidate cannot run. The
picker lets the user choose a runnable candidate without silently changing the
default. A candidate whose provider row is gone is dropped from the stored list on
the next settings read or write. A signed-in ChatGPT (Codex) account is eligible
for its own image model, which its provider row offers next to the models it
configures; every other OAuth account is not, and there is no fallback.

Only a pure image-generation endpoint is excluded from the default conversation picker, provider quick-default action, and Composer model menu; a marked model that also supports conversation keeps its chat eligibility everywhere, because the image binding is host-owned and independent of the conversation route (#2253). A pure image-generation endpoint is recognized by a model id its family reserves for image generation (for example `gpt-image-*`, DALL·E or Imagen ids) or by published output modalities that name no text output; unknown custom metadata stays chat-eligible. Other providers with the same model ID remain independent. Existing conversation bindings and history are preserved; a conversation still pinned to a pure image candidate must select a chat model before sending. Runtime launch rejects a marked pure image-generation model before inference.

The marking checkbox has localized help explaining chat/default-menu exclusion
after saving and distinguishing image generation from image input. A marked model
also carries an image-model badge in its collapsed settings row. Unknown custom
models remain manually configurable; the help asks users to mark only models
their endpoint supports for generation (#1789).

### Provider model removal

Saving a provider after explicitly removing a configured model also removes
that model's image candidate, even if the image capability checkbox was not
touched. If it was the active image default, clear the default, even when another
runnable candidate remains on this or another provider. Cancel preserves
both the provider models and the image settings. Legacy single bindings follow
the same rule. Unchanged image selections retain the ordinary provider-save
path. External provider changes can still leave an unavailable binding visible until the next settings read or write, which drops a binding whose provider row is gone.
The existing chat-default repair still runs if the saved provider no longer
contains its selected chat model; otherwise the chat default is preserved.

## Agent contract

`GenerateImages` is an Agent-mode tool accepting an `items` array. Each item
requires `prompt` and may include `count`, `images` and output controls:

- `size`: `auto` or `WIDTHxHEIGHT` pixels. GPT Image 2 family dimensions must
  be divisible by 16, at most 3840 per edge, at most 3:1 in either direction
  and 655360–8294400 total pixels. OpenRouter Chat does not take exact pixels.
- OpenRouter `resolution` (1K/2K/4K) and `aspect_ratio` (e.g. 9:16) can be
  combined instead of `size`. GPT Image 2 requires pixels rather than a tier.
  Chat uses `image_config.image_size` and `image_config.aspect_ratio`.
- `quality`: auto/low/medium/high/xhigh/max (Codex up to high); `background`:
  auto/opaque/transparent except on OpenRouter Chat; `output_format`:
  png/jpeg/webp on OpenAI Images and OpenRouter Images. Transparent JPEG is invalid.

Controls apply independently to all variants and edits. Omission preserves
provider defaults including Codex `size: auto`. Malformed arguments reject the
batch. Known route incompatibilities fail only the affected item before sending;
other model limits are enforced by the provider. Never retry with fewer controls.
Successful results include actual `width` and `height` when readable from the
image header, not the requested size. Preserve original bytes even on mismatch.
`count` defaults to 1. Both distinct prompts and same-prompt variants are supported,
with 1–10 output images total. An optional `images` array supplies 1–4 local source
files per item for editing; a previous generated path supports iterative edits.
Prompt length is bounded at 32,000 characters. Unsupported or excessive input is
rejected rather than truncated. Plan and Goal cannot execute the tool.

Without a configured image binding the tool returns `IMAGE_NOT_CONFIGURED` and
points to **Settings → Models → Image generation model**. The message explains
that MCP image tools are separate and do not serve as this tool's backend.

The bundled `pi-desktop/imagegen` skill is discoverable in ordinary sessions and
loads through the existing Skill tool. It teaches prompting, batches, reference
edits, preserving originals, partial-failure handling and project asset delivery.
It does not grant permission or carry credentials.

The trusted desktop bridge first calls host-core `tools.execute` with the same
identity, arguments and permission scope. Host-core applies the existing high-risk
tool policy and returns authorization only. The bridge executes the image service
only after approval. The host authorization audit is distinct from the actual
sidecar tool result. Runtime cancellation reaches both pending approval and the
network request; host loss or sidecar disposal aborts local work.

## OpenAI Images adapter

Only OpenAI-compatible Images is supported. A root base URL acquires `/v1`; an
explicit path prefix is retained. Generation uses `POST images/generations` with
`model`, `prompt`, `n: 1`. Editing uses `POST images/edits`, multipart image files,
the prompt, model and `n: 1`. No browser mask editor is included. A configured
service may implement generation without editing; its error is reported without
silently switching to generation or another model.
For exact DALL-E 2/3 model IDs, generation requests explicitly ask for
`response_format: b64_json`; the same form field is used for DALL-E edits where
supported. GPT Image and unknown compatible model IDs omit that parameter.
Editing retains binary multipart uploads (`image` for one reference, `image[]`
for multiple), with the transport generating the Content-Type boundary.

Each batch snapshots the binding and provider before dispatch, uses two workers,
and returns results in input order. Each output has a 180-second request budget.
Requests are never automatically retried. Authentication failure stops queued
work. Cancellation stops queued work and aborts active HTTP; it cannot promise the
upstream provider stopped processing or billing. Completed output files survive.

Responses accept exactly one Base64 image or HTTPS image URL per request. JSON and
download bodies are bounded; image files are capped at 16 MiB and restricted to
PNG, JPEG and WebP signatures. Direct downloads use checked, pinned DNS addresses,
reject redirects and metadata destinations, and never receive provider headers.
When the app's session resolves a proxy route for the image URL (system proxy,
custom proxy, or PAC) — or when Settings > General > Network explicitly enables
proxy fake-IP support for a benchmark-range answer — the download uses the app's
proxy-aware transport instead of bypassing the proxy with a direct pinned dial;
cloud metadata, redirects, and provider headers remain blocked.
Input edits accept the session project, that session's scratch directory and the
attachment store after realpath containment. Each edit input set is capped at
32 MiB, with a 64 MiB input cache budget for the batch. Credentials remain outside the renderer and tool results.

## Results and recovery

Successful results appear in one rounded image card. A batch with multiple
successful images has a thumbnail strip beside the selected image; selecting a
thumbnail updates the card and its download target without hiding failed-result
messages. The strip remains reachable in narrow windows. Opening the card shows a
lightbox over the dimmed conversation. A thumbnail strip allows direct batch
selection alongside previous/next and keyboard navigation. The viewer offers
zoom, fit, and a way to open the existing file panel. A click outside the image
and controls closes it. Selecting another thumbnail commits the selection with
the new image.
Switching between loaded images keeps the card and viewer image visible without a
blank placeholder frame. The viewer keeps fitted dimensions stable while the
next image decodes, and the latest navigation wins during rapid input. The selected
thumbnail uses a light gray ring. Viewer selection remains selected in chat after closing.
A bounded
preview can be downloaded from the card or viewer using a safe MIME-derived
filename, or copied to the system clipboard from the card or viewer. Copy is
offered by a button, by right-clicking the image itself (a menu with Copy
image and Download that replaces the turn menu on the image), and by
Cmd/Ctrl+C in the viewer when no text is selected. Copy writes PNG bytes; JPEG
and WebP previews are re-encoded to PNG in the renderer. The card reports the
outcome by toast; the viewer is a modal top-layer dialog, so it reports the
outcome inline in its header and portals its menu into the dialog. The viewer's Show in folder action uses the contained `fs/reveal`
path. A missing or unreadable preview has no download or copy action; revealing a
missing file reports an error. These actions do not move or overwrite the
original scratch file.

The same viewer implementation also serves transcript images (local and
remote Markdown images and user image attachments, see
`docs/spec/04-ux/08-component-spec.md`); this gallery keeps its own labels
("Generated image N"), download names, and behavior.

The renderer owns successful-result previews in the conversation. The bundled
imagegen skill confirms generation in text and reports failures, but does not
embed those same result paths as Markdown images; doing so duplicates the
renderer preview.

Each result records index, status (`succeeded`, `failed`, `cancelled`), successful
path/MIME type or a safe error code. After a compatible provider returns an image
URL, DNS and HTTP download failures (including an explicitly enabled fake-IP
transport) report `IMAGE_DOWNLOAD_FAILED` instead of `IMAGE_REQUEST_FAILED`;
cancellation, timeout, unsafe URLs and image-size errors retain their existing
codes. Neither the raw URL nor socket error is reported. An image host's HTTP
401/403 does not cancel later generation operations as a provider authentication
failure. A failed download does not mean the provider failed to generate the
image or did not charge for it; do not automatically retry generation.
For HTTP failures from the generation provider, bounded JSON responses
(up to 16 KiB) can supply optional `providerCode` and `errorMessage` fields.
Only retain the redacted diagnostic text (up to 1024 characters), never the raw
body or headers. Display it as untrusted plain text next to the stable code.
Missing or malformed diagnostics leave the code-only behavior unchanged.
New files get unique names in session scratch;
editing never overwrites its source. The tool result and transcript retain file
references, not Base64. Existing bounded image reads and file viewers serve previews.
Thrown local-tool errors preserve stable `errorCode` values across the real
sidecar RPC boundary, independently of ordinary structured tool-result failures.
Existing RPC code, message and data are retained; arbitrary Error properties
are not serialized. The sidecar receiver exposes the code alongside its data.
Successful images and per-item failures render even when only part of a batch
completed. Missing configuration returns a structured error and a Settings → Models
navigation action. The same references render after session reload/restart.
Image results and setup actions remain visible outside the turn's collapsible
process details; opening tool details does not duplicate the image gallery.
Markdown image references to generated absolute paths, including Windows drive
paths, use the existing bounded host image reader. URL sanitization stays enabled;
the host still rejects files outside its permitted workspace/scratch/attachment roots.

Validation: `node scripts/e2e-image-generation.mjs` covers host/stdio/HTTP/storage;
`node scripts/e2e-image-generation-ui.mjs` covers real React/Chromium interactions
with an API-boundary fixture. Unit/service tests cover limits, cancellation,
partial failures, authentication, timeout, unsafe paths, and bounded downloads.
`node scripts/e2e-image-chat.mjs` exercises the full isolated desktop with local
model/image HTTP fixtures: adjacent default settings, composer submission, batch
previews, editing a generated file, collapsed results, and setup navigation.
Live verification is opt-in via `scripts/test-image-generation-live.mjs`, limited
to one generation plus one edit and never a default test command.

## Pi 1.1.0 operation boundary

Image generation and edits execute through account-scoped Pi `Models.generateImages`.
Use native OpenRouter images or a registered compatible OpenAI-images adapter,
with JSON generations and multipart edits preserved. Each prompt is one physical
operation; no automatic retry may duplicate a billable image request. Batch
workers preserve output order, propagate cancellation/timeouts, and bound download
sizes and URL safety. Returned text, response ID and operation usage survive the
artifact projection. Multiple images from one response count as one operation.

Native OpenRouter models use the route Pi's catalog publishes for each model:
chat completions (`openrouter-chat-images`) or `POST /images`
(`openrouter-images`, Pi 1.8+). An OpenRouter model id missing from the catalog
keeps chat completions.

A signed-in ChatGPT (Codex) account is the one OAuth candidate: its
`gpt-image-2.5` and `gpt-image-2` models are offered next to the models a
provider configures, even though the account's chat model list never carries
them. Such a request goes to the
vendor's Codex image routes (`{baseUrl}/codex/images/generations` and
`.../images/edits`) with the account's own OAuth token, JSON on both routes and
input images inline as data URLs. Every other OAuth account stays ineligible,
and the adapter cannot fabricate entitlement or fall back to another account.
The candidate disappears as soon as the account's credential is removed.
Unknown pricing remains unknown. Images never route through the chat selector.
