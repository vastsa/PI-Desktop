import { RendererModuleLoader } from "../../apps/desktop/src/plugins/renderer-host/loader";
import { createDispatchChannel } from "../../apps/desktop/src/plugins/renderer-host/dispatch";
import { syncHostUiSlots } from "../../apps/desktop/src/plugins/renderer-host/host-ui-slots";
import { installRendererImportMap } from "../../apps/desktop/src/plugins/renderer-host/import-map";
import { slotRegistry } from "../../apps/desktop/src/plugins/renderer-slots/registry";
import { injectPluginStyle } from "../../apps/desktop/src/plugins/renderer-slots/style-injection";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import manifest from "../../examples/plugins/code-review/manifest.json";
import { assert, until } from "./transcript-long-history";

function instrumentExample() {
  const active = new Set();
  const stats = { imports: 0, loads: 0, created: 0, released: 0, peak: 0 };
  const unexpected = () => { throw new Error("Unexpected example capability"); };
  const loader = new RendererModuleLoader({
    registry: slotRegistry, injectStyle: injectPluginStyle, openChannel: createDispatchChannel,
    subscribeDraft: unexpected, openLayer: unexpected,
    warn(message, error) { throw new Error(message, { cause: error }); },
    async importModule(url) {
      stats.imports++;
      installRendererImportMap();
      assert(url.endsWith(`/${manifest.renderer}`), "unexpected plugin entry");
      const entry = await import(new URL(`./code-review/${manifest.renderer}`, location.href).href);
      return { onLoad: (pi) => entry.onLoad({ ...pi, slots: {
        ...pi.slots,
        createScope() {
          const scope = pi.slots.createScope();
          active.add(scope);
          stats.created++;
          stats.peak = Math.max(stats.peak, active.size);
          scope.signal.addEventListener("abort", () => { active.delete(scope); stats.released++; }, { once: true });
          return scope;
        },
        register(registration) {
          const load = registration.load;
          return pi.slots.register(load ? { ...registration, load(signal) { stats.loads++; return load(signal); } } : registration);
        },
      } }) };
    },
  });
  return { loader, active, stats };
}

