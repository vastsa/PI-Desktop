# Code Review

This no-build plugin inserts a fixed review request into the draft. It never
sends a message, copies code, reads the draft, or calls a model.

## Try it

1. Use a Desktop build with demand-driven slots (ADR 0350). In **Plugins →
   Load development plugin**, select `examples/plugins/code-review`. Inspect
   the source before granting `renderer.extension`: the renderer runs in the
   app's document, not in a sandbox. No npm install or API key is needed.
2. Click **Review help**. The host renders this button from `manifest.json`;
   `main.js` handles its command without loading the renderer.
3. Type `/review` after whitespace in a local conversation. **Review code**
   appears for that first query. Select it to add a prompt chip, or dismiss
   the menu. The activation key is `/`, not the whole word. If another plugin
   owns `/`, disable it for this demo. Declaring demand does not reserve a key.
4. Find a finished assistant reply with a fenced code block. **Insert review
   prompt** adds the same request as plain text at the caret. Inspect the
   draft before sending. Inline code alone does not match.
5. Scroll away, switch sessions, then disable the plugin. The button's feedback
   timer belongs to a mount; the lazy component belongs to a registration.
   Returning can recreate the former without reloading the latter.

`renderer.mjs` registers a trigger and a conditional `entryExtra` in a batch.
It imports `review-button.mjs` only when a matching reply is near the viewport.
The loader checks its cancellation signal after import. The component creates
a scope in an effect and returns its disposer. Only `composer.insertText` is
declared. Older builds may ignore the new manifest fields; the renderer skips
registration if `pi.slots.batch` is absent. The engine range alone does not
identify builds with this API.

## Verify from the repository root

```sh
pnpm pi-plugin check examples/plugins/code-review
pnpm build:js
cargo build -p host-core --locked
pnpm test:e2e:plugin-ui-slots
pnpm test:e2e:plugin-slot-history --base origin/main
```

The first Electron suite installs a copy in an isolated profile. The second
loads this renderer in the production transcript and Composer using synthetic
Host reads. See the [workload, recount command and screenshot format](../../../docs/spec/06-delivery/e2e/plugins-and-extensions.md#e2e-plugin-ui-slots-demand).
