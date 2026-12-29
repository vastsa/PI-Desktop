# Isolated theme preview renderer (v1)

Load the desktop renderer with `?themePreview=1` in a dedicated, nonpersistent, sandboxed window **without preload**. Do not navigate a business window into or out of this mode. The entry publishes a startup promise synchronously. It initializes English strings and host CSS, not application bootstrap, persisted language sync, providers, projects or plugin activation. Components may import the empty renderer store, but browser preference storage is shadowed before those imports, samples are fixed and native command events are blocked. Destroy the document to release it; `pagehide` unmounts React (including portals), drops the preview sheet, listeners and request API. No screenshot or native window APIs are in the renderer.

```js
await window.themePreviewReady;
const { request } = window.themePreview;
const { version, scenes, components } = await request({ action: 'components' });
const frame = await request({ action: 'render', scene: 'tools', base: 'dark',
  width: 800, height: 600, component: 'chat.tool.header',
  states: ['expanded', 'error', 'hover'], css: '.tool-row-header:hover { color: coral }' });
const info = await request({ action: 'inspect', component: 'chat.tool.header' });
const hit = await request({ action: 'hitTest', x: 40, y: 36 });
await request({ action: 'interact', component: 'chat.tool.header' });
```

- All calls are serialized. `components` returns the v1 catalog (`id`, `label`, `type`, `selector`, default `scene`, supported `states`, optional `parent`). IDs are stable, not instance keys. Ignore unknown fields and unsupported states. On an unsupported major version, obtain an updated contract before applying selectors. `data-theme-component` is preview-only; use catalog selectors for production CSS.
- `render` replaces the frame and CSS. Default scene is the component's sample or `chat`; unknown scenes fall back. `base` defaults to `dark`, or use `light`. The frame contains `version`, `scene`, `states`, `width`, `height`, `components` and `bounds` (one `{id,x,y,width,height}` per mounted instance, viewport CSS pixels). Size the enclosing window as well for media queries, fixed portals and capture. The renderer rechecks CSS through the SDK sanitizer using `THEME_CSS_MAX_BYTES` (256 KiB, measured in UTF-8 bytes). In addition to SDK-accepted data URLs, only exact `plugin-asset://` URLs on the host's per-request `approvedAssets` list are accepted. The host must supply this list, never the plugin. Rejected styles leave the previous frame and interaction state unchanged.
- `interact` re-renders with the supplied states, keeping prior CSS unless replaced. With no states, a tool target toggles the real disclosure. `tools` starts expanded, `chat` collapsed. Pointer states use CSSOM pseudo-class alternatives; focus uses DOM focus. This is not arbitrary event injection. `sidebar`, `markdown`, `code`, `home`, `settings`, `composer`, `workspace`, `dialog` and `menu` show focused component samples, not complete application pages. For example, composer uses the actual `ComposerInput` with inert completion handlers, workspace uses `ReviewHistoryToolbar`, and settings includes a silent `ToastCard`.
- `hitTest` returns the closest identified ancestor, `id`, `component` and `bounds`. `inspect` accepts a component ID (first instance) or coordinates, returning `component`, `bounds`, `computed` keyed by CSS property and `rules` with `selector`, declaration `css` and `source` (`preview`, `inline`, `host` or a bundled stylesheet filename). Rules describe direct selector matches, not a cascade trace; inaccessible sheets are omitted. Unrecognized IDs and misses return `component: null`.

## Browser regression

From the host worktree root with Node 22.19+, installed workspace dependencies, built workspace packages and a local Chrome, Edge or Chromium executable:

```sh
node apps/desktop/test/run-theme-preview.mjs
node_modules/.bin/tsc -p apps/desktop --noEmit
```

Set `CHROME_BIN` if the browser is not in a standard location. The runner starts its own loopback Vite server on a random high port with React and Tailwind, opens the real `index.html?themePreview=1` entry in a temporary headless Chromium profile, runs `test/theme-preview.browser.mjs`, and removes the profile and Vite cache. No Electron, shared browser profile, production build or `out` directory is used. Expected: 16 host JSX owners, `{ scenes: 11, components: 24, frames: 22, effects: [] }`.

The test checks production class names in the owning JSX separately from the preview. It verifies live component instances, parent relationships, nonempty bounds and per-scene contents at 360×640 light and 720×480 dark **container** sizes. Additional checks cover combined states, tool disclosure, hit testing, rule sources, approved and rejected asset references, recovery, portal teardown and stale API rejection. Before the entry loads, the runner seeds storage markers and monitors storage methods, IndexedDB, clipboard, audio, notifications, window opening, fetch and resource timing. The preview must not expose the markers, load the business entry, language sync or plugin host, or trigger the monitored effects.

This is not a live application or native-window test: it does not open real sessions, exercise IPC, serve asset bytes via the custom protocol, resize the OS window, or validate screenshot pixels. The synthetic `pagehide` ends the preview; reload before reuse.
