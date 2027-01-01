import { IPC } from "@pi-desktop/shared";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LAN_ATTACHMENT_LIMITS } from "@pi-desktop/shared";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { bundleLanWebUiClient } from "../webui/bundle.mjs";
import { createLanServer, desktop } from "./helpers/lan-webui-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const resources = join(here, "../resources/lan-webui");
const certificates = join(here, "../../../scripts/e2e/fixtures/certificates");
const { makeVerifier } = await import("../electron/main/lan-webui/public-auth.ts");

const racpClient = bundleLanWebUiClient();

/** Runs in the page before pairing: `links` collects its RACP connections for interception. */
const trackLinks = String.raw`const links = [];
  { const connect = LanRacp.connect; LanRacp.connect = (options) => { const link = connect(options); links.push(Object.assign(link, { options })); return link; }; }`;

async function assets() {
  const read = (name) => readFile(join(resources, name), "utf8");
  const mascot = (name) => readFile(join(here, "../src/assets", name));
  return new Map([
    ["/index.html", { type: "text/html; charset=utf-8", body: await read("index.html") }],
    ["/app.webmanifest", { type: "application/manifest+json", body: await read("app.webmanifest") }],
    ["/icon-192.png", { type: "image/png", body: await mascot("brand/logo-light.png") }],
    ["/icon-512.png", { type: "image/png", body: await readFile(join(here, "../build/icon.png")) }],
    ["/app.js", { type: "text/javascript; charset=utf-8", body: await read("app.js") }],
    ["/racp.js", { type: "text/javascript; charset=utf-8", body: await racpClient }],
    ["/locale.js", { type: "text/javascript; charset=utf-8", body: await read("locale.js") }],
    ["/kit.js", { type: "text/javascript; charset=utf-8", body: await read("kit.js") }],
    ["/phone.js", { type: "text/javascript; charset=utf-8", body: await read("phone.js") }],
    ["/markdown.js", { type: "text/javascript; charset=utf-8", body: await read("markdown.js") }],
    ["/model-picker.js", { type: "text/javascript; charset=utf-8", body: await read("model-picker.js") }],
    ["/thinking-picker.js", { type: "text/javascript; charset=utf-8", body: await read("thinking-picker.js") }],
    ["/attachments.js", { type: "text/javascript; charset=utf-8", body: await read("attachments.js") }],
    ["/notifications.js", { type: "text/javascript; charset=utf-8", body: await read("notifications.js") }],
    ["/browser.js", { type: "text/javascript; charset=utf-8", body: await read("browser.js") }],
    ["/page-picture.js", { type: "text/javascript; charset=utf-8", body: await read("page-picture.js") }],
    ["/plugin-page.js", { type: "text/javascript; charset=utf-8", body: await read("plugin-page.js") }],
    ["/changes.js", { type: "text/javascript; charset=utf-8", body: await read("changes.js") }],
    ["/work.js", { type: "text/javascript; charset=utf-8", body: await read("work.js") }],
    ["/task-picker.js", { type: "text/javascript; charset=utf-8", body: await read("task-picker.js") }],
    ["/session-actions.js", { type: "text/javascript; charset=utf-8", body: await read("session-actions.js") }],
    ["/decisions.js", { type: "text/javascript; charset=utf-8", body: await read("decisions.js") }],
    ["/rail.js", { type: "text/javascript; charset=utf-8", body: await read("rail.js") }],
    ["/compose.js", { type: "text/javascript; charset=utf-8", body: await read("compose.js") }],
    ["/context.js", { type: "text/javascript; charset=utf-8", body: await read("context.js") }],
    ["/mascot-dark.gif", { type: "image/gif", body: await mascot("home-mascot-dark.gif") }],
    ["/mascot-light.gif", { type: "image/gif", body: await mascot("home-mascot-light.gif") }],
    ["/mascot-still-dark.png", { type: "image/png", body: await mascot("home-mascot-still-dark.png") }],
    ["/mascot-still-light.png", { type: "image/png", body: await mascot("home-mascot-still-light.png") }],
    ["/styles.css", { type: "text/css; charset=utf-8", body: await read("styles.css") }],
  ]);
}

/** Runs inside the page: the phone user's journey, reported as JSON. */
const journey = String.raw`(async () => {
  const wait = async (fn, label) => {
    for (let i = 0; i < 200; i += 1) {
      const value = fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("timed out waiting for " + label);
  };
  const rowByTitle = (title) => [...document.querySelectorAll(".row")].find((row) => row.querySelector(".row-title")?.textContent === title);
  const titles = (selector) => [...document.querySelectorAll(selector + " .row-title")].map((n) => n.textContent);
  const view = () => document.getElementById("app").dataset.view;
  // A direct control.click() bypasses hit testing and misses full-page interceptors.
  const tap = (control) => {
    control.scrollIntoView({ block: "center" });
    const bounds = control.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    if (!hit || !control.contains(hit)) throw new Error("Pointer blocked by " + (hit?.id || hit?.className || "no target"));
    hit.click();
  };
  const result = {};

  // Pair with the code shown on Desktop.
  const code = await wait(() => document.getElementById("pair-code"), "pair form");
  code.value = "123";
  const form = document.querySelector(".pair");
  const submit = form.querySelector("button[type=submit]");
  tap(submit);
  await wait(() => /six digits|六位数字/.test(document.getElementById("pair-status").textContent), "client input validation");
  code.value = Array.from(window.__code, (digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)).join(" ");
  tap(submit);
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

  // Redeeming the code connects immediately, without a second Desktop action,
  // and opens a new conversation in the most recent project.
  await wait(() => view() === "compose" && document.getElementById("compose-project"), "new conversation page");
  result.landing = {
    greeting: document.getElementById("view-title").textContent,
    project: document.querySelector("#view-title #compose-project")?.textContent,
    sendDisabled: document.getElementById("compose-send").disabled,
    mascot: getComputedStyle(document.querySelector(".mascot")).backgroundImage.includes("/mascot-"),
  };
  result.limits = window.LanAttachments.limits;

  // The menu opens projects and recent conversations as a modal drawer.
  const rail = document.getElementById("rail");
  // A live refresh can rebuild the bar, so always use the menu button on screen.
  const menu = () => document.querySelector(".header .menu");
  const railItem = (title) => [...rail.querySelectorAll("a.rail-item")].find((item) => item.querySelector(".rail-title")?.textContent === title);
  const drawerOpen = () => document.documentElement.classList.contains("rail-open");
  // Taps land once the drawer has finished sliding in.
  const drawerReady = () => drawerOpen() && Math.abs(rail.getBoundingClientRect().left) < 1;
  tap(menu());
  await wait(() => drawerReady() && railItem("Scratch"), "drawer");
  result.drawer = { expanded: menu().getAttribute("aria-expanded"), modal: rail.getAttribute("aria-modal"), pageInert: document.getElementById("app").inert };
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await wait(() => !drawerOpen(), "drawer closed");
  result.drawerClosed = { focus: document.activeElement === menu(), pageInert: document.getElementById("app").inert, railInert: rail.inert };

  // Search in the drawer opens every project and the recent conversations.
  tap(menu());
  await wait(() => drawerReady(), "drawer again");
  tap(rail.querySelector(".rail-tools a"));
  await wait(() => view() === "home" && rowByTitle("Alpha") && !drawerOpen(), "projects");
  result.projects = titles("#section-projects");
  result.recent = titles("#section-recent");
  result.recentScope = rowByTitle("Scratch").querySelector(".row-meta").textContent;

  // Searching re-renders the list but keeps the field focused with its text.
  const search = document.getElementById("list-search");
  search.focus();
  search.value = "Al";
  search.dispatchEvent(new Event("input"));
  await wait(() => rowByTitle("Alpha") && !rowByTitle("Beta"), "filtered projects");
  result.searchKept = document.activeElement?.id === "list-search" && document.activeElement.value === "Al";
  // One search covers conversations in every project too.
  document.activeElement.value = "login";
  document.activeElement.dispatchEvent(new Event("input"));
  await wait(() => rowByTitle("Fix login") && !rowByTitle("Alpha"), "conversation search");
  result.searchSessions = titles("#section-recent");
  document.activeElement.value = "";
  document.activeElement.dispatchEvent(new Event("input"));
  await wait(() => rowByTitle("Beta"), "cleared search");

  // A recent conversation opens straight from Home and renders safe Markdown.
  tap(rowByTitle("Scratch").querySelector(".row-main"));
  await wait(() => view() === "chat:s-tmp" && document.querySelector(".msg.md strong"), "rich transcript");
  const answer = [...document.querySelectorAll(".msg.md")].pop();
  result.markdown = {
    strong: answer.querySelector("strong")?.textContent,
    codeLang: answer.querySelector(".code-block .code-lang")?.textContent,
    code: answer.querySelector(".code-block pre code")?.textContent,
    items: answer.querySelectorAll("ul > li").length,
    links: [...answer.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.target, a.rel]),
    localLinkText: answer.textContent.includes("local"),
    image: answer.querySelector(".md-image")?.textContent,
    images: document.querySelectorAll("#app img").length,
    scripts: document.querySelectorAll("#app script").length,
    pwned: window.__pwned === true,
    rawHtmlShown: answer.textContent.includes("<script>"),
  };
  const steps = document.querySelector("details.steps");
  result.steps = { count: steps?.querySelector(".steps-count")?.textContent, names: steps?.querySelector(".steps-names")?.textContent, open: steps?.open };
  result.copyActions = document.querySelectorAll(".msg-actions button").length;
  result.leakedInSteps = document.body.textContent.includes("/secret/path");
  history.back();
  await wait(() => view() === "home" && rowByTitle("Alpha"), "back to home");

  const temporary = await wait(() => rowByTitle("Temporary conversations") ?? rowByTitle("临时会话"), "temporary entry");
  tap(temporary.querySelector(".row-main"));
  await wait(() => view() === "sessions:__temporary__" && rowByTitle("Scratch") && document.querySelector("main > button.primary"), "temporary conversations");
  history.back();
  await wait(() => view() === "home" && rowByTitle("Alpha"), "back to projects");

  // Open a project and see its sessions.
  tap(rowByTitle("Alpha").querySelector(".row-main"));
  await wait(() => view() === "sessions:g-a" && rowByTitle("Fix login"), "sessions");
  result.sessions = [...document.querySelectorAll(".row-title")].map((n) => n.textContent);
  result.projectHash = location.hash;
  result.strayText = [document.getElementById("app").innerText];

  // Archived items live behind one quiet entry, not a sticky filter.
  tap(document.querySelector(".footer-link"));
  await wait(() => view() === "sessions:g-a:archived" && document.querySelector(".empty"), "archived view");
  result.archivedHash = location.hash;
  history.back();
  await wait(() => view() === "sessions:g-a" && rowByTitle("Fix login"), "back from archived");

  // Organize from the row menu: pin.
  tap(rowByTitle("Fix login").querySelector(".row-more"));
  await wait(() => !document.getElementById("sheet").hidden, "sheet");
  tap(document.querySelectorAll("#sheet-actions button")[1]);
  await wait(() => rowByTitle("Fix login")?.querySelector(".row-meta"), "pinned meta");
  result.pinnedMeta = rowByTitle("Fix login").querySelector(".row-meta").textContent;

  // Rename inside the action sheet, without a native prompt.
  tap(rowByTitle("Fix login").querySelector(".row-more"));
  await wait(() => !document.getElementById("sheet").hidden, "sheet for rename");
  tap(document.querySelectorAll("#sheet-actions button")[0]);
  const rename = await wait(() => document.getElementById("rename-input"), "rename field");
  result.renameFocused = document.activeElement === rename && rename.value === "Fix login";
  rename.value = "Fix login flow";
  tap(document.querySelector("#sheet-actions button[type=submit]"));
  await wait(() => rowByTitle("Fix login flow"), "renamed row");
  result.sheetClosed = document.getElementById("sheet").hidden;

  // Closing the menu must let the next tap reach an existing conversation.
  tap(rowByTitle("Fix login flow").querySelector(".row-main"));
  await wait(() => document.querySelector(".msg.user")?.textContent.includes("hello"), "existing transcript");
  // The right-hand context control opens a read-only card with branch, changed
  // files and checklist; it is fetched only once opened and never shows paths.
  const ctxTap = (control, name) => {
    if (!control) throw new Error("context control missing: " + name);
    tap(control);
  };
  const contextToggle = await wait(() => document.getElementById("context-toggle"), "context toggle");
  const contextPanel = () => document.getElementById("session-context");
  result.contextClosedBefore = contextPanel().hidden;
  ctxTap(contextToggle, "toggle");
  const card = await wait(() => { const node = contextPanel(); return !node.hidden && node.querySelector(".context-todo") ? node : null; }, "context card");
  await Promise.all(card.getAnimations().map((animation) => animation.finished.catch(() => {})));
  const cardBox = card.getBoundingClientRect();
  result.context = {
    title: document.getElementById("context-title").textContent,
    branch: document.getElementById("context-branch").textContent,
    progress: card.querySelector(".context-progress").getAttribute("aria-valuenow") + "/" + card.querySelector(".context-progress").getAttribute("aria-valuemax"),
    count: card.querySelector(".context-count").textContent,
    todos: [...card.querySelectorAll(".context-todo")].map((row) => [row.className.replace("context-todo ", ""), row.querySelector(".context-todo-text").textContent]),
    changes: [...card.querySelectorAll(".context-change-name")].map((node) => node.textContent),
    all: card.querySelector("#context-changes-all")?.textContent,
    expanded: contextToggle.getAttribute("aria-expanded"),
    controls: contextToggle.getAttribute("aria-controls"),
    focused: document.activeElement === card,
    leaked: card.textContent.includes("/work/a") || card.textContent.includes("../outside") || card.textContent.includes("snapshotIds"),
    box: { left: Math.round(cardBox.left), right: Math.round(cardBox.right), width: Math.round(cardBox.width), inside: cardBox.left >= 0 && cardBox.right <= window.innerWidth, viewport: Math.round(window.innerWidth) },
    horizontalScroll: document.documentElement.scrollWidth > window.innerWidth,
    smallTargets: [...card.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().height < 44).length,
  };
  // All N expands the preview in place, a group folds, and Escape closes the card
  // back to the toggle.
  ctxTap(card.querySelector("#context-changes-all"), "all changes");
  await wait(() => document.querySelectorAll("#session-context .context-change-name").length === 5, "all files");
  result.context.allChanges = [...document.querySelectorAll("#session-context .context-change-name")].map((node) => node.textContent);
  result.context.allLabel = document.getElementById("context-changes-all").textContent;
  result.context.partial = Boolean(document.querySelector("#session-context .context-partial"));
  ctxTap(document.getElementById("context-todos-toggle"), "todos disclosure");
  result.context.todosFolded = document.getElementById("context-todos-toggle").getAttribute("aria-expanded") === "false" && document.getElementById("context-todos-toggle-body").hidden;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(() => contextPanel().hidden && document.activeElement === document.getElementById("context-toggle"), "context closed by Escape");
  result.context.closed = { hidden: contextPanel().hidden, focus: document.activeElement?.id, expanded: document.getElementById("context-toggle").getAttribute("aria-expanded") };
  // A fresh open restores the default groups; a press elsewhere closes it.
  ctxTap(document.getElementById("context-toggle"), "reopen toggle");
  await wait(() => !contextPanel().hidden && contextPanel().querySelector(".context-todo"), "context reopened");
  result.context.reopened = document.getElementById("context-todos-toggle").getAttribute("aria-expanded") === "true";
  document.querySelector(".header .menu").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  result.context.outsideClosed = contextPanel().hidden;
  result.context.outsideFocused = document.activeElement === document.getElementById("context-toggle");
  history.back();
  await wait(() => rowByTitle("Fix login flow"), "back from existing transcript");

  // New conversation opens the new-conversation page for this project; no
  // conversation exists until it needs one.
  tap(document.querySelector("main > button.primary"));
  const draft = await wait(() => view() === "compose" && document.querySelector(".compose-scope")?.textContent === "Alpha" && document.getElementById("compose-input"), "new conversation in Alpha");
  result.composeHash = location.hash;
  result.strayText.push(document.getElementById("app").innerText);
  draft.value = "hello from phone";
  draft.dispatchEvent(new Event("input"));
  // Choosing a model first creates the conversation, carries the draft over and
  // opens the chooser there; search and select a configured model.
  tap(document.getElementById("compose-model"));
  const modelSearch = await wait(() => document.querySelector("dialog[open] input:not([hidden])"), "model search");
  result.chatHash = location.hash;
  result.emptyChat = document.querySelector(".chat-empty-title")?.textContent;
  result.draftCarried = document.getElementById("composer-input").value;
  modelSearch.value = "steady";
  modelSearch.dispatchEvent(new Event("input"));
  const matches = document.querySelectorAll("dialog[open] .model-options button");
  result.modelMatches = Array.from(matches, (button) => button.querySelector(".model-option-name").textContent);
  tap(matches[0]);
  await wait(() => !document.querySelector("dialog[open]") && document.getElementById("model-trigger").textContent.includes("steady-chat"), "model saved");
  result.draftAfterModelChange = document.getElementById("composer-input").value;
  tap(document.querySelector(".chat-empty-title #compose-project"));
  const otherProject = await wait(() => [...document.querySelectorAll("#sheet-actions button")].find((button) => button.textContent === "Beta"), "another project");
  tap(otherProject);
  await wait(() => view() === "compose" && document.querySelector("#view-title #compose-project")?.textContent === "Beta", "new draft in Beta");
  result.otherDraft = document.getElementById("compose-input").value;
  history.back();
  await wait(() => view() === "chat:s-new-1" && document.getElementById("composer-input"), "back to the empty conversation");
  result.originalDraft = document.getElementById("composer-input").value;
  tap(document.getElementById("model-trigger"));
  result.checkedModel = (await wait(() => document.querySelector('dialog[open] button[aria-current="true"] .model-option-name'), "selected model")).textContent;
  tap(document.querySelector("dialog[open] .model-picker-header button"));
  // Reasoning: one tap lists the model's levels with the current one checked.
  tap(await wait(() => document.getElementById("thinking-trigger"), "reasoning control"));
  await wait(() => !document.getElementById("sheet").hidden, "reasoning sheet");
  const levels = [...document.querySelectorAll("#sheet-actions button:not(.cancel)")];
  result.thinkingLevels = levels.map((button) => button.textContent);
  result.thinkingCurrent = document.querySelector('#sheet-actions button[aria-current="true"]')?.textContent;
  const strongest = levels.at(-1).textContent;
  tap(levels.at(-1));
  await wait(() => document.getElementById("thinking-trigger")?.textContent === strongest && !document.querySelector(".composer button.primary").disabled, "reasoning saved");
  result.thinkingSaved = document.getElementById("thinking-trigger").getAttribute("aria-label").endsWith(strongest);
  tap(document.querySelector(".composer button.primary"));
  // The message shows at once, before the Host confirms it.
  result.optimistic = document.querySelector(".msg.user.pending")?.textContent.includes("hello from phone") === true;
  await wait(() => document.querySelector(".composer .stop") && document.querySelector(".working"), "sent");
  result.messages = [...document.querySelectorAll(".msg")].map((n) => n.className.split(" ")[1]);
  result.leaked = document.body.textContent.includes("/secret/path");
  result.strayText.push(document.getElementById("app").innerText);
  // While a reply runs: a working cue, and Stop is the only action until there is text.
  result.working = Boolean(document.querySelector(".working"));
  result.modelBusy = document.getElementById("model-trigger").disabled;
  result.composerRunning = {
    sendHidden: document.querySelector(".composer .send").hidden,
    stop: Boolean(document.querySelector(".composer .stop")?.offsetParent),
  };
  const follow = document.getElementById("composer-input");
  follow.value = "and then?";
  follow.dispatchEvent(new Event("input"));
  result.composerQueue = !document.querySelector(".composer .send").hidden;
  follow.value = "";
  follow.dispatchEvent(new Event("input"));

  // Phone layout: the drawer stays shut, no horizontal scroll, touch-sized controls.
  result.rail = !drawerOpen() && rail.inert && !document.documentElement.classList.contains("has-rail");
  result.horizontalScroll = document.documentElement.scrollWidth > window.innerWidth;
  result.smallTargets = [...document.querySelectorAll("button")].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).length;

  // Back returns to the project's session list.
  history.back();
  await wait(() => view() === "sessions:g-a" && rowByTitle("Fix login flow"), "back to sessions");
  result.backHash = location.hash;
  history.back();
  await wait(() => view() === "home" && rowByTitle("Alpha"), "back to projects");

  tap(document.querySelector("main > button.primary"));
  await wait(() => view() === "compose" && document.getElementById("compose-project"), "new conversation page from the list");
  const second = document.getElementById("compose-input");
  second.value = "hello beta";
  second.dispatchEvent(new Event("input"));
  tap(document.getElementById("compose-project"));
  await wait(() => !document.getElementById("sheet").hidden, "project picker");
  result.picker = [...document.querySelectorAll("#sheet-actions button:not(.cancel)")].map((b) => b.textContent);
  tap(document.querySelector("#sheet-actions button"));
  const scopeWord = await wait(() => {
    const trigger = document.querySelector("#view-title #compose-project");
    return trigger && /^(temporarily|临时)$/.test(trigger.textContent) && trigger;
  }, "temporary scope word");
  result.temporaryTarget = scopeWord.offsetWidth >= 44 && scopeWord.offsetHeight >= 44;
  tap(scopeWord);
  result.temporaryChecked = document.querySelector('#sheet-actions button[aria-selected="true"]')?.textContent;
  tap([...document.querySelectorAll("#sheet-actions button")].find((b) => b.textContent === "Beta"));
  await wait(() => document.querySelector(".compose-scope")?.textContent === "Beta", "Beta chosen");
  result.pickedProject = { hash: location.hash, greeting: document.getElementById("view-title").textContent };
  result.switchedDraft = document.getElementById("compose-input").value;
  tap(document.getElementById("compose-send"));
  // The first message creates the conversation, which sends it at once.
  await wait(() => view() === "chat:s-new-2" && document.querySelector(".msg.user")?.textContent.includes("hello beta"), "sent from the new-conversation page");
  result.pickedHash = location.hash;
  result.firstSendPending = Boolean(document.querySelector(".msg.user.pending"));

  // Disconnecting from the drawer asks first, because pairing again needs a new code.
  tap(document.querySelector(".header .menu"));
  await wait(() => drawerReady(), "drawer for sign-out");
  tap(rail.querySelector(".rail-signout"));
  await wait(() => !document.getElementById("sheet").hidden, "sign-out confirmation");
  result.stillSignedIn = !document.getElementById("pair-code");
  tap(document.querySelector("#sheet-actions button.danger"));
  await wait(() => document.getElementById("pair-code"), "sign-out returns to pairing");
  result.polledApproval = performance.getEntriesByType("resource").some((entry) => new URL(entry.name).pathname === "/pair/status");
  result.pairRequests = performance.getEntriesByType("resource").filter((entry) => new URL(entry.name).pathname === "/pair").length;
  return JSON.stringify(result);
})()`;

