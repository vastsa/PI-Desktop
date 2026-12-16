import assert from "node:assert/strict";
import test from "node:test";
import { composerToolbar } from "./helpers/composer-toolbar.mjs";
import { parseProbe, probed, propsProbe, slotMounts, slotSsr } from "./helpers/slot-ssr.mjs";

/*
 * The composer's `composerControl` slot (`docs/plugin-plan/ui/composer/`)
 * rendered with the production toolbar. The host controls keep their places
 * and their order: a plugin's controls sit after the host's left row and
 * before the host's right row, in registration order, fed only the side they
 * sit on. Server rendering is the first frame: a control that throws
 * disappearing alone is covered by the Electron E2E, and the draft actions a
 * control dispatches by the dispatch channel's tests.
 */

/** The toolbar's own controls below, by label. */
// Live Voice's idle entry is conditional on the feature setting and therefore
// is not a permanent host slot in this disabled-by-default fixture.
// Every label-driven trigger states its control and its current value.
const HOST_LEFT = [
  "chat.addFiles",
  "settings.mode: settings.modeAgent",
  "chat.permissionMode",
];
const HOST_RIGHT = ["context", "chat.model: Model. chat.reasoningLevel: Off", "chat.send"];

async function composer(t, toolbarProps = {}) {
  const ssr = await slotSsr(t);
  // SSR reads the initial snapshot. This fixture represents a loaded, enabled Agent,
  // not the deliberately unavailable chip shown before the catalog arrives.
  const { useModesStore } = await ssr.load("/src/features/modes/modes-store.ts");
  useModesStore.getInitialState().catalog = {
    modes: [{ id: "agent", source: "builtin", enabled: true, available: true }], diagnostics: [],
  };
  return { ...ssr, toolbar: await composerToolbar(t, ssr, toolbarProps) };
}

/**
 * What each toolbar side shows, in order: a host control by its label, a
 * plugin control as `probe:position`.
 */
function sidesOf(html) {
  const right = html.indexOf('<div class="composer-right">');
  assert.ok(right >= 0, "the toolbar has a right side");
  const side = (part) => {
    const shown = [];
    const token = /<output data-probe="([^"]*)">([^<]*)<\/output>|<button\b([^>]*)>/g;
    for (const [, probe, props, button] of part.matchAll(token)) {
      if (probe) shown.push(`${probe}:${parseProbe(props).position}`);
      // The context meter is labeled with its live numbers.
      else if (button.includes("context-inspector-trigger")) shown.push("context");
      else shown.push(button.match(/aria-label="([^"]*)"/)[1]);
    }
    return shown;
  };
  return { left: side(html.slice(0, right)), right: side(html.slice(right)) };
}

/** `html` without its plugin controls: the host's own markup. */
function hostOnly(html) {
  return html.replaceAll(/<div class="pi-plugin-slot"[^>]*><output data-probe="[^"]*">[^<]*<\/output><\/div>/g, "");
}

test("declarative controls mount without a renderer and follow the project and enable state", async (t) => {
  const ssr = await composer(t);
  const { syncHostUiSlots } = await ssr.load("/src/plugins/renderer-host/host-ui-slots.tsx");
  t.after(() => syncHostUiSlots([], null));
  const slot = { id: "test", title: { en: "Run task", "zh-CN": "执行任务" }, slot: "composerControl", position: "left" };
  const plugin = { id: "demo.action", enabled: true, status: "ready", scope: { mode: "projects", projects: ["/app"] }, uiSlots: [
    { ...slot, command: "demo.run" }, { ...slot, id: "status", title: "Connected", tone: "success" },
    { ...slot, id: "menu", title: "Menu", items: [{ command: "demo.run", title: "Start" }] },
  ] };
  const empty = ssr.toolbar();
  syncHostUiSlots([plugin], "/other");
  assert.equal(ssr.toolbar(), empty);
  syncHostUiSlots([plugin], "/app");
  assert.match(ssr.toolbar(), /Run task.*Connected.*Menu.*Start/);
  const active = ssr.registry.getSnapshot();
  syncHostUiSlots([structuredClone(plugin)], "/app");
  assert.equal(ssr.registry.getSnapshot(), active);
  syncHostUiSlots([{ ...plugin, enabled: false }], "/app");
  assert.equal(ssr.toolbar(), empty);
});