export async function exerciseExample({ host, select, stream, delta, settled }, sessions, counts) {
  const { loader, active, stats } = instrumentExample();
  const samples = [];
  const baseline = slotRegistry.stats();
  const buttons = () => [...host.querySelectorAll(".review-code button")];
  const spec = { pluginId: manifest.id, version: manifest.version, descriptor: {
    generation: 1, entry: manifest.renderer, activateOn: manifest.contributes.rendererActivation,
    actions: manifest.rendererActions, tools: [], callMethods: [],
  } };
  const sync = (enabled) => {
    syncHostUiSlots(enabled ? [{ id: manifest.id, enabled, status: "ready", uiSlots: manifest.contributes.uiSlots }] : [], null);
    loader.sync(enabled ? [spec] : []);
  };
  const clean = () => {
    const current = slotRegistry.stats();
    return active.size === 0 && !buttons().length && current.registrations === baseline.registrations &&
      current.waitingRenderers === 0 && current.demandKeys === 0 && current.channels === baseline.channels &&
      !document.querySelector(`[data-pi-plugin-style="${manifest.id}"], [data-pi-plugin="${manifest.id}"]`);
  };
  const visible = () => buttons().length > 0 && buttons().length === active.size;
  try {
    sync(true);
    await settled();
    await select(sessions[0]);
    assert(host.textContent.includes("Review help") && stats.imports === 0 && slotRegistry.stats().waitingRenderers === 1,
      "host control must not import the renderer");
    const input = host.querySelector(".composer-input");
    input.focus();
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    assert(document.execCommand("insertText", false, "/review"), "could not type the trigger");
    await until(() => [...document.querySelectorAll(".composer-ac-name")].some((item) => item.textContent === "Review code"),
      "first completion", () => ({ ...stats, input: input.textContent, registry: slotRegistry.stats() }));
    await settled();
    assert(stats.imports === 1 && stats.loads === 0 && !buttons().length, "prose loaded the lazy component");
    const foreground = useAppStore.getState().messages;
    for (const item of sessions.slice(1)) delta(item, ` ${item.summary.id} is ready.`);
    await settled();
    assert(useAppStore.getState().messages === foreground && stats.loads === 0, "background updates leaked into the foreground");
    for (const index of [1, 2, 0, 2, 1, 0, 1, 2]) {
      const item = sessions[index];
      const previous = [...active];
      const started = performance.now();
      await select(item);
      await until(() => previous.every((scope) => scope.signal.aborted) && (index ? visible() : !active.size),
        `release previous pane and show ${item.summary.id} on switch ${samples.length + 1}`,
        () => ({ ...stats, buttons: buttons().length, scrollTop: host.querySelector(".thread-scroll").scrollTop }));
      const switchMs = performance.now() - started;
      if (index) {
        assert(host.querySelector(`[data-message-id="${item.tail}"]`)?.textContent.includes(`${item.summary.id} is ready.`), "lost background delta");
        assert(buttons().every((button) => button.closest(".assistant-turn")?.querySelector(".code-block")), "matched a plain reply");
      }
      await stream(item, ` Case ${samples.length + 1}:`);
      item.reads.count = 0;
      await stream(item, ` checked ${samples.length + 1} inputs.`);
      const mountedRows = host.querySelectorAll(".message-row").length;
      assert(!item.reads.count && counts.live <= 10 && mountedRows < 150 && active.size <= 8,
        `unbounded work: ${JSON.stringify({ reads: item.reads.count, mountedRows, ...counts, ...stats })}`);
      samples.push({ id: item.summary.id, switchMs, mountedRows, scopes: active.size, listeners: counts.live, oldBodyReads: item.reads.count });
      if (samples.length === 1) {
        const scroller = host.querySelector(".thread-scroll");
        const distance = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        await until(() => Math.abs(distance()) < 2 && visible(), "review tail pinned before scroll");
        const tailScopes = [...active];
        const tailButtons = buttons();
        const box = scroller.getBoundingClientRect();
        const point = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + Math.min(180, box.height / 2)) };
        const target = document.elementFromPoint(point.x, point.y);
        assert(scroller.contains(target), `wheel target outside transcript: ${JSON.stringify({ point, box, hit: target?.className })}`);
        globalThis.requestWheel(point);
        const diagnostic = () => ({ ...stats, distance: distance(), viewport: scroller.clientHeight, buttons: buttons().length });
        await until(() => distance() > 0 && Boolean(host.querySelector(".jump-latest-btn")),
          "native wheel did not leave follow mode", diagnostic);
        await until(() => tailScopes.every((scope) => scope.signal.aborted) && tailButtons.every((button) => !button.isConnected),
          "scrolling away did not release the tail", diagnostic);
        host.querySelector(".jump-latest-btn").click();
        await until(() => Math.abs(distance()) < 2, "tail pinned again", diagnostic);
        await until(visible, "return to the review button");
        await settled();
      }
    }
    assert(stats.imports === 1 && stats.loads === 1, "switching sessions reloaded code");
    buttons()[0].click();
    await until(() => host.querySelector(".composer-input")?.textContent.includes("Review the code for correctness"), "review prompt inserted");
    await settled();
    await globalThis.captureExample();
    sync(false);
    await until(clean, "disable did not release all example resources", () => slotRegistry.stats());
    sync(true);
    await settled();
    assert(slotRegistry.stats().waitingRenderers === 1 && stats.imports === 1, "re-enable did not return to waiting");
    sync(false);
    await until(clean, "unactivated renderer survived disable");
    assert(stats.created > 0 && stats.created === stats.released && stats.peak <= 8, "unbalanced visible scopes");
    return { ...stats, samples };
  } finally {
    sync(false);
  }
}