async function reverseProxy(t, origin, cert) {
  const connections = new Set();
  const proxy = cert ? createHttpsServer({ cert, key: await readFile(join(certificates, "localhost-key.pem")) }) : createServer();
  proxy.on("request", (incoming, outgoing) => {
    const headers = cert ? { ...incoming.headers, "x-forwarded-proto": "https" } : { ...incoming.headers, host: new URL(origin).host };
    const upstream = request(origin, { path: incoming.url, method: incoming.method, headers }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", (error) => outgoing.destroy(error));
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  proxy.on("upgrade", (incoming, socket, head) => {
    const headers = cert ? { ...incoming.headers, "x-forwarded-proto": "https" } : { ...incoming.headers, host: new URL(origin).host };
    const upstream = request(origin, { path: incoming.url, headers });
    upstream.on("upgrade", (response, remote, remoteHead) => {
      connections.add(remote);
      const lines = Object.entries(response.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.on("error", () => socket.destroy());
      socket.on("error", () => remote.destroy());
      remote.pipe(socket).pipe(remote);
    });
    upstream.on("response", () => socket.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  proxy.on("connection", (socket) => connections.add(socket));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => new Promise((resolve) => {
    for (const socket of connections) socket.destroy();
    proxy.close(resolve);
  }));
  return `${cert ? "https://localhost" : "http://127.0.0.1"}:${proxy.address().port}`;
}

async function runPhone(t, script, { scan = false, blockCookie = false, proxy = false, password, prepare, pluginUi, shot, lang, settingsTab = false, width = 390, height = 844 } = {}) {
  const { electronBinary } = resolveElectronBinary();
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-webui-ui-"));
  const fake = desktop({ dataDir: temp, pluginUi });
  prepare?.(fake);
  const files = await assets();
  if (settingsTab) {
    const { settingsPageAssets } = await import("../electron/main/lan-webui/settings-assets.ts");
    for (const [path, asset] of settingsPageAssets(join(here, "../out/renderer"))) files.set(path, asset);
    assert.ok(files.has("/settings.html"), "build the settings page first");
  }
  const server = createLanServer({
    racp: fake.racpHost,
    assets: files,
    publicVerifier: password ? await makeVerifier(password) : undefined,
  });
  const { port } = await server.start("127.0.0.1", 0);
  const code = password ? "" : server.issueCode().value;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await server.stop();
    fake.racpHost.dispose();
    fake.workspace.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const cert = password ? await readFile(join(certificates, "localhost-cert.pem"), "utf8") : null;
  const pageOrigin = proxy || cert ? await reverseProxy(t, origin, cert) : origin;
  const entry = `${pageOrigin}/${scan ? `#pair=${code}` : ""}`;
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: ${width}, height: ${height}, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    if (${settingsTab}) {
      window.webContents.setWindowOpenHandler(() => ({ action: "allow", overrideBrowserWindowOptions: { show: false, webPreferences: { backgroundThrottling: false } } }));
      window.webContents.once("did-create-window", (tab) => {
        tab.once("closed", () => window.webContents.executeJavaScript("window.settingsClosed = true"));
        tab.webContents.once("did-finish-load", async () => {
          await tab.webContents.executeJavaScript(${JSON.stringify(`(() => {
            const back = () => {
              const button = document.querySelector(".webui-settings-back");
              if (!button) return;
              observer.disconnect();
              button.click();
            };
            const observer = new MutationObserver(back);
            observer.observe(document.body, { subtree: true, childList: true });
            back();
          })()`)});
        });
      });
    }
    const pin = ${JSON.stringify(cert)};
    if (pin) {
      const { X509Certificate } = require("node:crypto");
      const trusted = new X509Certificate(pin);
      window.webContents.session.setCertificateVerifyProc(({ hostname, certificate }, reply) => {
        reply(hostname === "localhost" && new X509Certificate(certificate.data).raw.equals(trusted.raw) ? 0 : -3);
      });
    }
    if (${blockCookie}) {
      window.webContents.session.webRequest.onHeadersReceived({ urls: [${JSON.stringify(`${origin}/pair`)}] }, (details, reply) => {
        const responseHeaders = Object.fromEntries(Object.entries(details.responseHeaders ?? {}).filter(([key]) => key.toLowerCase() !== "set-cookie"));
        reply({ responseHeaders });
      });
    }
    if (${JSON.stringify(Boolean(lang))}) {
      // The command needs a renderer to answer it.
      await window.loadURL("about:blank");
      window.webContents.debugger.attach();
      await window.webContents.debugger.sendCommand("Emulation.setUserAgentOverride", { userAgent: window.webContents.getUserAgent(), acceptLanguage: ${JSON.stringify(lang ?? "")} });
    }
    await window.loadURL(${JSON.stringify(entry)});
    await window.webContents.executeJavaScript(${JSON.stringify(`window.__code = ${JSON.stringify(code)};`)});
    const output = await window.webContents.executeJavaScript(${JSON.stringify(script)});
    if (${JSON.stringify(Boolean(shot))} && process.env.WEBUI_SHOTS) require("node:fs").writeFileSync(path.join(process.env.WEBUI_SHOTS, ${JSON.stringify(`${shot}.png`)}), (await window.webContents.capturePage()).toPNG());
    process.stdout.write("RESULT " + output + "\\n");
    app.exit(0);
  } catch (error) {
    process.stderr.write(String(error && error.stack || error) + "\\n");
    app.exit(1);
  }
});
`);
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "0" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, signal: t.signal });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [exitCode] = await once(child, "close");
  assert.equal(exitCode, 0, stderr);
  const line = stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
  assert.ok(line, stdout + stderr);
  return { result: JSON.parse(line.slice(7)), fake, server };
}

test("a phone pairs with a formatted paste, uses projects and conversations, and signs out", { timeout: 60_000 }, async (t) => {
  const { result, fake, server } = await runPhone(t, journey);

  const { greeting, ...landing } = result.landing;
  assert.match(greeting, /Alpha/);
  assert.deepEqual(landing, { project: "Alpha", sendDisabled: true, mascot: true }, "a visit starts a new conversation in the most recent project");
  assert.deepEqual(result.limits, LAN_ATTACHMENT_LIMITS, "the page checks files against the limits the listener enforces");
  assert.deepEqual(result.drawer, { expanded: "true", modal: "true", pageInert: true });
  assert.deepEqual(result.drawerClosed, { focus: true, pageInert: false, railInert: true }, "Escape closes the drawer and returns to the menu button");
  assert.match(result.projects[0], /^(Temporary conversations|临时会话)$/);
  assert.deepEqual(result.projects.slice(1), ["Alpha", "Beta"]);
  assert.deepEqual(result.recent, ["Scratch", "Second root chat", "Fix login", "A plan"], "recent conversations span every project");
  assert.match(result.recentScope, /Temporary conversations|临时会话/, "a recent row names where it lives");
  assert.deepEqual(result.searchSessions, ["Fix login"]);
  assert.deepEqual(result.markdown, {
    strong: "all",
    codeLang: "sh",
    code: "pnpm test",
    items: 2,
    links: [["https://example.com/docs", "_blank", "noopener noreferrer"]],
    localLinkText: true,
    image: "diagram",
    images: 0,
    scripts: 0,
    pwned: false,
    rawHtmlShown: true,
  });
  assert.match(result.steps.count, /2/);
  assert.equal(result.steps.names, "Read, Bash");
  assert.equal(result.steps.open, false, "tool steps start folded");
  assert.equal(result.copyActions, 1, "copy sits under the last answer of the exchange");
  assert.equal(result.leakedInSteps, false);
  assert.equal(result.archivedHash, "#/p/g-a/archived");
  assert.deepEqual(result.sessions, ["Fix login", "A plan"]);
  assert.equal(result.projectHash, "#/p/g-a");
  assert.ok(result.pinnedMeta.length > 0, "the pinned label is shown");
  assert.equal(fake.meta.sessionMeta["s-a1"].pinned, true);
  assert.equal(result.searchKept, true, "a live search keeps the focused field and its text");
  assert.equal(result.renameFocused, true, "rename opens an in-page field with the current name");
  assert.equal(result.sheetClosed, true);
  assert.equal(fake.sessions.find((session) => session.id === "s-a1").title, "Fix login flow");
  assert.equal(result.composeHash, "#/new/g-a");
  assert.match(result.chatHash, /^#\/s\/s-new-1$/);
  assert.match(result.emptyChat, /Alpha/, "a new conversation shows where it will run");
  assert.equal(result.otherDraft, "", "a different project does not see an existing conversation's draft");
  assert.equal(result.originalDraft, "hello from phone");
  assert.equal(result.draftCarried, "hello from phone", "choosing a model carries the unsent draft into the conversation");
  assert.deepEqual(result.modelMatches, ["Steady"]);
  assert.equal(result.draftAfterModelChange, "hello from phone");
  assert.equal(result.checkedModel, "Steady");
  assert.equal(result.thinkingLevels.length, 4, "do-not-send plus the model's three levels");
  assert.ok(result.thinkingLevels.includes(result.thinkingCurrent), "the current level is checked");
  assert.equal(result.thinkingSaved, true);
  assert.equal(fake.sessions.find(({ id }) => id === "s-new-1").thinkingLevel, "high");
  assert.equal(result.modelBusy, true);
  assert.equal(fake.sessions.find(({ id }) => id === "s-new-1").modelId, "steady-chat");
  assert.equal(result.optimistic, true, "a sent message appears before the Host confirms it");
  assert.equal(result.working, true);
  assert.deepEqual(result.composerRunning, { sendHidden: true, stop: true });
  assert.equal(result.composerQueue, true, "typing while a reply runs offers to queue");
  assert.deepEqual(result.picker.slice(1), ["Alpha", "Beta"]);
  assert.match(result.picker[0], /Temporary conversations|临时会话/);
  assert.equal(result.temporaryTarget, true);
  assert.equal(result.temporaryChecked, result.picker[0]);
  assert.equal(result.switchedDraft, "hello beta");
  assert.deepEqual(result.pickedProject.hash, "#/new/g-b");
  assert.match(result.pickedProject.greeting, /Beta/);
  assert.equal(result.pickedHash, "#/s/s-new-2");
  assert.equal(result.firstSendPending, true, "the first message shows at once");
  assert.deepEqual(fake.calls.filter(([channel]) => channel === "create").map(([, args]) => args[0]), [{ projectPath: "/work/a" }, { projectPath: "/work/b" }]);
  assert.equal(result.stillSignedIn, true, "sign-out waits for confirmation");
  assert.deepEqual(fake.turns.map(({ params }) => [params.sessionId, params.input.text]), [["s-new-1", "hello from phone"], ["s-new-2", "hello beta"]]);
  assert.deepEqual(result.messages, ["user"], "the Host has not recorded the turn yet, so the optimistic bubble stays");
  assert.equal(result.leaked, false);
  for (const text of result.strayText) assert.doesNotMatch(text, /\bnull\b|undefined/, "no placeholder text leaks into the page");
  assert.equal(result.rail, true, "a phone keeps the drawer shut and never docks the rail");
  assert.equal(result.horizontalScroll, false);
  assert.equal(result.smallTargets, 0);
  // The session context card opens from the bar, shows the projection and stays responsive.
  assert.equal(result.contextClosedBefore, true);
  assert.match(result.context.title, /Session context|会话上下文/);
  assert.equal(result.context.branch, "feat/lan-webui-session-context");
  assert.equal(result.context.progress, "2/4", "a cancelled item stays out of the checklist total");
  assert.equal(result.context.count, "2/4");
  assert.deepEqual(result.context.todos, [
    ["is-completed", "Map the session context projection"],
    ["is-completed", "Build the responsive context card"],
    ["is-in_progress", "Check phone, tablet and desktop layouts"],
    ["is-pending", "Run validation and open the pull request"],
    ["is-cancelled", "Drop the placeholder experiment"],
  ]);
  assert.deepEqual(result.context.changes, ["context.js", "styles.css", "notes.md"], "three files preview first");
  assert.match(result.context.all, /All 5|全部 5 项/);
  assert.equal(result.context.expanded, "true");
  assert.equal(result.context.controls, "session-context");
  assert.equal(result.context.focused, true, "opening the card moves focus into it");
  assert.equal(result.context.leaked, false, "no native path, parent path or snapshot id reaches the browser");
  assert.equal(result.context.box.inside, true);
  assert.ok(result.context.box.left >= 4 && result.context.box.viewport - result.context.box.right >= 4, "phone card sits inside the page gutters");
  assert.ok(result.context.box.width >= result.context.box.viewport - 20, `phone card spans the page gutters (${result.context.box.width}px)`);
  assert.equal(result.context.horizontalScroll, false);
  assert.equal(result.context.smallTargets, 0, "every control inside the card keeps a 44px target");
  assert.deepEqual(result.context.allChanges, ["context.js", "styles.css", "notes.md", "README.md", "03-lan-webui-mvp.md"]);
  assert.match(result.context.allLabel, /Show less|收起/);
  assert.equal(result.context.partial, false, "all five files fit the response");
  assert.equal(result.context.todosFolded, true);
  assert.deepEqual(result.context.closed, { hidden: true, focus: "context-toggle", expanded: "false" }, "Escape closes the card and restores the toggle");
  assert.equal(result.context.reopened, true, "a fresh open restores the default groups");
  assert.equal(result.context.outsideClosed, true, "a press elsewhere closes the card");
  assert.equal(result.context.outsideFocused, true, "a press elsewhere returns focus to the toggle");
  assert.equal(result.backHash, "#/p/g-a");
  assert.equal(result.polledApproval, false);
  assert.equal(result.pairRequests, 1, "invalid input and a duplicate submit did not reach the listener");
  assert.equal(server.devices().length, 0, "browser sign-out revoked its device");
});

async function openContextCard(t, options) {
  const script = String.raw`(async () => {
    const wait = async (fn) => {
      for (let i = 0; i < 200; i += 1) {
        const value = fn();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("timed out");
    };
    const code = await wait(() => document.getElementById("pair-code"));
    code.value = window.__code;
    document.querySelector(".pair").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => document.getElementById("app").dataset.view !== "pair");
    location.hash = "#/s/s-a1";
    await wait(() => document.getElementById("app").dataset.view === "chat:s-a1" && document.getElementById("context-toggle"));
    document.getElementById("context-toggle").click();
    const card = await wait(() => {
      const node = document.getElementById("session-context");
      return node && !node.hidden && node.querySelector(".context-todo") ? node : null;
    });
    await Promise.all(card.getAnimations().map((animation) => animation.finished.catch(() => {})));
    const box = card.getBoundingClientRect();
    return JSON.stringify({
      viewport: Math.round(window.innerWidth),
      box: { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width), inside: box.left >= 0 && box.right <= window.innerWidth },
      rail: document.documentElement.classList.contains("has-rail"),
      horizontalScroll: document.documentElement.scrollWidth > window.innerWidth,
      smallTargets: [...card.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().height < 44).length,
      preview: [...card.querySelectorAll(".context-change-name")].map((node) => node.textContent),
      todoCount: card.querySelectorAll(".context-todo").length,
    });
  })()`;
  const { result } = await runPhone(t, script, options);
  return result;
}

test("the session context card adapts from a tablet to a desktop window", { timeout: 90_000 }, async (t) => {
  const tablet = await openContextCard(t, { width: 820, height: 1180 });
  assert.ok(tablet.viewport < 1024, `tablet viewport ${tablet.viewport}`);
  assert.equal(tablet.rail, false, "a tablet keeps the phone navigation");
  assert.equal(tablet.box.inside, true);
  assert.ok(tablet.box.width >= 340 && tablet.box.width <= 382, `tablet card stays compact (${tablet.box.width}px)`);
  assert.ok(tablet.box.left > 40, "tablet card is not a full-width drop-down");
  assert.ok(tablet.box.right <= tablet.viewport - 8 && tablet.box.right >= tablet.viewport - 80, "tablet card hangs from the bar's right side");
  assert.equal(tablet.horizontalScroll, false);
  assert.equal(tablet.smallTargets, 0);
  assert.deepEqual(tablet.preview, ["context.js", "styles.css", "notes.md"]);
  assert.equal(tablet.todoCount, 5);

  const desktop = await openContextCard(t, { width: 1280, height: 800 });
  assert.ok(desktop.viewport >= 1024, `desktop viewport ${desktop.viewport}`);
  assert.equal(desktop.rail, true, "a wide window docks the rail");
  assert.equal(desktop.box.inside, true);
  assert.ok(desktop.box.width >= 360 && desktop.box.width <= 382, `desktop card keeps its compact width (${desktop.box.width}px)`);
  assert.ok(desktop.box.left > desktop.viewport / 2, "desktop card anchors to the right side of the pane");
  assert.ok(desktop.box.right <= desktop.viewport - 8 && desktop.box.right >= desktop.viewport - 160, "desktop card hangs from the pane's right edge");
  assert.equal(desktop.horizontalScroll, false);
  assert.ok(desktop.smallTargets > 0, "a mouse gets Desktop density instead of touch targets");
  assert.equal(desktop.todoCount, 5);
});

test("the context card reads only when opened, retries a failed source and ignores stale replies", { timeout: 60_000 }, async (t) => {
  const contextReads = [];
  const script = String.raw`(async () => {
    const wait = async (fn, label) => {
      for (let i = 0; i < 240; i += 1) {
        const value = fn();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("timed out waiting for " + label);
    };
    const requests = [];
    let hold = false;
    let release = null;
    ${trackLinks}
    {
      const connect = LanRacp.connect;
      LanRacp.connect = (options) => {
        const link = connect(options);
        const call = link.call;
        link.call = async (operation, params, key) => {
          if (operation !== "session/context") return call(operation, params, key);
          requests.push(params.sessionId);
          const held = hold;
          hold = false;
          const value = await call(operation, params, key);
          if (held) await new Promise((resolve) => { release = resolve; });
          return value;
        };
        return link;
      };
    }
    const code = await wait(() => document.getElementById("pair-code"), "pair form");
    code.value = window.__code;
    document.querySelector(".pair").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => document.getElementById("app").dataset.view !== "pair", "paired");
    location.hash = "#/s/s-a1";
    await wait(() => document.getElementById("app").dataset.view === "chat:s-a1" && document.getElementById("context-toggle") && document.querySelector(".msg.md"), "conversation");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const panel = () => document.getElementById("session-context");
    const toggle = () => document.getElementById("context-toggle");
    const result = { closedRequests: requests.length, closedHidden: panel().hidden };
    // The fixture fails the first review read: todo stays, files are missing, Try again shows.
    toggle().click();
    await wait(() => !panel().hidden && panel().querySelector(".context-todo") && panel().querySelector(".context-failed"), "partial card");
    result.partial = {
      todos: panel().querySelectorAll(".context-todo").length,
      files: panel().querySelectorAll(".context-change").length,
      retry: Boolean(panel().querySelector("#context-retry")),
      text: panel().querySelector(".context-failed").textContent,
    };
    // Retry succeeds and replaces the partial state in place.
    panel().querySelector("#context-retry").click();
    await wait(() => panel().querySelectorAll(".context-change").length === 3 && !panel().querySelector(".context-failed"), "retry succeeded");
    result.retried = {
      files: [...panel().querySelectorAll(".context-change-name")].map((node) => node.textContent),
      failed: Boolean(panel().querySelector(".context-failed")),
    };
    // Hold a reply for this session, close, then open another session's card.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait(() => panel().hidden, "closed");
    hold = true;
    toggle().click();
    await wait(() => typeof release === "function", "held request");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait(() => panel().hidden, "closed while loading");
    location.hash = "#/s/s-b1";
    await wait(() => document.getElementById("app").dataset.view === "chat:s-b1" && toggle() && document.querySelector(".msg.user"), "other conversation");
    toggle().click();
    await wait(() => !panel().hidden && panel().querySelectorAll(".context-change-name").length === 1, "other card");
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    result.stale = {
      hidden: panel().hidden,
      branch: document.getElementById("context-branch").textContent,
      files: [...panel().querySelectorAll(".context-change-name")].map((node) => node.textContent),
      todos: panel().querySelectorAll(".context-todo").length,
    };
    result.finalRequests = requests.length;
    return JSON.stringify(result);
  })()`;
  const { result } = await runPhone(t, script, {
    prepare(fake) {
      const original = fake.host.call.bind(fake.host);
      let failures = 1;
      fake.host.call = async (method, params) => {
        if (method === "review.sessionFiles" || method === "todos.get") {
          contextReads.push(`${method === "review.sessionFiles" ? "files" : "todos"}:${params.sessionId}`);
        }
        if (method === "review.sessionFiles" && failures > 0) {
          failures -= 1;
          throw new Error("review index unavailable");
        }
        return original(method, params);
      };
    },
  });
  assert.equal(result.closedHidden, true);
  assert.equal(result.closedRequests, 0, "closed cards never read context");
  assert.equal(result.partial.todos, 5, "the readable checklist stays when the file read fails");
  assert.equal(result.partial.files, 0);
  assert.equal(result.partial.retry, true);
  assert.match(result.partial.text, /could not be loaded|未能加载/);
  assert.deepEqual(result.retried, { files: ["context.js", "styles.css", "notes.md"], failed: false });
  assert.deepEqual(result.stale, { hidden: false, branch: "main", files: ["index.ts"], todos: 0 }, "a late reply never repaints the newly opened card");
  assert.equal(result.finalRequests, 4, "one failed read, one retry, one held read and one for the other session");
  assert.equal(contextReads.filter((entry) => entry === "files:s-a1").length, 3);
  assert.equal(contextReads.filter((entry) => entry === "files:s-b1").length, 1);
});

/** Pair, open a conversation and settle what it waits for with real taps. */
const decide = (sessionId, script) => String.raw`(async () => {
  const wait = async (fn, label) => {
    for (let i = 0; i < 200; i += 1) {
      const value = fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("timed out waiting for " + label);
  };
  const tap = (control) => {
    control.scrollIntoView({ block: "center" });
    const bounds = control.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    if (!hit || !(control.contains(hit) || hit.contains(control))) throw new Error("Pointer blocked by " + (hit?.className || "nothing"));
    control.click();
  };
  const measure = (node) => ({
    inside: node.getBoundingClientRect().top >= 0 && node.getBoundingClientRect().bottom <= window.innerHeight,
    small: [...node.querySelectorAll("button, label")].filter((control) => control.getBoundingClientRect().height < 44).length,
    scroll: document.documentElement.scrollWidth > window.innerWidth,
  });
  ${trackLinks}
  await wait(() => document.getElementById("pair-code")?.value === window.__code, "code");
  document.querySelector('.pair button[type="submit"]').click();
  await wait(() => document.getElementById("app").dataset.view === "compose", "paired");
  location.hash = "#/s/${sessionId}";
  const card = await wait(() => document.querySelector(".decision"), "card");
  await wait(() => !card.querySelector(".secondary").disabled, "card armed");
  ${script}
})()`;
const noProblems = { inside: true, small: 0, scroll: false };

test("a phone shows what a tool would do and allows it", { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, decide("s-a1", String.raw`
    const result = { title: card.querySelector("h2").textContent, text: card.innerText, layout: measure(card), step: document.querySelector(".msg.tool").innerText };
    tap(document.getElementById("decision-tool-approvalAllowOnce"));
    await wait(() => !document.querySelector(".decision"), "card gone");
    return JSON.stringify(result);`), { scan: true, prepare: (fake) => { fake.activeTurns.set("s-a1", "desktop-turn"); fake.requestToolPermission("s-a1"); } });
  assert.match(result.title, /Bash/);
  for (const text of ["fixture only", "/private/workspace/file"]) assert.ok(result.text.includes(text), text);
  assert.match(result.step, /Bash[\s\S]*pnpm test[\s\S]*(Failed|失败)/, "a step says what it did");
  assert.deepEqual(result.layout, noProblems);
  assert.deepEqual(fake.decisions.map(({ decision }) => decision), ["allow-once"]);
});

test("a phone answers a question, keeping the answer through a refresh", { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, decide("s-a1", String.raw`
    const submit = () => document.getElementById("decision-input-questionSubmit");
    const result = { layout: measure(card), early: submit().disabled };
    tap(document.getElementById("answer-0-0").closest("label"));
    const own = document.getElementById("answer-1");
    own.focus();
    own.value = "Keep it small";
    own.dispatchEvent(new Event("input"));
    const before = document.querySelector(".messages");
    const link = links.at(-1);
    const call = link.call;
    link.call = async (operation, ...input) => {
      const answer = await call(operation, ...input);
      return operation === "session/conversation" ? { ...answer, liveText: "Still here" } : answer;
    };
    link.options.onChange({});
    await wait(() => document.querySelector(".messages") !== before, "refresh");
    result.kept = [document.getElementById("answer-0-0").checked, document.getElementById("answer-1").value, document.activeElement?.id];
    tap(submit());
    await wait(() => !document.querySelector(".decision"), "answered");
    return JSON.stringify(result);`), { scan: true, prepare: (fake) => {
    fake.activeTurns.set("s-a1", "desktop-turn");
    fake.ask("s-a1", [{ question: "Which database?", options: [{ label: "SQLite", description: "One file" }, "Postgres"] }, { question: "Anything else?", options: [] }]);
  } });
  assert.deepEqual(result, { layout: noProblems, early: true, kept: [true, "Keep it small", "answer-1"] });
  assert.deepEqual(fake.answers.map(({ answers }) => answers), [[["SQLite"], ["Keep it small"]]]);
});

test("a phone reads a plan and approves it with the permission it picks", { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, decide("s-plan", String.raw`
    const result = { layout: measure(card), heading: card.querySelector(".md h1, .md h2, .md h3")?.textContent, bar: document.querySelector(".header-sub").textContent, composer: Boolean(document.getElementById("composer-input")) };
    tap(document.getElementById("proposal-auto").closest("label"));
    tap(document.getElementById("decision-proposal-proposalApprove"));
    await wait(() => !document.querySelector(".decision"), "approved");
    return JSON.stringify(result);`), { scan: true, prepare: (fake) => fake.propose("s-plan", { markdown: "# Steps\n\n" + Array.from({ length: 40 }, (_, i) => `${i + 1}. Step`).join("\n") }) });
  assert.match(result.bar, /Plan|计划/);
  assert.deepEqual([result.layout, result.heading, result.composer], [noProblems, "Steps", true]);
  assert.deepEqual(fake.decisions.map(({ action, targetPermissionMode }) => [action, targetPermissionMode]), [["approve", "auto"]]);
});

/** Pair and open the conversation; `script` uses its menu and composer. */
const inConversation = (script) => String.raw`(async () => {
  const wait = async (fn, label) => {
    for (let i = 0; i < 200; i += 1) {
      const value = fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("timed out waiting for " + label);
  };
  const tap = (control) => {
    control.scrollIntoView({ block: "center" });
    const bounds = control.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    if (!hit || !control.contains(hit)) throw new Error("Pointer blocked by " + (hit?.className || "nothing"));
    control.click();
  };
  const pick = async (label) => tap(await wait(() => [...document.querySelectorAll("#sheet-actions button")].find((button) => label.test(button.textContent)), "menu entry " + label));
  const menu = async (label) => { tap(document.querySelector(".header [aria-haspopup='dialog']:last-child")); await pick(label); };
  const small = (root) => [...root.querySelectorAll("button, summary, select")].filter((node) => node.offsetParent && node.getBoundingClientRect().height < 44).length;
  await wait(() => document.getElementById("pair-code")?.value === window.__code, "code");
  document.querySelector('.pair button[type="submit"]').click();
  await wait(() => document.getElementById("app").dataset.view === "compose", "paired");
  location.hash = "#/s/s-a1";
  await wait(() => document.getElementById("composer-input"), "conversation");
  ${script}
})()`;
const TASK_SEND = (label, text) => String.raw`
  tap(document.getElementById("task-trigger"));
  await pick(${label});
  const result = { chip: document.getElementById("task-trigger").textContent };
  await wait(() => document.getElementById("task-trigger").textContent !== result.chip, "task chosen");
  result.chip = document.getElementById("task-trigger").textContent;
  result.model = document.getElementById("model-trigger").offsetWidth;
  const pickers = document.querySelector(".composer-pickers");
  result.fits = pickers.scrollWidth <= pickers.clientWidth;
  result.wide = document.documentElement.scrollWidth > window.innerWidth;
  const input = document.getElementById("composer-input");
  result.hint = input.placeholder;
  input.value = ${JSON.stringify(text)};
  input.dispatchEvent(new Event("input"));
  tap(document.querySelector(".composer .send"));
  await wait(() => document.querySelector(".composer .stop"), "running");
  return JSON.stringify(result);`;

for (const [lang, chip] of [["en-US", "Goal"], ["zh-CN", "目标"]]) test(`a phone starts a goal with its next message (${lang})`, { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, inConversation(TASK_SEND("/Work on a goal|持续完成目标/", "Make every test pass")), { scan: true, lang });
  assert.equal(result.chip, chip);
  assert.ok(result.model >= 84, `the model keeps its name (${result.model}px)`);
  assert.equal(result.fits, true, "every chooser is in view");
  assert.match(result.hint, /goal|目标/);
  assert.equal(result.wide, false);
  assert.deepEqual(fake.prompts.map(({ content, startGoal }) => [content, startGoal]), [["Make every test pass", true]]);
});

test("a phone enters Plan before sending what to plan", { timeout: 60_000 }, async (t) => {
  const received = [];
  const { fake } = await runPhone(t, inConversation(TASK_SEND("/Plan first|先做计划/", "Plan the login page")), {
    scan: true,
    prepare: (fixture) => fixture.handlers.set({ [IPC.invoke.taskEnterPlan]: async () => {
      assert.equal(fixture.prompts.length, 0, "Plan comes first");
      return { ok: true, task: { kind: "plan", phase: "writing" } };
    } }, received),
  });
  assert.deepEqual(received.map(([channel, [input]]) => [channel, input]), [[IPC.invoke.taskEnterPlan, { sessionId: "s-a1" }]]);
  assert.deepEqual(fake.prompts.map(({ content, startGoal }) => [content, startGoal === true]), [["Plan the login page", false]]);
});

test("a phone reads the changes of an exchange and takes one back", { timeout: 60_000 }, async (t) => {
  const received = [];
  let state = "active";
  const change = (snapshotId, path, extra) => ({ message: { toolResult: { details: { review: {
    version: 1, snapshotId, messageId: "m3", path, operation: "edit", status: "modified", state: "active", additions: 1, deletions: 1, reversible: true,
    hunks: [{ header: "@@ -1,2 +1,2 @@", lines: [{ type: "context", text: "const a = 1;" }, { type: "del", text: "const b = 2;" }, { type: "add", text: "const b = 3; // <script>" }] }], ...extra,
  } } } } });
  const { result } = await runPhone(t, inConversation(String.raw`
    await menu(/^(Changes|文件改动)$/);
    const panel = document.getElementById("changes");
    await wait(() => panel.querySelectorAll(".work-item").length === 2, "changes");
    const result = { turns: [...document.querySelectorAll("#changes-turns option")].map((option) => option.textContent), small: small(panel) };
    const first = panel.querySelector(".work-item");
    tap(first.querySelector("summary"));
    result.lines = [...first.querySelectorAll(".diff-line")].map((line) => [line.className.replace("diff-line ", ""), line.textContent]);
    result.wide = document.documentElement.scrollWidth > window.innerWidth;
    const revert = first.querySelector(".change-revert");
    tap(revert);
    result.asked = revert.textContent;
    tap(revert);
    await wait(() => panel.querySelector(".work-item.undone"), "undone");
    result.again = Boolean(panel.querySelector(".work-item.undone .change-revert"));
    panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    result.closed = panel.hidden && !document.getElementById("app").inert;
    return JSON.stringify(result);`), {
    scan: true,
    prepare: (fixture) => fixture.handlers.set({
      [IPC.invoke.workspaceReviewTurns]: async () => ({ turns: [
        { id: "t2", title: "Fix the login", changeCount: 2 }, { id: "t1", title: "Only a question", changeCount: 0 }, { id: "t0", title: "Set up", changeCount: 1 },
      ] }),
      // Two pages, to show that the page asks for the rest.
      [IPC.invoke.workspaceReviewChanges]: async ({ offset }) => (offset ? { turnId: "t2", changes: [change("snap-2", "README.md")] }
        : { turnId: "t2", changes: [change("snap-1", "src/login/index.ts", { state })], nextOffset: 1 }),
      [IPC.invoke.workspaceReviewRollback]: async ({ snapshotId }) => { state = "rolledBack"; return { status: "rolledBack", snapshotId }; },
    }, received),
  });
  assert.equal(result.turns.length, 2, "an exchange without changes is not offered");
  assert.deepEqual(result.lines, [["hunk", "@@ -1,2 +1,2 @@"], ["context", "  const a = 1;"], ["del", "− const b = 2;"], ["add", "+ const b = 3; // <script>"]]);
  assert.match(result.asked, /again|再点/, "undoing asks first");
  assert.deepEqual([result.small, result.wide, result.again, result.closed], [0, false, false, true]);
  assert.deepEqual(received.filter(([channel]) => channel === IPC.invoke.workspaceReviewRollback).map(([, [input]]) => input), [{ sessionId: "s-a1", snapshotId: "snap-1" }]);
});

test("a phone sees background work, reads its output and stops it", { timeout: 60_000 }, async (t) => {
  const received = [];
  const task = { id: "job-1", sessionId: "s-a1", command: "pnpm dev", commandShellId: "bash", state: "running", elapsedMs: 65_000 };
  const { result } = await runPhone(t, inConversation(String.raw`
    await menu(/^(Background work|后台工作)$/);
    const panel = document.getElementById("work");
    await wait(() => panel.querySelectorAll(".work-item").length === 2, "work");
    const result = { names: [...panel.querySelectorAll(".work-name")].map((node) => node.textContent), meta: panel.querySelectorAll(".work-meta")[1].textContent, small: small(panel) };
    tap(document.getElementById("work-job-1"));
    await wait(() => /listening/.test(panel.textContent), "output");
    tap(document.getElementById("work-stop-job-1"));
    await wait(() => !document.getElementById("work-stop-job-1"), "stopped");
    result.open = document.getElementById("work-job-1").parentElement.open;
    return JSON.stringify(result);`), {
    scan: true,
    prepare: (fixture) => fixture.handlers.set({
      [IPC.invoke.backgroundTasksList]: async () => ({ version: 1, tasks: [task, { ...task, id: "job-2", sessionId: "s-b1", command: "other conversation" }] }),
      [IPC.invoke.backgroundTasksOutput]: async ({ id }) => ({ id, state: task.state, stdout: "listening on 3000", stderr: "", truncated: false }),
      [IPC.invoke.backgroundTasksStop]: async () => { task.state = "stopped"; return { ok: true, found: true }; },
      [IPC.invoke.subagentsList]: async () => ({ pendingDeliveryCount: 0, subagents: [{ delegationId: "d1", sessionId: "s-a1", agentName: "explorer", status: "completed", turns: 2, toolCalls: 5, startedAt: 1000, completedAt: 4000, report: "Found it" }] }),
    }, received),
  });
  assert.deepEqual(result.names, ["explorer", "pnpm dev"], "work of other conversations stays out");
  assert.match(result.meta, /1:05/);
  assert.deepEqual([result.small, result.open], [0, true], "a refresh keeps the entry open");
  assert.deepEqual(received.filter(([channel]) => channel === IPC.invoke.backgroundTasksStop).map(([, [input]]) => input), [{ id: "job-1" }]);
});

test("a phone folds alternating progress by exchange and keeps manual expansion during streaming", { timeout: 30_000 }, async (t) => {
  const script = String.raw`(async () => {
    ${trackLinks}
    const wait = async (check) => {
      const deadline = performance.now() + 5000;
      while (!check()) {
        if (performance.now() > deadline) throw new Error("Timed out: " + check);
        await new Promise(requestAnimationFrame);
      }
    };
    await wait(() => document.getElementById("pair-code")?.value === window.__code);
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => document.getElementById("app").dataset.view === "compose");
    const link = links.at(-1);
    const call = link.call;
    let phase = 0;
    link.call = async (...args) => {
      const value = await call(...args);
      if (args[0] === "session/conversation") {
        value.activeTurnId = phase < 2 ? "active" : null;
        value.liveText = phase === 1 ? "Streaming" : "";
        const rows = [["user", "First"], ["assistant", "Prior answer"], ["user", "Next"],
          ["assistant", "Inspect"], ["tool", "Read"], ["assistant", "Test"], ["tool", "Bash"],
          ["assistant", "Retry"], ["tool", "Bash"]];
        if (phase === 2) rows.push(["assistant", "Final answer"]);
        value.messages.items = rows.map(([role, text], i) => ({ id: String(i), role, text, failed: i === 6 }));
      }
      return value;
    };
    location.hash = "#/s/s-a1";
    const group = () => document.querySelector("details.steps");
    const visible = () => document.querySelector(".messages").innerText;
    await wait(group);
    const result = { folded: !group().open && !visible().includes("Inspect"), latest: visible().includes("Retry"),
      failed: !!group().querySelector("summary .tool-failed"), prior: visible().includes("Prior answer") };
    group().querySelector("summary").click();
    await wait(() => visible().includes("Inspect"));
    phase = 1;
    link.options.onChange({});
    await wait(() => document.querySelector(".msg.live"));
    result.kept = group().open && visible().includes("Streaming");
    group().querySelector("summary").click();
    phase = 2;
    link.options.onChange({});
    await wait(() => visible().includes("Final answer"));
    result.settled = !group().open && !visible().includes("Retry") && document.querySelectorAll(".msg-actions").length === 2;
    result.count = group().querySelector(".steps-count").textContent;
    group().querySelector("summary").click();
    result.order = [...group().querySelectorAll(".msg")].map(row => row.querySelector("p, .tool-name").textContent);
    result.fits = document.documentElement.scrollWidth <= innerWidth;
    return JSON.stringify(result);
  })()`;
  const { result } = await runPhone(t, script, { scan: true });
  assert.match(result.count, /3/);
  assert.deepEqual(result.order, ["Inspect", "Read", "Test", "Bash", "Retry", "Bash"]);
  for (const key of ["folded", "latest", "failed", "prior", "kept", "settled", "fits"]) assert.equal(result[key], true, key);
});

test("late history stays with its chat while the current chat can page through a refresh", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (check) => {
      const deadline = performance.now() + 5000;
      while (!check()) {
        if (performance.now() > deadline) throw new Error("Timed out: " + check);
        await new Promise(requestAnimationFrame);
      }
    };
    const older = () => document.querySelector(".load-older");
    const messages = () => document.querySelector(".messages").textContent;
    const view = () => document.getElementById("app").dataset.view;
    ${trackLinks}
    const refresh = async () => {
      const button = older();
      links.at(-1).options.onChange({});
      await wait(() => older() && older() !== button);
    };
    let reads = 0;
    const pages = new Map();
    {
      const connect = LanRacp.connect;
      LanRacp.connect = (options) => {
        const link = connect(options);
        const call = link.call;
        link.call = async (operation, params, key) => {
          const id = params.sessionId;
          if (operation === "session/transcript") {
            return new Promise((resolve) => pages.set(id, {
              cursor: params.cursor, finish: (text, nextCursor) => resolve({ items: [{ id: text, role: "user", text }], nextCursor }),
            }));
          }
          const value = await call(operation, params, key);
          // New text every time, so each refresh rebuilds the page.
          if (operation === "session/conversation") Object.assign(value, { liveText: "part " + (reads += 1) }).messages.nextCursor = id === "s-a1" ? "80" : "40";
          return value;
        };
        return link;
      };
    }

    await wait(() => document.getElementById("pair-code")?.value === window.__code);
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => view() === "compose");
    location.hash = "#/s/s-a1";
    await wait(() => view() === "chat:s-a1" && older());
    older().click();
    await wait(() => pages.has("s-a1"));
    location.hash = "#/s/s-b1";
    await wait(() => view() === "chat:s-b1" && older());
    pages.get("s-a1").finish("Older message from A", "70");
    await refresh();
    const showedA = messages().includes("Older message from A");

    older().click();
    await wait(() => pages.has("s-b1"));
    await refresh();
    pages.get("s-b1").finish("Older message from B", null);
    await wait(() => messages().includes("Older message from B"));
    return JSON.stringify({ showedA, cursor: pages.get("s-b1").cursor, hasMore: Boolean(older()) });
  })()`;
  const { result } = await runPhone(t, script, { scan: true });
  assert.deepEqual(result, { showedA: false, cursor: "40", hasMore: false });
});

const scanJourney = String.raw`(async () => {
  const field = () => document.getElementById("pair-code");
  async function wait(check) {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      if (check()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error("Scanned code did not advance the pairing flow");
  }
  await wait(() => field()?.value === window.__code && !location.hash);
  const other = window.__code === "000000" ? "111111" : "000000";
  location.hash = "#pair=" + other;
  await wait(() => field()?.value === other && !location.hash);
  location.hash = "#pair=" + window.__code;
  await wait(() => field()?.value === window.__code && !location.hash);
  const submittedEarly = performance.getEntriesByType("resource").some((entry) => new URL(entry.name).pathname === "/pair");
  document.querySelector('.pair button[type="submit"]').click();
  await wait(() => document.getElementById("compose-project"));
  return JSON.stringify({ submittedEarly, fragment: location.hash });
})()`;

test("a scanned fragment prefills and clears without redeeming the code until submit", { timeout: 60_000 }, async (t) => {
  const { result, server } = await runPhone(t, scanJourney, { scan: true });
  assert.deepEqual(result, { submittedEarly: false, fragment: "" });
  assert.equal(server.devices().length, 1);
});

const rejectedCookieJourney = String.raw`(async () => {
  const deadline = performance.now() + 5000;
  const input = () => document.getElementById("pair-code");
  while (!input()?.value && performance.now() < deadline) await new Promise(requestAnimationFrame);
  document.querySelector('.pair button[type="submit"]').click();
  while (performance.now() < deadline) {
    const status = document.getElementById("pair-status")?.textContent;
    if (/cookies|Cookie/.test(status ?? "")) return JSON.stringify({ prompted: true, cleared: input().value === "" });
    await new Promise(requestAnimationFrame);
  }
  throw new Error("A rejected session cookie did not show an actionable pairing error");
})()`;

test("a browser that rejects the session cookie gets an actionable pairing error", { timeout: 60_000 }, async (t) => {
  const { result, server } = await runPhone(t, rejectedCookieJourney, { scan: true, blockCookie: true });
  assert.deepEqual(result, { prompted: true, cleared: true });
  assert.equal(server.code(), null, "the one-time code was accepted, not retried");
});

test("a proxy that rewrites Host still gets actionable pairing guidance for a foreign Origin", { timeout: 30_000 }, async (t) => {
  const script = String.raw`(async () => {
    const deadline = performance.now() + 5000;
    const input = () => document.getElementById("pair-code");
    while (!input()?.value && performance.now() < deadline) await new Promise(requestAnimationFrame);
    const submit = document.querySelector('.pair button[type="submit"]');
    submit.click();
    while (submit.disabled && performance.now() < deadline) await new Promise(requestAnimationFrame);
    return JSON.stringify(document.getElementById("pair-status").textContent);
  })()`;
  const { result, server } = await runPhone(t, script, { scan: true, proxy: true });
  assert.match(result, /LAN WebUI|局域网 WebUI/);
  assert.equal(server.devices().length, 0);
  assert.ok(server.code());
});

test("a browser signs in through an HTTPS proxy without a preset hostname or pairing code", { timeout: 30_000 }, async (t) => {
  const password = "only local fake WebUI access";
  const script = `(async () => {
    ${trackLinks}
    const wait = async (predicate) => {
      const deadline = performance.now() + 8000;
      while (!predicate()) {
        if (performance.now() > deadline) throw new Error("Public sign-in did not advance");
        await new Promise(requestAnimationFrame);
      }
    };
    const field = () => document.querySelector('.pair input[type="password"]');
    await wait(field);
    const submit = document.querySelector('.pair button[type="submit"]');
    field().value = "wrong";
    submit.click();
    await wait(() => !submit.disabled && /password|密码/i.test(document.getElementById("pair-status").textContent));
    field().value = ${JSON.stringify(password)};
    submit.click();
    await wait(() => document.getElementById("compose-project"));
    const me = await fetch("/session").then(response => response.json());
    const projects = await links.at(-1).call("project/catalog", {});
    const logout = await fetch("/logout", { method: "POST", headers: { "X-CSRF-Token": me.csrf } });
    await wait(field);
    return JSON.stringify({ projects: projects.items.length, logout: logout.status, after: (await fetch("/session")).status,
      private: !document.cookie && !location.href.includes(${JSON.stringify(password)}) });
  })()`;
  const { result, server } = await runPhone(t, script, { password });
  assert.deepEqual(result, { projects: 2, logout: 200, after: 401, private: true });
  assert.equal(server.devices().length, 0);
});

test("a legacy pending response tells the user to restart the desktop", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const field = () => document.getElementById("pair-code");
    const deadline = performance.now() + 5000;
    while (!field() && performance.now() < deadline) await new Promise(requestAnimationFrame);
    const request = window.fetch.bind(window);
    window.fetch = (path, options) => path === "/pair"
      ? Promise.resolve(Response.json({ state: "pending" })) : request(path, options);
    field().value = window.__code;
    document.querySelector('.pair button[type="submit"]').click();
    while (performance.now() < deadline) {
      const status = document.getElementById("pair-status")?.textContent ?? "";
      if (/Restart PI-Desktop|重启 PI-Desktop/.test(status)) return JSON.stringify(true);
      await new Promise(requestAnimationFrame);
    }
    throw new Error("Missing restart guidance for the old pairing response");
  })()`;
  assert.equal((await runPhone(t, script)).result, true);
});

test("the shipped Markdown renderer keeps GFM structure and defuses unsafe input", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    while (!window.LanMarkdown) await new Promise(requestAnimationFrame);
    const options = { labels: { copyCode: "Copy code", image: "Image" }, onCopy() {} };
    const html = (source) => {
      const box = document.createElement("div");
      box.append(window.LanMarkdown.render(source, options));
      return box.innerHTML;
    };
    return JSON.stringify({
      nested: html("- a\n  - b\n- c"),
      ordered: html("3. x\n4. y"),
      table: html("| a | b |\n|:-|-:|\n| 1 \\| 2 | ${"`"}x|y${"`"} |"),
      inlineFence: html("${"```"}code${"```"} stays inline"),
      unterminated: html("${"```"}js\nlet a = 1;"),
      quote: html("> **hi**\n> there"),
      unsafeLink: html("[x](javascript:alert(1)) [y](https://ok.test/a)"),
      arithmetic: html("2 * 3 * 4"),
      bareUrl: html("see https://ok.test/path."),
      heading: html("## Title ##"),
      softBreak: html("one\ntwo  \nthree"),
    });
  })()`;
  const { result } = await runPhone(t, script);
  assert.equal(result.nested, "<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c</p></li></ul>");
  assert.equal(result.ordered, '<ol start="3"><li><p>x</p></li><li><p>y</p></li></ol>');
  assert.match(result.table, /^<div class="table-wrap"><table><thead><tr><th>a<\/th><th class="align-right">b<\/th><\/tr><\/thead>/);
  assert.match(result.table, /<tbody><tr><td>1 \| 2<\/td><td class="align-right"><code>x\|y<\/code><\/td><\/tr><\/tbody>/);
  assert.equal(result.inlineFence, "<p><code>code</code> stays inline</p>");
  assert.match(
    result.unterminated,
    /<span class="code-lang">js<\/span>.*<pre><code><span class="tok-kw">let<\/span> a = <span class="tok-num">1<\/span>;<\/code><\/pre>/,
  );
  assert.equal(result.quote, "<blockquote><p><strong>hi</strong>\nthere</p></blockquote>");
  assert.equal(result.unsafeLink, '<p><span>x</span> <a href="https://ok.test/a" target="_blank" rel="noopener noreferrer">y</a></p>');
  assert.equal(result.arithmetic, "<p>2 * 3 * 4</p>");
  assert.equal(result.bareUrl, '<p>see <a href="https://ok.test/path" target="_blank" rel="noopener noreferrer">https://ok.test/path</a>.</p>');
  assert.equal(result.heading, "<h2>Title</h2>");
  assert.equal(result.softBreak, "<p>one\ntwo<br>three</p>");
});

test("a phone continues a PTC conversation, whose model stays with Desktop", { timeout: 30_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (check) => {
      const deadline = performance.now() + 5000;
      while (!check()) {
        if (performance.now() > deadline) throw new Error("PTC phone journey timed out at " + location.hash);
        await new Promise(requestAnimationFrame);
      }
    };
    await wait(() => document.getElementById("pair-code")?.value === window.__code);
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => document.getElementById("app").dataset.view === "compose");
    location.hash = "#/s/s-a1";
    await wait(() => document.getElementById("composer-input"));
    const result = { bar: document.querySelector(".header-sub").textContent, model: Boolean(document.getElementById("model-trigger")) };
    const input = document.getElementById("composer-input");
    input.value = "Go on";
    input.dispatchEvent(new Event("input"));
    document.querySelector(".composer .send").click();
    await wait(() => document.querySelector(".composer .stop"));
    return JSON.stringify(result);
  })()`;
  const { result, fake } = await runPhone(t, script, {
    scan: true,
    prepare: ({ sessions }) => { sessions.find(({ id }) => id === "s-a1").mode = "ptc"; },
  });
  assert.match(result.bar, /PTC/);
  assert.equal(result.model, false);
  assert.deepEqual(fake.turns.map(({ params }) => params.input.text), ["Go on"]);
});