test("suggestion controls use the owner's left slot and disappear with the group", async (t) => {
  const ssr = await composer(t);
  const { composerSuggestion } = await ssr.load("/src/features/chat/composer/plugins/suggestion-bridge.ts");
  const { mountSuggestionControls } = await ssr.load("/src/features/chat/composer/plugins/suggestion-controls.tsx");
  const sessionId = "session-1";
  const pluginId = "demo.followups";
  const unmount = mountSuggestionControls();
  const unregister = composerSuggestion.register({ draftRevision: () => 1,
    read: () => ({ sessionId, draftKey: sessionId, text: "", references: [] }) });
  t.after(() => { unmount(); unregister(); });
  const show = (navigate, regenerate, candidates = ["first", "second"]) => {
    const options = { pluginId, retainForSession: true };
    const revision = composerSuggestion.getTarget(sessionId, options);
    composerSuggestion.offer({ ...options, sessionId, revision, candidates, requestId: "request",
      controls: { navigate, regenerate }, expiresAt: Date.now() + 10000, validUntil: Date.now() + 10000 });
    return sidesOf(ssr.toolbar());
  };
  assert.deepEqual(show(false, false), { left: HOST_LEFT, right: HOST_RIGHT });
  assert.deepEqual(show(true, true).left.slice(HOST_LEFT.length), ["Previous suggestion", "Accept", "Next suggestion", "Regenerate suggestion"]);
  assert.equal(ssr.registry.entriesForSide("composerControl", "left")[0].pluginId, pluginId);
  assert.deepEqual(show(false, true).left.slice(HOST_LEFT.length), ["Regenerate suggestion"]);
  assert.deepEqual(show(true, false, ["only"]).left.slice(HOST_LEFT.length), ["Accept"]);
  composerSuggestion.dismiss();
  assert.deepEqual(sidesOf(ssr.toolbar()), { left: HOST_LEFT, right: HOST_RIGHT });
});

test("the toolbar is the host's own until a plugin adds a control", async (t) => {
  const ssr = await composer(t);
  const plain = ssr.toolbar();
  assert.deepEqual(sidesOf(plain), { left: HOST_LEFT, right: HOST_RIGHT });
  ssr.register("demo.a", { slot: "userAction", component: propsProbe("user") });
  assert.equal(ssr.toolbar(), plain, "a control of another slot is not on the toolbar");
});

test("an installed plugin's Composer action appears after the model picker", async (t) => {
  const action = {
    pluginId: "demo.prompt-tool",
    pluginName: "Prompt Tool",
    id: "enhance",
    title: "Enhance prompt",
    undoTitle: "Undo enhancement",
  };
  const ssr = await composer(t, { composerTransforms: [action], value: "draft" });
  const html = ssr.toolbar();
  const model = html.indexOf("chat.model: Model. chat.reasoningLevel: Off");

  assert.ok(model >= 0);
  assert.ok(html.indexOf('aria-label="Enhance prompt"') > model);
  assert.ok(html.indexOf('aria-label="chat.send"') > html.indexOf('aria-label="Enhance prompt"'));
  assert.doesNotMatch(html, /chat\.enhancePrompt/);
});

test("controls follow the host's left row and lead its right row, in registration order", async (t) => {
  const ssr = await composer(t);
  const plain = ssr.toolbar();
  ssr.register("demo.a", { slot: "composerControl", component: propsProbe("a") });
  ssr.register("demo.b", { slot: "composerControl", component: propsProbe("b"), positions: ["left"] });
  ssr.register("demo.c", { slot: "composerControl", component: propsProbe("c"), positions: ["right"] });
  const html = ssr.toolbar();

  assert.deepEqual(sidesOf(html), {
    left: [...HOST_LEFT, "a:left", "b:left"],
    right: ["a:right", "c:right", ...HOST_RIGHT],
  });
  assert.deepEqual(slotMounts(html), [
    ["demo.a", "composerControl"],
    ["demo.b", "composerControl"],
    ["demo.a", "composerControl"],
    ["demo.c", "composerControl"],
  ]);
  assert.equal(hostOnly(html), plain, "the host controls and their order are untouched");
  assert.deepEqual(probed(html, "a"), [{ position: "left" }, { position: "right" }], "the side is the only prop");
});

test("a control leaves its side as soon as it is disposed", async (t) => {
  const ssr = await composer(t);
  const plain = ssr.toolbar();
  const disposeA = ssr.register("demo.a", { slot: "composerControl", component: propsProbe("a") });
  ssr.register("demo.b", { slot: "composerControl", component: propsProbe("b"), positions: ["right"] });

  disposeA();
  assert.deepEqual(sidesOf(ssr.toolbar()), { left: HOST_LEFT, right: ["b:right", ...HOST_RIGHT] });
  ssr.clear();
  assert.equal(ssr.toolbar(), plain);
});
