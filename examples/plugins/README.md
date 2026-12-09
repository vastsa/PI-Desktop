# Example Plugins

Sample plugins for development, specification, and integration tests. Start
with the [zero-to-one plugin development guide](../../docs/plugin-development.md)
before using these as API references.

## hello

Reference example covering:

- `commands`
- `ui.panel`
- `agentTools`
- `skills`
- `settings`
- `themes`
- resident `services`
- inter-plugin `bus`
- `permissions`

Related specs:

- `docs/spec/07-plugins/01-plugin-system.md`
- `docs/spec/07-plugins/02-plugin-manifest-schema.md`
- `docs/spec/07-plugins/03-plugin-api.md`
- `docs/spec/07-plugins/05-plugin-lifecycle.md`
- `docs/spec/07-plugins/09-plugin-command-palette.md`

Panel chrome contract:

- PI-Desktop owns exactly a transparent 46px drag band and the minimal
  top-right three-button window-control capsule on every platform.
- Normal-flow panel content is offset below that band automatically. Do not
  add another 46px top padding.
- If a panel adds fixed or sticky top UI, anchor it at
  `top: var(--pi-plugin-titlebar-height, 46px)`. The plugin owns that UI and
  should add `-webkit-app-region: no-drag` to its interactive controls.

## view-scope

Contributed view `placement` and `scope` (ADR plugin-view-placement-and-scope):

- `board` — `placement: "sidebar"`: a left-navigation entry opening a full page
- `project-board` — `placement: "sidebar"`, `scope: "project"`: a sidebar page
  that shows the current project's page
- `project-notes` — `scope: "project"`: one page per project; switching
  between conversations of the same project keeps the page (its load time does
  not change)
- `notes` — `scope: "session"`: one page per conversation

The scoped views share `views/notes.html` and read `piViewScope`,
`piProjectPath`, and `piSessionId` from their URL.

`pnpm test:e2e:plugin-view-scope` drives this plugin in the real app.

Related spec: `docs/spec/07-plugins/03-plugin-api.md` § 6.0.

## ui-slots-lab

Test plugin for the renderer UI slots (`docs/plugin-plan/`). It puts one
visible sample in every slot, each marked `data-lab="<slot>[:<side>]"`:

- `userAction` / `assistantAction` items; the assistant bar's right side has
  four items, so the fourth sits in the ⋯ menu
- two stacked `entryExtra` blocks under a reply
- the `toolCard` of its own `lab_probe` tool
- the `blockRenderer` for `lab.ui-slots:chart` fences (`label,value` lines)
- `composerControl` controls on both toolbar sides

The samples exercise the contract a person should see working: `plugin.call`
round trips (`Echo`, `Refuse` → `LAB_REFUSED`, `Stall` →
`PLUGIN_CALL_TIMEOUT`), `composer.insertText`, a `Crash` control the host
must contain, `Grow` past the entryExtra collapsed height, and deliberate
contract failures that hand the block back to the host: `lab_probe`
with `mode: "crash"`, and a chart whose first line is `crash` or `tall`
(taller than the 4000px clamp).

Covered by `apps/desktop/test/plugin-ui-slots-lab.test.mjs` and the Electron
E2E.

## official-enhancements

The plugin the app is used against day to day (catalog id
`pi.official-enhancements`, 0.14.1), kept here as a reference for a plugin that
does real work rather than one API at a time:

- `contributes.agentTools` — one `memory` tool whose runtime description is the
  fixed guidance text, replaced at registration so the manifest stays an
  install-time summary of the same contract;
- `contributes.skills` (`skills/memory.md`) and `contributes.agentExtensions`
  (`agent/memory-policy.mjs`) — the two prompt channels a plugin can reach: a
  catalog line indexed when the plugin loads, and a `before_agent_start` handler
  that appends a resident paragraph while the feature's switch is on;
- `contributes.composerTransforms` — the **Enhance prompt** action;
- `contributes.commands` — the settings window;
- a React settings panel built from `src/view/` into the single file a sandboxed
  page may load (`views/index.html`), and a memory service with its own
  versioned file, atomic writes, and a compaction path that spends one
  completion when a level reaches its ceiling.

The panel is generated, so edit `src/view/` and rebuild:

```bash
cd examples/plugins/official-enhancements && node build.mjs
```

The same command regenerates `skills/memory.md` and `agent/memory-policy.md`
from `memory/prompts.js`, so the tool description, the skill and the resident
policy cannot drift apart. It needs the workspace `esbuild`.

Requires PI-Desktop 0.25.0-beta.2 or newer. `agent.extension` is a high-risk
grant accepted from local and development installs only; the publisher's
repository is
[`Tioit-Wang/pi-plugin-official-enhancements`](https://github.com/Tioit-Wang/pi-plugin-official-enhancements).

## Templates and additional examples

`panel-basic`, `agent-tool-basic`, `skill-pack`, and `full-demo` are implemented
in `packages/plugin-devkit/src/templates.ts`; generate them with the app or
`pi-plugin init` rather than looking for separate example folders.

`roundtable` demonstrates model catalog/one-shot completion and an agent tool.
`fetch-redirect` is a local-only network-policy probe, not a marketplace package.
Load repository examples with **Load development plugin** and inspect their
manifest grants before exercising them. Source maps and the complete SDK method
inventory are in the [development guide](../../docs/plugin-development.md).

## Distribution

The official catalog is the plugin center's
[`catalog.json`](https://plugins.aiuo.net/catalog.json). Plugin sources remain
in publisher-owned repositories. The
[GitHub distribution mirror](https://github.com/AIUO-Net/pi-desktop-plugins)
contains distribution artifacts/catalog data, not the source warehouse or a
mandatory plugin template. `pi-plugin publish` prepares local submission files;
it does not upload. See the guide's release workflow before publishing.

## Fetch redirect probe

[fetch-redirect](fetch-redirect/README.md) is a local-only fixture plugin for
host-enforced follow/error/manual policies and capability detection.