const archivedProjectJourney = String.raw`(async () => {
  const wait = async (check, label) => {
    const deadline = performance.now() + 5000;
    while (!check()) {
      if (performance.now() > deadline) throw new Error("Timed out waiting for " + label);
      await new Promise(requestAnimationFrame);
    }
  };
  const view = () => document.getElementById("app").dataset.view;
  const tap = (control) => {
    control.scrollIntoView({ block: "center" });
    const bounds = control.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    if (!hit || !control.contains(hit)) throw new Error("Pointer blocked by " + (hit?.id || hit?.className || "no target"));
    hit.click();
  };
  await wait(() => document.getElementById("pair-code")?.value === window.__code, "scanned code");
  document.querySelector('.pair button[type="submit"]').click();
  await wait(() => view() === "compose", "new conversation page");
  location.hash = "#/s/s-a1";
  await wait(() => view() === "chat:s-a1" && document.querySelector(".msg.user"), "archived conversation");
  const notice = [...document.querySelectorAll(".notice")].find((node) => node.querySelector("button"));
  const result = {
    composer: Boolean(document.getElementById("composer-input")),
    history: document.querySelector(".msg.user").textContent.includes("hello"),
    notice: notice?.querySelector(".notice-text")?.textContent ?? null,
  };
  tap(notice.querySelector("button"));
  await wait(() => document.getElementById("composer-input"), "composer after restoring the project");
  result.noticesAfterRestore = document.querySelectorAll(".notice").length;
  return JSON.stringify(result);
})()`;

