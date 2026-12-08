# Bundled Official Enhancements

This snapshot comes from the local `pi-plugin-official-enhancements` checkout
at `779930de85c14b0b8b99a451952d9c49333f6360`, including its local settings
panel and capability-toggle changes. It uses the released Desktop plugin API
and does not depend on the proposed turn-start or multi-suggestion APIs.

Desktop ships the CommonJS runtime and built panel from
`apps/desktop/resources/plugins/pi.official-enhancements`. This directory holds
editable panel source, not packaged content: `src/view/` has `App.jsx` (rail,
pages, save flow), `MemoryPanel.jsx`, `components.jsx` (the primitives),
`icons.jsx`, the two copy tables, `appearance.js`, and `styles.css`. The bundled
defaults live in the runtime entry: only session titles start enabled, and
persisted settings win. The optional features keep their existing manifest
grants, but do not run suggestions, transform drafts, or recall AI memory while
switched off.

`styles.css` is the panel's whole visual system, written as plain CSS on
dimensions and colours copied from the host's own settings surface. A plugin
panel is a sandboxed page that cannot read the host's stylesheet, so nothing is
inherited and nothing is generated: the build copies the sheet to
`dist/view.css` and inlines it into the page.

From the repository root, with the workspace dependencies already available:

```sh
node apps/desktop/plugin-sources/official-enhancements/build.mjs
node --test apps/desktop/test/bundled-official-enhancements.test.mjs
```

Commit the generated panel with any source changes. Keep the upstream license
and dependency notices with the runtime and update notices when changing
bundled dependencies.
