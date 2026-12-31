# Live work-panel placement

Declare `ui.view` and `ui.panel` and open a work-panel view in a local session. From its HTML, invoke the bridge directly inside a trusted click or key handler, before awaiting other work:

```js
const unsubscribe = window.pluginBridge.on('view:placement', ({ placement }) => {
  updatePlacement(placement);
});
// In the detach handler:
await window.pluginBridge.invoke('view.setPlacement', { placement: 'detached' });
// In the return handler:
await window.pluginBridge.invoke('view.setPlacement', { placement: 'docked' });
```

Dispose the subscription on teardown. The page keeps its document, sender, partition and editing state. `data-pi-plugin-panel-shape` reflects `panel` or `view`. Only a live visible main frame can move itself. Standby pages, sidebar pages, browser guests, missing grants and a second concurrent detached view of the same plugin are rejected. Detached pages are not evicted as hidden tabs.

- **Separate entries:** `pi.ui.openPanel()` and `pi.ui.closePanel()` control only the independent panel. Closing the moved view's native window returns the page to its tab, or caches it if another surface owns the dock.
- **Paired entry:** a unique global `layout: "focus"` work-panel view sharing its entry with a non-widget panel uses a single document for both. The panel can open first. Detaching removes its dock tabs. Returning requires an active local conversation and a successful attachment. Closing the paired window closes that document.

Plugin teardown destroys both the moved page and its window. Scoped pages are released with their context. Neither placement nor temporary widths are persisted across restarts.