test("a conversation in an archived project stays readable and continues after restoring the project", { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, archivedProjectJourney, {
    scan: true,
    prepare: (fake) => { fake.meta.projectMeta["/work/a"] = { archived: true }; },
  });
  assert.equal(result.composer, false, "no Send or Queue while the project is archived");
  assert.equal(result.history, true);
  assert.match(result.notice, /project is archived|项目已归档/);
  assert.equal(result.noticesAfterRestore, 0);
  assert.equal(fake.meta.projectMeta["/work/a"].archived, false);
  assert.equal(fake.meta.sessionMeta["s-a1"], undefined, "restoring the project leaves the session's own state alone");
  assert.equal(fake.turns.length, 0);
});

test("a phone approves one tool and rejects the next without losing its draft", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const result = read();
        if (result) return result;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const tap = (control) => {
      control.scrollIntoView({ block: "nearest" });
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!control.contains(hit) || control.disabled) throw new Error("Unavailable control: " + control.textContent);
      hit.click();
    };
    const input = () => document.getElementById("composer-input");
    const card = () => document.querySelector(".decision");
    await wait(() => document.getElementById("pair-code")?.value === window.__code, "pairing code");
    tap(document.querySelector('.pair button[type="submit"]'));
    await wait(() => document.getElementById("app").dataset.view === "compose", "paired");
    location.hash = "#/s/s-a1";
    await wait(() => input(), "conversation");
    input().value = "Check my project files";
    input().dispatchEvent(new Event("input"));
    const picker = document.getElementById("composer-files");
    picker.click = () => {
      const data = new DataTransfer();
      data.items.add(new File(["approval fixture"], "notes.txt", { type: "text/plain" }));
      picker.files = data.files;
      picker.dispatchEvent(new Event("change"));
    };
    tap(document.getElementById("composer-attach"));
    tap(document.querySelector(".composer .send"));
    const first = await wait(() => card() && !card().querySelector(".primary").disabled && card(), "Bash approval");
    const targetsFit = [...first.querySelectorAll("button")].every((b) => b.offsetWidth >= 44 && b.offsetHeight >= 44);
    const noOverflow = document.documentElement.scrollWidth <= innerWidth;
    const firstText = first.textContent;
    input().value = "Unsent follow-up";
    input().dispatchEvent(new Event("input"));
    // Read at insertion, so a slow machine cannot arm the card before it is seen.
    let guarded = null;
    new MutationObserver(() => {
      if (guarded === null && card() && card() !== first) guarded = card().querySelector(".primary").disabled;
    }).observe(document.getElementById("app"), { childList: true, subtree: true });
    tap(first.querySelector(".primary"));
    const next = await wait(() => card() !== first && card(), "next approval");
    const nextText = next.textContent;
    await wait(() => !next.querySelector(".secondary").disabled, "next approval armed");
    tap(next.querySelector(".secondary"));
    await wait(() => !card() && document.querySelector(".working"), "conversation resumes");
    return JSON.stringify({ guarded, targetsFit, noOverflow, firstText, nextText, draft: input().value });
  })()`;
  const { result, fake } = await runPhone(t, script, {
    scan: true,
    prepare(fixture) {
      const { agentHost } = fixture.workspaceDeps.getBridge();
      const startTurn = agentHost.startTurn.bind(agentHost);
      t.mock.method(agentHost, "startTurn", async (principal, params) => {
        const result = await startTurn(principal, params);
        fixture.requestToolPermission(params.sessionId, "Bash");
        fixture.requestToolPermission(params.sessionId, "Write");
        return result;
      });
    },
  });
  assert.equal(result.guarded, true, "a second tap cannot settle the request that follows");
  assert.match(result.firstText, /Bash/);
  assert.match(result.firstText, /Allow once|仅本次允许/);
  assert.match(result.nextText, /Write/);
  assert.match(result.nextText, /Deny|拒绝/);
  assert.equal(result.targetsFit, true);
  assert.equal(result.noOverflow, true);
  assert.equal(result.draft, "Unsent follow-up");
  assert.deepEqual(fake.decisions, [
    { requestId: "permission-1", decision: "allow-once" },
    { requestId: "permission-2", decision: "deny" },
  ]);
  assert.deepEqual(fake.turns[0].params.input.attachments.map(({ name }) => name), ["notes.txt"]);
});

test("a phone attaches and removes draft files, then retries a failed send", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    ${trackLinks}
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const q = (selector) => document.querySelector(selector);
    const names = () => Array.from(document.querySelectorAll(".draft-attachments .attachment-name"), (item) => item.textContent);
    const view = () => q("#app").dataset.view;
    const tap = (control) => {
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!control.contains(hit) || control.disabled) throw new Error("Blocked control: " + control.id);
      hit.click();
    };
    await wait(() => q("#pair-code")?.value === window.__code, "paired code");
    tap(q('.pair button[type="submit"]'));
    await wait(() => view() === "compose", "new conversation page");
    location.hash = "#/s/s-a1";
    await wait(() => view() === "chat:s-a1" && q("#composer-attach") && !q("#composer-attach").disabled, "attachment button");
    const attempts = [];
    const link = links.at(-1);
    const { send } = link;
    link.send = (sessionId, input) => {
      attempts.push(input.key);
      return attempts.length === 1 ? Promise.reject(Object.assign(new Error("fixture network loss"), { code: "HOST_DISCONNECTED" })) : send(sessionId, input);
    };
    const picker = q("#composer-files");
    picker.click = () => {
      const data = new DataTransfer();
      data.items.add(new File(["keep these bytes"], "说明.txt", { type: "text/plain" }));
      data.items.add(new File(["local only"], "remove.txt", { type: "text/plain" }));
      picker.files = data.files;
      picker.dispatchEvent(new Event("change"));
    };
    tap(q("#composer-attach"));
    await wait(() => names().length === 2, "selected files");
    const fits = document.documentElement.scrollWidth <= innerWidth;
    const targetSizes = [q("#composer-attach"), ...document.querySelectorAll(".attachment-remove")].map((button) => [button.offsetWidth, button.offsetHeight]);
    tap(q("#remove-attachment-1"));
    const filesOnlyCanSend = !q(".composer .send").disabled;
    const selected = names();
    location.hash = "#/s/s-b1";
    await wait(() => view() === "chat:s-b1", "other session");
    const otherDraft = names();
    location.hash = "#/s/s-a1";
    await wait(() => view() === "chat:s-a1" && names().length === 1, "draft restored");
    const input = q("#composer-input");
    input.value = "Please inspect this";
    input.dispatchEvent(new Event("input"));
    tap(q(".composer .send"));
    await wait(() => q("#composer-input").value === "Please inspect this" && names().length === 1 && !q(".composer .send").disabled, "file and text recovered");
    tap(q(".composer .send"));
    await wait(() => q(".msg.user:not(.pending) .attachment-name")?.textContent === "说明.txt", "committed attachment");
    return JSON.stringify({ fits, targetSizes, filesOnlyCanSend, selected, otherDraft, attempts,
      remaining: names(), pending: Boolean(q(".msg.user.pending")), leaked: q(".messages").textContent.includes("keep these bytes") });
  })()`;
  const { result, fake } = await runPhone(t, script, {
    scan: true,
    prepare(fixture) {
      const { agentHost } = fixture.workspaceDeps.getBridge();
      const start = agentHost.startTurn.bind(agentHost);
      t.mock.method(agentHost, "startTurn", async (principal, params) => {
        const result = await start(principal, params);
        fixture.recorded.set(params.sessionId, [{ id: params.input.userMessageId, role: "user", content: params.input.text,
          attachments: params.input.attachments.map(({ path, ...file }) => ({ ...file, ref: path })) }]);
        return result;
      });
    },
  });
  assert.equal(result.fits, true);
  assert.ok(result.targetSizes.every(([w, h]) => w >= 44 && h >= 44));
  assert.equal(result.filesOnlyCanSend, true);
  assert.deepEqual(result.selected, ["说明.txt"]);
  assert.deepEqual(result.otherDraft, []);
  assert.deepEqual(result.remaining, []);
  assert.equal(result.pending, false);
  assert.equal(result.leaked, false);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0], result.attempts[1]);
  assert.equal(fake.turns.length, 1);
  assert.equal(fake.turns[0].params.sessionId, "s-a1");
  assert.deepEqual(fake.turns[0].params.input.attachments.map(({ name }) => name), ["说明.txt"]);
});

