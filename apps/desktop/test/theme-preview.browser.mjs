// Run in an isolated renderer loaded with ?themePreview=1, without a preload.
export async function verifyThemePreview() {
  const assert = (value, name) => { if (!value) throw new Error(name); };
  assert(window.themePreviewReady instanceof Promise, "missing startup promise");
  await window.themePreviewReady;
  assert(!window.piDesktop, "business preload present");
  assert(!localStorage.getItem("preview-canary") && !sessionStorage.getItem("preview-canary"), "persisted storage visible");
  const { request } = window.themePreview;
  const { components, scenes, version } = await request({ action: "components" });
  assert(version === 1 && scenes.length === 11, "contract");
  const ids = new Set(components.map(({ id }) => id));
  assert(ids.size === components.length, "unique IDs");
  const expected = {
    chat: ["chat.message.user", "chat.message.assistant", "chat.tool", "composer.input"],
    tools: ["chat.tool", "chat.tool.header", "chat.tool.content", "chat.tool.status"],
    sidebar: ["sidebar.session", "sidebar.session.title", "sidebar.nav"],
    markdown: ["markdown", "code"], code: ["code"], home: ["home", "composer"],
    settings: ["settings", "settings.toggle", "button", "notification"],
    composer: ["composer", "composer.input"], workspace: ["workspace", "workspace.review"],
    dialog: ["dialog", "overlay"], menu: ["menu", "menu.item"],
  };
  const seen = new Set();
  for (const [width, height, base] of [[360, 640, "light"], [720, 480, "dark"]]) {
    for (const scene of scenes) {
      const frame = await request({ action: "render", scene, width, height, base });
      assert(frame.scene === scene && frame.width === width && frame.height === height, scene);
      assert(document.documentElement.dataset.theme === base, "base theme");
      assert(!document.body.innerText.includes("private-marker"), "persisted content leaked");
      for (const id of expected[scene]) {
        const box = frame.bounds.find((item) => item.id === id && item.width > 0 && item.height > 0);
        assert(box, `missing ${scene}/${id} at ${width}`);
      }
      for (const item of components) {
        const nodes = document.querySelectorAll(item.selector);
        const boxes = frame.bounds.filter((box) => box.id === item.id);
        assert(nodes.length === boxes.length, `instance count ${item.id}`);
        const parent = components.find(({ id }) => id === item.parent);
        for (const node of nodes) {
          assert(node.dataset.themeComponent === item.id, `selector ${item.id}`);
          assert(!item.parent || node.parentElement.closest(parent.selector), `parent ${item.id}`);
        }
        if (boxes.some((box) => box.width && box.height)) seen.add(item.id);
      }
    }
  }
  const missing = [...ids].filter((id) => !seen.has(id));
  assert(!missing.length, `missing DOM: ${missing}`);
  const frame = await request({ action: "render", scene: "sidebar", component: "sidebar.session",
    css: ".thread-item.selected:hover { color: rgb(10, 20, 30) !important; }", states: ["hover", "selected"] });
  const row = frame.bounds.find(({ id }) => id === "sidebar.session");
  const hit = await request({ action: "hitTest", x: row.x + row.width / 2, y: row.y + row.height / 2 });
  assert(hit.id?.startsWith("sidebar.session"), `hit: ${hit.id}`);
  const info = await request({ action: "inspect", component: "sidebar.session" });
  assert(info.computed.color === "rgb(10, 20, 30)", `computed: ${info.computed.color}`);
  assert(info.rules.some((rule) => rule.source === "preview"), "rule provenance");
  assert(info.rules.some((rule) => rule.source !== "preview" && rule.selector.includes(".thread-item")), "host rule missing");
  assert((await request({ action: "hitTest", x: -1, y: -1 })).component === null, "hit outside");
  await request({ action: "render", scene: "composer", states: ["focus"] });
  assert(document.activeElement.matches(".composer-input"), "composer focus");
  const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  assert(!document.activeElement.dispatchEvent(key), "submit not blocked");
  await request({ action: "render", component: "settings.toggle", states: ["checked", "disabled"] });
  assert(document.querySelector('.settings-toggle[aria-checked="true"]:disabled'), "toggle state");
  await request({ action: "render", scene: "unknown" });
  assert(document.querySelector(".message-row.user") && !document.querySelector(".settings-toggle"), "scene fallback");
  assert((await request({ action: "inspect", component: "unknown" })).component === null, "unknown ID");
  await request({ action: "render", scene: "tools", states: ["collapsed", "running"] });
  assert(!document.querySelector(".tool-row-body"), "collapsed");
  const result = await request({ action: "interact", component: "chat.tool.header" });
  assert(result.bounds.some(({ id }) => id === "chat.tool.content"), "tool disclosure");
  const asset = "plugin-asset://preview/sample.png";
  const css = (url) => `:root { --preview-image: url("${url}"); }`;
  await request({ action: "render", scene: "tools", css: css(asset), approvedAssets: [asset] });
  assert(getComputedStyle(document.documentElement).getPropertyValue("--preview-image").includes(asset), "approved resource");
  for (const [url, approvedAssets] of [[asset, []], [asset, [asset + ".other"]], ["https://example.invalid", ["https://example.invalid"]]]) {
    let rejected = false;
    try { await request({ action: "render", scene: "home", css: css(url), approvedAssets }); }
    catch { rejected = true; }
    assert(rejected, `unauthorized resource: ${url}`);
  }
  const previous = await request({ action: "interact", component: "chat.tool.header" });
  assert(previous.scene === "tools" && !document.querySelector(".tool-row-body"), "rejected update changed frame");
  await request({ action: "render", scene: "dialog" });
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  assert(!window.themePreview && !document.querySelector(".dialog, [data-theme-component]") && !document.adoptedStyleSheets.length, "release");
  let closed = false;
  try { await request({ action: "components" }); } catch { closed = true; }
  assert(closed, "stale API after release");
  return { scenes: scenes.length, components: seen.size, frames: scenes.length * 2 };
}
