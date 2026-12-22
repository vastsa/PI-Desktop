# Bundled Official Enhancements

The source of truth is the separate `Tioit-Wang/pi-plugin-official-enhancements`
repository. The historical panel snapshot in this directory predates memory
and grouped suggestions. Do not use its local build script to overwrite the
bundled panel.

Desktop ships the CommonJS runtime and built panel from
`apps/desktop/resources/plugins/pi.official-enhancements`. The bundled defaults live in the
runtime entry: only session titles start enabled, and persisted settings win.
The optional features keep their existing manifest grants, but do not run
suggestions, transform drafts, or recall AI memory while switched off.

Build and test in the upstream checkout with `node build.mjs` and
`node --test scripts/*.test.mjs`. Sync the reviewed runtime (`main.js`,
`agent/`, `memory/`, `manifest.json`), `views/index.html`, notices and docs.
Keep `enabledByDefault: true` in the bundled manifest and the opt-in defaults
for suggestions and enhancement in the bundled runtime and README. Never copy
local settings or memory data. Then run from the Desktop repository root:

```sh
node --test apps/desktop/test/bundled-official-enhancements.test.mjs
node scripts/e2e-plugin-ui-slots.mjs --enhancements
```

Commit the generated panel with any source changes. Keep the upstream license
and dependency notices with the runtime and update notices when changing
bundled dependencies.