test("a desktop browser keeps projects and conversations in a rail beside the page", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    ${trackLinks}
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const tap = (control) => {
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!control.contains(hit)) throw new Error("Pointer blocked: " + control.textContent);
      hit.click();
    };
    const rail = document.getElementById("rail");
    const view = () => document.getElementById("app").dataset.view;
    const railItem = (title) => [...rail.querySelectorAll("a.rail-item")].find((item) => item.querySelector(".rail-title")?.textContent === title);
    const current = () => rail.querySelector('[aria-current="page"] .rail-title')?.textContent ?? null;
    const sections = () => [...rail.querySelectorAll(".rail-section")].map((section) => [...section.querySelectorAll(".rail-title")].map((n) => n.textContent));
    const result = {};

    await wait(() => document.getElementById("pair-code")?.value === window.__code, "pairing code");
    result.hiddenWhilePairing = rail.hidden;
    tap(document.querySelector('.pair button[type="submit"]'));
    await wait(() => view() === "compose" && railItem("Scratch"), "rail");
    result.shown = !rail.hidden && document.documentElement.classList.contains("has-rail") && !rail.inert;
    [result.recent, result.projects] = sections();
    result.paneClear = document.getElementById("app").getBoundingClientRect().left >= rail.getBoundingClientRect().right;
    result.menuHidden = !document.querySelector(".header .menu")?.offsetParent;

    // The rail opens a project and a conversation, and marks where the reader is.
    tap(railItem("Alpha"));
    await wait(() => view() === "sessions:g-a" && current() === "Alpha", "project from the rail");
    tap(railItem("Fix login"));
    await wait(() => view() === "chat:s-a1" && current() === "Fix login", "conversation from the rail");
    result.chatHash = location.hash;
    const head = document.querySelector(".header").getBoundingClientRect();
    const dock = document.querySelector(".chat-dock").getBoundingClientRect();
    result.barsBesideRail = head.left >= rail.getBoundingClientRect().right - 1 && dock.left >= rail.getBoundingClientRect().right - 1;
    result.backHidden = !document.querySelector(".header :is(.back, .menu)")?.offsetParent;
    result.horizontalScroll = document.documentElement.scrollWidth > innerWidth;

    // A secondary click on a rail row opens the same organize menu beside that row.
    const panel = document.querySelector(".sheet-panel");
    const near = async (getControl) => {
      await Promise.all(panel.getAnimations().map((animation) => animation.finished));
      const [box, from] = [panel.getBoundingClientRect(), getControl().getBoundingClientRect()];
      const gap = Math.max(box.top - from.bottom, from.top - box.bottom);
      return gap >= 0 && gap < 16 && box.left < from.right && box.right > from.left
        && box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    };
    const press = (key, extra) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
    railItem("Fix login").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await wait(() => !document.getElementById("sheet").hidden, "rail menu");
    result.menu = [...document.querySelectorAll("#sheet-actions button:not(.cancel)")].length;
    result.menuNear = await near(() => railItem("Fix login"));
    // The arrow keys and Tab stay among the menu's own choices.
    const choices = [...document.querySelectorAll("#sheet-actions button:not(.cancel)")];
    const at = () => choices.indexOf(document.activeElement);
    result.keys = [at()];
    press("ArrowDown"); result.keys.push(at());
    press("End"); result.keys.push(at());
    press("Tab"); result.keys.push(at());
    press("Tab", { shiftKey: true }); result.keys.push(at());
    tap(document.querySelectorAll("#sheet-actions button")[1]);
    await wait(() => document.getElementById("sheet").hidden, "menu closed");

    // The conversation's own menu hangs from its button; Escape returns there.
    const moreButton = () => [...document.querySelectorAll(".header button[aria-haspopup]")].at(-1);
    const more = await wait(moreButton, "conversation menu");
    tap(more);
    await wait(() => !document.getElementById("sheet").hidden, "conversation menu open");
    result.moreNear = await near(moreButton);
    result.archiveQuiet = !document.querySelector("#sheet-actions .danger");
    press("Escape");
    result.moreClosed = document.getElementById("sheet").hidden && document.activeElement === more;

    // New conversation from the rail opens the page; the first message creates,
    // sends, lists and marks the conversation.
    tap(rail.querySelector(".rail-new"));
    await wait(() => view() === "compose" && document.getElementById("compose-project"), "new conversation page");
    await wait(() => document.activeElement?.id === "compose-input", "a prompt ready to type in");
    const greeted = document.querySelector(".compose-hero").getBoundingClientRect();
    const prompt = document.querySelector(".compose-dock .composer").getBoundingClientRect();
    result.together = prompt.top - greeted.bottom < 80 && prompt.bottom < innerHeight * 0.8;
    tap(document.getElementById("compose-project"));
    await wait(() => !document.getElementById("sheet").hidden, "project picker");
    result.pickerNear = await near(() => document.getElementById("compose-project"));
    const search = document.querySelector('#sheet-actions input[type="search"]');
    result.searchFocused = document.activeElement === search;
    result.density = Object.fromEntries(Object.entries({
      option: panel.querySelector('[role="option"]'), search,
      send: document.getElementById("compose-send"), model: document.querySelector(".compose-dock .model-trigger"),
    }).map(([name, node]) => [name, node.offsetHeight]));
    search.value = "no such project";
    search.dispatchEvent(new Event("input"));
    result.noProjects = !panel.querySelector('[role="option"]') && Boolean(panel.querySelector('[role="status"]')?.textContent);
    const previousTrigger = document.getElementById("compose-project");
    links.at(-1).options.onChange({ topic: "project" });
    await wait(() => !previousTrigger.isConnected, "project refresh");
    result.refreshed = document.activeElement === search && document.getElementById("compose-project").getAttribute("aria-expanded") === "true";
    press("Escape");
    result.projectFocus = document.activeElement === document.getElementById("compose-project");
    tap(document.getElementById("compose-project"));
    const query = document.activeElement;
    result.freshSearch = query.value;
    query.value = " A ";
    query.dispatchEvent(new Event("input"));
    press("ArrowDown");
    result.highlight = document.getElementById(query.getAttribute("aria-activedescendant"))?.textContent;
    press("Enter", { isComposing: true });
    result.imeOpen = !document.getElementById("sheet").hidden;
    press("Enter");
    await wait(() => document.querySelector(".compose-scope")?.textContent === "Beta", "Beta chosen");
    const draft = document.getElementById("compose-input");
    draft.value = "from the desktop browser";
    draft.dispatchEvent(new Event("input"));
    draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait(() => view() === "chat:s-new-1", "new conversation");
    await wait(() => rail.querySelector('a[aria-current="page"]')?.getAttribute("href") === "#/s/s-new-1", "new conversation in the rail");

    // Search opens with its field ready, and says what it covers.
    tap([...rail.querySelectorAll(".rail-tools a")][0]);
    await wait(() => view() === "home" && document.activeElement?.id === "list-search", "a search ready to type in");
    result.searchHint = document.activeElement.placeholder;

    // Disconnecting from the rail returns to pairing without the rail.
    tap(rail.querySelector(".rail-signout"));
    await wait(() => !document.getElementById("sheet").hidden, "sign-out confirmation");
    tap(document.querySelector("#sheet-actions button.danger"));
    await wait(() => document.getElementById("pair-code"), "pairing after sign-out");
    result.hiddenAfterSignOut = rail.hidden && !document.documentElement.classList.contains("has-rail");
    return JSON.stringify(result);
  })()`;
  const { result, fake, server } = await runPhone(t, script, { scan: true, width: 1280, height: 800 });
  assert.equal(result.hiddenWhilePairing, true);
  assert.equal(result.shown, true);
  assert.deepEqual(result.recent, ["Scratch", "Second root chat", "Fix login", "A plan"]);
  assert.match(result.projects[0], /^(Temporary conversations|临时会话)$/);
  assert.deepEqual(result.projects.slice(1), ["Alpha", "Beta"]);
  assert.equal(result.paneClear, true, "the page sits beside the rail, not under it");
  assert.equal(result.menuHidden, true, "the docked rail replaces the menu button");
  assert.equal(result.chatHash, "#/s/s-a1");
  assert.equal(result.barsBesideRail, true);
  assert.equal(result.backHidden, true);
  assert.equal(result.horizontalScroll, false);
  assert.equal(result.menu, 3);
  assert.deepEqual([result.menuNear, result.moreNear, result.pickerNear], [true, true, true], "each menu opens beside its control, inside the window");
  assert.equal(result.searchFocused, true);
  assert.deepEqual(result.density, { option: 30, search: 30, send: 32, model: 28 }, "a mouse gets Desktop-sized controls");
  assert.equal(result.noProjects, true);
  assert.equal(result.refreshed, true, "refresh keeps the search open on the current greeting");
  assert.equal(result.projectFocus, true, "Escape returns to the refreshed trigger");
  assert.equal(result.imeOpen, true);
  assert.equal(result.freshSearch, "");
  assert.equal(result.highlight, "Beta");
  assert.deepEqual(result.keys, [0, 1, 2, 0, 2], "arrow keys and Tab stay inside the menu");
  assert.equal(result.archiveQuiet, true, "archiving can be undone, so it is not marked as dangerous");
  assert.equal(result.moreClosed, true);
  assert.match(result.searchHint, /projects and conversations|项目和会话/);
  assert.equal(result.together, true, "the greeting and the prompt are one block");
  assert.equal(fake.meta.sessionMeta["s-a1"].pinned, true);
  assert.deepEqual(fake.calls.filter(([channel]) => channel === "create").map(([, args]) => args[0]), [{ projectPath: "/work/b" }]);
  assert.deepEqual(fake.turns.map(({ params }) => [params.sessionId, params.input.text]), [["s-new-1", "from the desktop browser"]], "Enter sends with a mouse and keyboard");
  assert.equal(result.hiddenAfterSignOut, true);
  assert.equal(server.devices().length, 0);
});

test("a phone lists failed turns, opens one and marks the rest read", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const sheet = document.getElementById("sheet");
    const row = () => document.querySelector(".rail-notifications");
    const openList = async () => {
      if (!document.documentElement.classList.contains("rail-open")) (await wait(() => document.querySelector(".header .menu"), "menu")).click();
      row().click();
      await wait(() => !sheet.hidden, "the list");
      return [...document.querySelectorAll("#sheet-actions button")];
    };
    const result = {};
    await wait(() => document.getElementById("pair-code")?.value === window.__code, "pairing code");
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => row()?.querySelector(".rail-aside").textContent === "2", "the unread count");
    result.list = (await openList()).map((button) => button.textContent);
    document.querySelector("#sheet-actions button").click();
    await wait(() => location.hash === "#/s/s-a1", "the conversation");
    await wait(() => row().querySelector(".rail-aside").textContent === "1", "one left");
    result.drawerClosed = !document.documentElement.classList.contains("rail-open");
    await wait(() => document.querySelector(".header :is(.menu, .back)"), "the chat");
    history.back();
    const buttons = await openList();
    buttons.at(-3).click();
    await wait(() => row().querySelector(".rail-aside").textContent === "", "all read");
    result.last = (await openList()).map((button) => button.textContent);
    document.querySelector("#sheet-actions .cancel").click();
    result.rowFits = row().getBoundingClientRect().width === document.querySelector(".rail-settings").getBoundingClientRect().width;
    result.overflow = document.documentElement.scrollWidth - innerWidth;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return JSON.stringify(result);
  })()`;
  const items = [
    { id: "n1", kind: "task.failed", sessionId: "s-a1", sessionTitle: "Fix login" },
    { id: "n2", kind: "task.completed", sessionId: "s-b1", sessionTitle: "Second root chat" },
    { id: "n3", kind: "task.failed", sessionId: "s-b1", sessionTitle: "Second root chat" },
  ].map((item) => ({ ...item, turnId: item.id, createdAt: "2026-12-01T00:00:00Z", readAt: null }));
  const read = (keep) => { for (const item of items) if (keep(item)) item.readAt = "2026-12-02T00:00:00Z"; return { ok: true }; };
  const { result } = await runPhone(t, script, { scan: true, shot: "notifications", prepare: (fake) => fake.handlers.set({
    [IPC.invoke.notificationList]: () => ({ notifications: structuredClone(items), unreadCount: items.filter((item) => !item.readAt).length }),
    [IPC.invoke.notificationMarkRead]: ({ id }) => read((item) => item.id === id),
    [IPC.invoke.notificationMarkAllRead]: () => read(() => true),
  }, []) });
  assert.equal(result.list.length, 5, "two failures, mark read, clear and cancel");
  assert.match(result.list[0], /Fix login/);
  assert.equal(result.drawerClosed, true);
  assert.equal(result.last.length, 4, "nothing left to mark as read");
  assert.equal(result.rowFits, true, "the button lines up with the links around it");
  assert.ok(result.overflow <= 0);
});

test("a phone finds a message, moves its conversation, pauses the goal and merges the checkout", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label + " " + document.body.innerText.slice(0, 400));
        await new Promise(requestAnimationFrame);
      }
    };
    const sheet = document.getElementById("sheet");
    const title = () => document.getElementById("sheet-title").textContent;
    const pick = async (match, label) => (await wait(() => !sheet.hidden && [...document.querySelectorAll("#sheet-actions button")].find((button) => match.test(button.textContent)), label)).click();
    const menu = async () => { (await wait(() => sheet.hidden && [...document.querySelectorAll(".header button[aria-haspopup]")].at(-1), "the menu button")).click(); };
    const result = {};
    await wait(() => document.getElementById("pair-code")?.value === window.__code, "pairing code");
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => document.getElementById("app").dataset.view === "compose", "home");
    location.hash = "#/projects";
    const search = await wait(() => document.getElementById("list-search"), "search");
    search.value = "needle"; search.dispatchEvent(new Event("input"));
    const hits = await wait(() => document.getElementById("section-messages"), "the message hits");
    result.hits = [...hits.querySelectorAll(".row")].map((node) => node.querySelector(".row-title").textContent + "|" + node.querySelector(".row-meta").textContent);
    hits.querySelector(".row-main").click();
    await wait(() => location.hash === "#/s/s-a1", "the conversation");
    await menu(); await pick(/Move to project|移动到项目/, "Move"); await pick(/^Beta$/, "Beta");
    await wait(() => !document.getElementById("toast").hidden, "moved");
    await menu(); await pick(/^(Goal|目标)$/, "Goal"); await wait(() => /Ship it/.test(title()), "the goal"); result.goal = title();
    await pick(/^(Pause|暂停)$/, "Pause");
    await menu(); await pick(/Merge into project|合并到项目/, "Merge into"); await wait(() => /main/.test(title()), "the preview"); result.preview = title();
    await new Promise((resolve) => setTimeout(resolve, 300)); result.overflow = document.documentElement.scrollWidth - innerWidth;
    await pick(/^(Merge|合并)$/, "Merge");
    await wait(() => /2/.test(document.getElementById("toast").textContent), "merged");
    return JSON.stringify(result);
  })()`;
  const received = [];
  const goal = { sessionId: "s-a1", objective: "Ship it", status: "active", revision: 4 };
  const { result } = await runPhone(t, script, { scan: true, shot: "session", prepare: (fake) => {
    fake.sessions.find(({ id }) => id === "s-a1").worktree = { branch: "pi/fix" };
    const call = fake.host.call.bind(fake.host);
    fake.host.call = async (method, params) => (method === "search.sessions" ? { nextOffset: null, hits: ["s-a1", "s-ssh"].map((id) => ({
      session: { id }, metadataMatch: false, messageCount: 1, matches: [{ messageId: "m", role: "user", createdAt: "", snippet: "a needle in " + id }],
    })) } : call(method, params));
    fake.handlers.set({
      [IPC.invoke.sessionMoveProject]: () => ({ session: {} }),
      [IPC.invoke.goalsGet]: () => ({ goal: { ...goal } }),
      [IPC.invoke.goalsSetStatus]: ({ status }) => { goal.status = status; return { goal }; },
      [IPC.invoke.worktreePreview]: () => ({ branch: "pi/fix", ownerBranch: "main", commits: [], files: [{ status: "M", path: "a" }, { status: "A", path: "b" }], conflict: false, previewToken: "seen" }),
      [IPC.invoke.worktreeMerge]: () => ({ result: "merged", commits: 1, files: 2 }),
    }, received);
  } });
  assert.deepEqual(result.hits, ["Fix login|a needle in s-a1"], "an SSH session is not listed");
  assert.match(result.goal, /Ship it/);
  assert.match(result.preview, /2.*main/);
  assert.ok(result.overflow <= 0);
  const sent = (channel) => received.filter(([name]) => name === channel).map(([, args]) => args[0]);
  assert.deepEqual(sent(IPC.invoke.sessionMoveProject), [{ sessionId: "s-a1", projectPath: "/work/b" }]);
  assert.deepEqual(sent(IPC.invoke.goalsSetStatus), [{ sessionId: "s-a1", status: "paused", expectedRevision: 4 }]);
  assert.deepEqual(sent(IPC.invoke.worktreeMerge), [{ sessionId: "s-a1", previewToken: "seen" }], "exactly what was shown");
});

test("a phone uses the computer's browser: sees the page, taps, types and opens another tab", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label + " " + document.body.innerText.slice(0, 400));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const get = (id) => document.getElementById(id);
    const result = {};
    await wait(() => get("pair-code")?.value === window.__code, "pairing code");
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => get("app").dataset.view === "compose", "home");
    location.hash = "#/s/s-a1";
    const menu = await wait(() => get("app").dataset.view === "chat:s-a1" && [...document.querySelectorAll(".header button[aria-haspopup]")].at(-1), "the menu button");
    menu.click();
    (await wait(() => !get("sheet").hidden && [...document.querySelectorAll("#sheet-actions button")].find((button) => /^(Browser|浏览器)$/.test(button.textContent)), "Browser")).click();
    const picture = get("browser-picture");
    await wait(() => !picture.hidden && picture.naturalWidth, "the page");
    result.first = { address: get("browser-address").value, inert: get("app").inert, focus: get("browser").contains(document.activeElement) };
    // The fixture picture is one pixel and these events have no real finger behind them.
    picture.style.width = "300px"; picture.style.height = "400px"; picture.setPointerCapture = () => {};
    const box = picture.getBoundingClientRect();
    const pointer = (type, x, y) => picture.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX: box.left + box.width * x, clientY: box.top + box.height * y }));
    const seen = picture.src;
    pointer("pointerdown", 0.5, 0.25); pointer("pointerup", 0.5, 0.25);
    await wait(() => picture.src !== seen, "the tap in the next picture");
    pointer("pointerdown", 0.5, 0.75); pointer("pointerup", 0.5, 0.25);
    get("browser-text").value = "hello";
    document.querySelector("#browser button[type=submit]").click();
    [...document.querySelectorAll("#browser button")].at(-1).click();
    result.small = [...document.querySelectorAll("#browser button, #browser input, #browser select")].filter((node) => !node.hidden && node.getBoundingClientRect().height < 44).length;
    result.overflow = document.documentElement.scrollWidth - innerWidth;
    await new Promise((resolve) => setTimeout(resolve, 600));
    [...document.querySelectorAll("#browser button")].find((button) => /^(New tab|新标签页)$/.test(button.getAttribute("aria-label"))).click();
    result.empty = [picture.hidden, get("browser-note").textContent];
    get("browser-address").value = "https://example.com/";
    get("browser-address").form.requestSubmit();
    await wait(() => get("browser-tabs").value === "tab-2" && !picture.hidden, "the new tab");
    result.tabs = [...get("browser-tabs").options].map((option) => option.textContent);
    get("browser").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    result.closed = [get("browser").hidden, get("app").inert, document.activeElement === menu || menu.isConnected === false];
    [...document.querySelectorAll(".header button[aria-haspopup]")].at(-1).click();
    [...document.querySelectorAll("#sheet-actions button")].find((button) => /^(Browser|浏览器)$/.test(button.textContent)).click();
    await wait(() => !picture.hidden && picture.naturalWidth, "the page again");
    return JSON.stringify(result);
  })()`;
  const { result, fake } = await runPhone(t, script, { scan: true, shot: "browser", prepare: ({ browser }) => {
    const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==", "base64");
    // Bytes after the end marker change the picture's tag, not how it looks.
    browser.picture = () => Buffer.concat([jpeg, Buffer.from(String(browser.used.length))]);
  } });
  assert.deepEqual(result.first, { address: "http://localhost:3000/", inert: true, focus: true });
  assert.equal(result.empty[0], true, "a new tab does not show the old page");
  assert.match(result.empty[1], /Enter an address|输入网址/);
  assert.deepEqual(result.tabs, ["Local app", "Opened"]);
  assert.deepEqual([result.small, result.overflow > 0], [0, false]);
  assert.deepEqual(result.closed, [true, false, true]);
  const used = fake.browser.used.map(([method, params]) => [method, params?.type ?? params?.text]);
  assert.deepEqual(used, [
    ["Input.dispatchMouseEvent", "mouseMoved"], ["Input.dispatchMouseEvent", "mousePressed"], ["Input.dispatchMouseEvent", "mouseReleased"],
    ["Input.dispatchMouseEvent", "mouseWheel"], ["Input.insertText", "hello"], ["Input.dispatchKeyEvent", "keyDown"], ["Input.dispatchKeyEvent", "keyUp"],
  ], "in the order they were made");
  assert.ok(fake.browser.used[3][1].deltaY > 0, "swiping up scrolls down");
});

test("a phone opens a plugin's page, uses it, sees it closed and opens it again", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label + " " + document.body.innerText.slice(0, 400));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const get = (id) => document.getElementById(id);
    const pick = async (match, label) => (await wait(() => !get("sheet").hidden && [...document.querySelectorAll("#sheet-actions button")].find((button) => match.test(button.textContent)), label)).click();
    const result = {};
    await wait(() => get("pair-code")?.value === window.__code, "pairing code");
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => get("app").dataset.view === "compose", "home");
    location.hash = "#/s/s-a1";
    (await wait(() => get("app").dataset.view === "chat:s-a1" && [...document.querySelectorAll(".header button[aria-haspopup]")].at(-1), "the menu")).click();
    await pick(/^(Plugins|插件)$/, "Plugins");
    await pick(/^Board/, "the list");
    const picture = get("plugin-page-picture");
    await wait(() => !picture.hidden && picture.naturalWidth, "the plugin's page");
    result.title = get("plugin-page-title").textContent;
    result.small = [...document.querySelectorAll("#plugin-page button, #plugin-page input")].filter((node) => !node.hidden && node.getBoundingClientRect().height < 44).length;
    get("plugin-page-text").value = "hello"; document.querySelector("#plugin-page button[type=submit]").click();
    const again = await wait(() => [...document.querySelectorAll("#plugin-page > .secondary")].find((button) => !button.hidden), "that it was closed");
    result.closed = [picture.hidden, get("plugin-page-note").textContent];
    again.click();
    await wait(() => !picture.hidden && picture.naturalWidth && again.hidden, "the page again");
    get("plugin-page").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    result.left = [get("plugin-page").hidden, get("app").inert];
    await new Promise((resolve) => setTimeout(resolve, 200));
    return JSON.stringify(result);
  })()`;
  const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
  const opened = [];
  const closed = [];
  const typed = [];
  let live = null;
  const pluginUi = {
    list: async () => ({ views: [{ pluginId: "acme.board", viewId: "board", title: "Board", pluginName: "Acme" }], panels: [{ pluginId: "acme.timer", title: "Timer" }] }),
    openView: async (_device, input) => { opened.push(input); live = `page-${opened.length}`; return { pageId: live, title: "Board" }; },
    page: (_device, pageId) => {
      if (pageId !== live) throw Object.assign(new Error("closed"), { errorCode: "NOT_FOUND" });
      return { title: "Board", cdp: async (method, params) => { if (method === "Input.insertText") { typed.push(params.text); live = null; } return { data: jpeg }; } };
    },
    close: (_device, pageId) => { closed.push(pageId); }, drop() {},
  };
  const { result } = await runPhone(t, script, { scan: true, pluginUi });
  assert.equal(result.title, "Board · Acme");
  assert.equal(result.small, 0);
  assert.equal(result.closed[0], true, "a closed page leaves no picture");
  assert.match(result.closed[1], /closed on the computer|已在电脑上关闭/);
  assert.deepEqual(result.left, [true, false]);
  assert.deepEqual(typed, ["hello"]);
  assert.equal(opened.length, 2);
  const { width, height, ...target } = opened[0];
  assert.deepEqual(target, { sessionId: "s-a1", pluginId: "acme.board", viewId: "board" });
  assert.ok(width > 300 && width <= 390 && height > 400 && height < 844, `laid out for the phone: ${width}x${height}`);
  assert.ok(closed.includes("page-2"), "leaving closes the page on the computer");
});

test("a first message with a file survives a failed start and makes one conversation", { timeout: 60_000 }, async (t) => {
  const script = String.raw`(async () => {
    ${trackLinks}
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const q = (selector) => document.querySelector(selector);
    const view = () => q("#app").dataset.view;
    const names = () => Array.from(document.querySelectorAll(".draft-attachments .attachment-name"), (item) => item.textContent);
    const tap = (control) => {
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!control.contains(hit) || control.disabled) throw new Error("Blocked control: " + control.id);
      hit.click();
    };
    await wait(() => q("#pair-code")?.value === window.__code, "paired code");
    tap(q('.pair button[type="submit"]'));
    await wait(() => view() === "compose" && q("#composer-attach"), "new conversation page");
    const attempts = [];
    const link = links.at(-1);
    const start = Promise.withResolvers();
    const { call } = link;
    link.call = (operation, params, key) => {
      if (operation === "session/create") {
        attempts.push(key);
        if (attempts.length === 1) return Promise.reject(Object.assign(new Error("fixture network loss"), { code: "HOST_DISCONNECTED" }));
        return start.promise.then(() => call(operation, params, key));
      }
      return call(operation, params, key);
    };
    const picker = q("#composer-files");
    picker.click = () => {
      const data = new DataTransfer();
      data.items.add(new File(["first message bytes"], "notes.txt", { type: "text/plain" }));
      picker.files = data.files;
      picker.dispatchEvent(new Event("change"));
    };
    tap(q("#composer-attach"));
    await wait(() => names().length === 1, "selected file");
    const input = q("#compose-input");
    input.value = "Read this";
    input.dispatchEvent(new Event("input"));
    tap(q("#view-title #compose-project"));
    tap([...document.querySelectorAll('#sheet-actions [role="option"]')].find((option) => option.textContent === "Beta"));
    await wait(() => q("#compose-project")?.textContent === "Beta", "project changed with file attached");
    tap(q("#compose-send"));
    await wait(() => attempts.length === 1 && !q("#compose-send").disabled, "failed start");
    const kept = { view: view(), text: q("#compose-input").value, files: names() };
    tap(q("#compose-send"));
    await wait(() => attempts.length === 2, "pending first send");
    const field = q("#compose-input");
    if (!field.readOnly && !field.disabled) {
      field.value += " not submitted";
      field.dispatchEvent(new Event("input"));
    }
    start.resolve();
    await wait(() => q(".msg.user:not(.pending) .attachment-name")?.textContent === "notes.txt", "committed first message");
    return JSON.stringify({ kept, attempts, hash: location.hash, leftover: names() });
  })()`;
  const { result, fake } = await runPhone(t, script, {
    scan: true,
    prepare(fixture) {
      const { agentHost } = fixture.workspaceDeps.getBridge();
      const start = agentHost.startTurn.bind(agentHost);
      t.mock.method(agentHost, "startTurn", async (principal, params) => {
        const started = await start(principal, params);
        fixture.recorded.set(params.sessionId, [{ id: params.input.userMessageId, role: "user", content: params.input.text,
          attachments: params.input.attachments.map(({ path, ...file }) => ({ ...file, ref: path })) }]);
        return started;
      });
    },
  });
  assert.deepEqual(result.kept, { view: "compose", text: "Read this", files: ["notes.txt"] }, "a failed start keeps the draft and its file");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0], result.attempts[1], "a retried start reuses its key");
  assert.equal(result.hash, "#/s/s-new-1");
  assert.deepEqual(result.leftover, []);
  assert.deepEqual(fake.calls.filter(([channel]) => channel === "create").map(([, args]) => args[0]), [{ projectPath: "/work/b" }]);
  assert.deepEqual(fake.turns.map(({ params }) => [params.sessionId, params.input.text, params.input.attachments.map(({ name }) => name)]), [["s-new-1", "Read this", ["notes.txt"]]]);
});

test("the rail fills as soon as the page connects", { timeout: 60_000 }, async (t) => {
  const { result } = await runPhone(t, String.raw`(async () => {
    const wait = async (read, label) => {
      const deadline = performance.now() + 8000;
      while (true) {
        const value = read();
        if (value) return value;
        if (performance.now() > deadline) throw new Error("Timed out: " + label);
        await new Promise(requestAnimationFrame);
      }
    };
    const connected = {};
    const connect = LanRacp.connect;
    // The rail asks for its lists before the connection exists; note when that ends.
    LanRacp.connect = (options) => connect({ ...options, onState(state) { if (state === "connected") connected.at ??= performance.now(); options.onState(state); } });
    await wait(() => document.getElementById("pair-code")?.value === window.__code, "pairing code");
    // A local connection can be up within a frame, so record the loading rows as they appear.
    let announced = false;
    new MutationObserver(() => { announced ||= Boolean(document.querySelector(".rail-loading")?.getAttribute("aria-label")); })
      .observe(document.getElementById("rail"), { childList: true, subtree: true });
    document.querySelector('.pair button[type="submit"]').click();
    await wait(() => document.querySelectorAll("#rail .rail-list a").length > 3, "rail rows");
    return JSON.stringify({ announced, delay: performance.now() - connected.at, loading: Boolean(document.querySelector(".rail-loading")) });
  })()`, { scan: true, width: 1280, height: 800 });
  assert.equal(result.announced, true);
  assert.equal(result.loading, false);
  assert.ok(result.delay < 1200, `rows follow the connection, not the reload gap (${Math.round(result.delay)}ms)`);
});

/** As `inConversation`, with the page's connection in `links`. */
const onLink = (script) => inConversation(script).replace("(async () => {", () => `(async () => {\n${trackLinks}`);

test("phone Back dismisses the project chooser before leaving the draft", { timeout: 30_000 }, async (t) => {
  const { result } = await runPhone(t, inConversation(String.raw`
    location.hash = "#/new/g-a";
    const input = await wait(() => document.getElementById("compose-input"), "draft");
    input.value = "Keep this";
    input.dispatchEvent(new Event("input"));
    tap(document.getElementById("compose-project"));
    history.back();
    await wait(() => document.getElementById("sheet").hidden, "dismissed chooser");
    const current = { route: location.hash, draft: document.getElementById("compose-input")?.value };
    if (location.hash === "#/new/g-a") {
      history.back();
      await wait(() => document.getElementById("composer-input"), "ordinary Back still works");
    }
    return JSON.stringify({ ...current, previous: location.hash });
  `), { scan: true });
  assert.deepEqual(result, { route: "#/new/g-a", draft: "Keep this", previous: "#/s/s-a1" });
});

test("a phone previews a local image and returns from Settings with the same draft", { timeout: 30_000 }, async (t) => {
  const { result, fake } = await runPhone(t, inConversation(String.raw`
    const field = document.getElementById("composer-input");
    field.value = "Read this later";
    field.dispatchEvent(new Event("input"));
    const picker = document.getElementById("composer-files");
    const image = await (await fetch("/icon-192.png")).blob();
    picker.click = () => {
      const selected = new DataTransfer();
      selected.items.add(new File([image], "sample.png", { type: image.type }));
      selected.items.add(new File(["not an image"], "bad.png", { type: image.type }));
      picker.files = selected.files;
      picker.dispatchEvent(new Event("change"));
    };
    tap(document.getElementById("composer-attach"));
    tap(await wait(() => document.querySelector(".attachment-preview"), "thumbnail"));
    const preview = await wait(() => document.querySelector(".image-preview[open] img"), "full image");
    await preview.decode();
    const size = preview.naturalWidth;
    tap(document.querySelector(".image-preview button"));
    tap(document.querySelector(".header .menu"));
    const settings = await wait(() => document.querySelector(".rail-settings:not([hidden])"), "Settings");
    settings.click();
    await wait(() => window.settingsClosed, "Back from Settings");
    return JSON.stringify({ size, route: location.hash, draft: document.getElementById("composer-input").value,
      files: [...document.querySelectorAll(".draft-attachments .attachment-name")].map(node => node.textContent),
      previews: document.querySelectorAll(".attachment-preview").length, drawer: document.getElementById("app").inert });
  `), { scan: true, settingsTab: true });
  assert.deepEqual(result, { size: 192, route: "#/s/s-a1", draft: "Read this later", files: ["sample.png", "bad.png"], previews: 1, drawer: false });
  assert.equal(fake.turns.length, 0);
});

test("phone gestures expose conversation actions and stage messages without sending", { timeout: 30_000 }, async (t) => {
  const { result, fake } = await runPhone(t, inConversation(String.raw`
    const swipe = (target, from, to, down = 0) => {
      const finger = (clientX, clientY) => new Touch({ identifier: 1, target, clientX, clientY });
      const finish = finger(to, 150 + down);
      for (const [name, touches] of [["touchstart", [finger(from, 150)]], ["touchmove", [finish]], ["touchend", []]]) {
        target.dispatchEvent(new TouchEvent(name, { touches, changedTouches: [finish], bubbles: true, cancelable: true }));
      }
    };
    const app = document.getElementById("app");
    swipe(app, 18, 115, 180);
    const ignored = !app.inert;
    swipe(app, 18, 115);
    const opened = app.inert;
    swipe(document.getElementById("rail"), 200, 80);
    const closed = !app.inert;
    const message = document.querySelector(".msg.user");
    message.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: message })], bubbles: true }));
    await wait(() => !document.getElementById("sheet").hidden, "hold menu");
    const released = new TouchEvent("touchend", { bubbles: true, cancelable: true });
    message.dispatchEvent(released);
    if (!released.defaultPrevented) document.getElementById("sheet").click();
    await pick(/^Edit and resend text$/);
    const edited = document.getElementById("composer-input").value;
    const answer = document.querySelector(".msg.assistant");
    answer.dispatchEvent(new PointerEvent("contextmenu", { pointerType: "touch", bubbles: true, cancelable: true }));
    await pick(/^Quote in reply$/);
    const quoted = document.getElementById("composer-input").value;
    location.hash = "#/p/g-a";
    const login = () => [...document.querySelectorAll(".row")].find(row => row.querySelector(".row-title")?.textContent === "Fix login");
    swipe(await wait(login, "conversation list"), 260, 90);
    await pick(/^Pin$/);
    await wait(() => login()?.innerText.includes("Pinned"), "pinned");
    swipe(login(), 260, 90);
    await pick(/^Archive$/);
    await wait(() => !login(), "archived");
    return JSON.stringify({ ignored, opened, closed, edited, quoted });
  `), { scan: true, lang: "en-US" });
  assert.deepEqual(result, { ignored: true, opened: true, closed: true, edited: "hello", quoted: "hello\n\n> hi there\n\n" });
  assert.equal(fake.turns.length, 0);
});

test("the compact phone shows labeled tools, a reachable scope and a clean app launch URL", { timeout: 30_000 }, async (t) => {
  const { result } = await runPhone(t, inConversation(String.raw`
    location.hash = "#/new/g-a";
    const input = await wait(() => document.getElementById("compose-input"), "new draft");
    input.value = "one\ntwo\nthree\nfour\nfive\nsix";
    input.dispatchEvent(new Event("input"));
    const link = document.querySelector('link[rel="manifest"]');
    const response = await fetch(link.href);
    const manifest = await response.json();
    const sizes = await Promise.all(manifest.icons.map(async icon => {
      const image = new Image();
      image.src = icon.src;
      await image.decode();
      return [icon.sizes, image.naturalWidth, image.naturalHeight];
    }));
    await wait(() => !document.querySelector(".mascot").offsetHeight, "compact greeting");
    const buttons = document.querySelector(".composer-pickers");
    const project = document.getElementById("compose-project");
    const rect = project.getBoundingClientRect();
    const control = document.querySelector(".composer textarea");
    const hintMatches = control.enterKeyHint === (matchMedia("(pointer: fine)").matches ? "send" : "enter");
    return JSON.stringify({ hintMatches, display: manifest.display, start: manifest.start_url, sizes, mime: response.headers.get("Content-Type"),
      labels: [...buttons.querySelectorAll("button")].map(button => button.innerText.trim()),
      fits: buttons.scrollWidth <= buttons.clientWidth && document.documentElement.scrollWidth <= innerWidth,
      reachable: project.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) });
  `), { scan: true, width: 320, height: 370, lang: "zh-CN" });
  assert.deepEqual(result, { hintMatches: true, display: "standalone", start: "/", sizes: [["192x192", 192, 192], ["512x512", 512, 512]],
    mime: "application/manifest+json", labels: ["选择模型", "推理", "任务"], fits: true, reachable: true });
});

test("an empty conversation ignores a cancelled project lookup and can retry a failed one", { timeout: 30_000 }, async (t) => {
  const { result, fake } = await runPhone(t, onLink(String.raw`
    location.hash = "#/s/s-new-empty";
    const trigger = () => document.querySelector(".chat-empty-title #compose-project");
    await wait(trigger, "temporary conversation");
    const link = links.at(-1);
    const { call } = link;
    const lookup = Promise.withResolvers();
    link.call = (operation, ...args) => operation === "project/catalog" ? lookup.promise : call(operation, ...args);
    tap(trigger());
    tap(document.querySelector("#sheet-actions .cancel"));
    link.call = call;
    tap(trigger());
    await wait(() => document.querySelector('#project-options [aria-selected="true"]'), "current scope");
    lookup.reject(new Error("cancelled lookup"));
    await new Promise(requestAnimationFrame);
    const sheet = document.getElementById("sheet");
    const toast = document.getElementById("toast");
    const kept = !sheet.hidden && toast.hidden;
    tap(document.querySelector('#project-options [aria-selected="true"]'));
    const unchanged = sheet.hidden && document.activeElement === trigger();
    link.call = (operation, ...args) => operation === "project/catalog" ? Promise.reject(new Error("offline")) : call(operation, ...args);
    tap(trigger());
    await wait(() => sheet.hidden && !toast.hidden, "catalog failure");
    link.call = call;
    tap(trigger());
    await pick(/^Beta$/);
    await wait(() => document.querySelector("#view-title #compose-project")?.textContent === "Beta", "retry");
    return JSON.stringify({ kept, unchanged });
  `), { scan: true, prepare: (fixture) => fixture.sessions.push({ id: "s-new-empty", title: "", projectPath: null, mode: "agent" }) });
  assert.deepEqual(result, { kept: true, unchanged: true });
  assert.equal(fake.calls.some(([channel]) => channel === "create"), false);
});

test("a slow link still shows a busy conversation, and quiet notices leave it alone", { timeout: 60_000 }, async (t) => {
  const { result } = await runPhone(t, onLink(String.raw`
    const link = links.at(-1);
    const call = link.call;
    let revision = 0;
    let reads = 0;
    link.call = async (operation, ...input) => {
      const answer = await call(operation, ...input);
      if (operation !== "session/conversation") return answer;
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { ...answer, liveText: "part " + revision };
    };
    // Notices arrive faster than one read completes, as while an answer streams.
    const notices = setInterval(() => { revision += 1; link.options.onChange({ sessionId: "s-a1" }); }, 100);
    await wait(() => /part \d/.test(document.querySelector(".messages").textContent), "streamed text");
    location.hash = "#/s/s-b1";
    await wait(() => document.getElementById("app").dataset.view === "chat:s-b1", "the other conversation");
    clearInterval(notices);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const settled = document.querySelector(".messages");
    const before = reads;
    link.options.onChange({ sessionId: "s-b1" });
    await wait(() => reads > before, "a quiet notice");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const quiet = document.querySelector(".messages") === settled;
    revision += 1;
    link.options.onChange({ sessionId: "s-b1" });
    await wait(() => document.querySelector(".messages") !== settled, "a real change");
    return JSON.stringify({ quiet });`), { scan: true });
  assert.deepEqual(result, { quiet: true });
});

test("the model chooser closes once the choice is saved, however slow the page is", { timeout: 60_000 }, async (t) => {
  const { result, fake } = await runPhone(t, onLink(String.raw`
    tap(await wait(() => document.getElementById("model-trigger"), "model control"));
    const option = await wait(() => [...document.querySelectorAll("dialog[open] .model-options button")].find((node) => /Swift/.test(node.textContent)), "models");
    const link = links.at(-1);
    const call = link.call;
    link.call = (operation, ...input) => operation === "session/conversation" ? new Promise(() => {}) : call(operation, ...input);
    tap(option);
    await wait(() => !document.querySelector("dialog[open]"), "chooser closed");
    return JSON.stringify({ usable: !document.getElementById("model-trigger").disabled });`), { scan: true });
  assert.deepEqual(result, { usable: true });
  assert.equal(fake.sessions.find(({ id }) => id === "s-a1").modelId, "swift-chat");
});
