// Real Composer -> Main -> Rust -> sidecar, with a running Bash tool barrier.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryRoot, resolveElectronBinary, assertDesktopBuild } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
assertDesktopBuild(root);
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-model-hot-switch-"));
const workspace = join(scratch, "workspace"), home = join(scratch, "home");
await mkdir(workspace); await mkdir(home);
const requests = [];
const inheritedTimeline = [];
let toolStarts = 0, toolResponse, sequence = 0, output = "", providerFailure;
const run = promisify(execFile);
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: ["model-a", "model-b"].map(id => ({ id, object: "model" })) })); return;
    }
    if (req.url === "/tool-barrier") { toolStarts++; toolResponse = res; return; }
    assert.equal(req.url, "/v1/chat/completions");
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, authorization: req.headers.authorization });
    assert.equal(req.headers.authorization, "Bearer local-fixture");
    assert.ok(["model-a", "model-b"].includes(body.model));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = (value, finish = null, usage) => res.write(`data: ${JSON.stringify({
      id: `fixture-${++sequence}`, object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta: value, finish_reason: finish }], ...(usage ? { usage } : {}),
    })}\n\n`);
    if (requests.length > 2 && body.model === "model-a") {
      const summary = JSON.stringify(body.messages).includes("context summarization assistant");
      const text = summary ? ["## Goal\nContinue the inherited conversation.", "## Constraints & Preferences\n- Use the original model.",
        "## Progress\n### Done\n- [x] First step done.\n### In Progress\n- [ ] Final step.\n### Blocked\n(none)",
        "## Key Decisions\n- Keep the configured cap.", "## Next Steps\n1. Finish.", "## Critical Context\n- Ready."].join("\n\n") : "Fixture completed.";
      const promptTokens = inheritedTimeline.length === 0 ? 118_000 : 200;
      inheritedTimeline.push(summary ? "summary" : "turn");
      delta({ role: "assistant", content: text });
      delta({}, "stop", { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 });
    } else if (body.model === "model-a") {
      assert.equal(requests.length, 1, "A must never be replayed");
      assert.ok(body.tools.some(tool => tool.function?.name === "Bash"));
      const command = process.platform === "win32"
        ? `Invoke-RestMethod -Uri 'http://127.0.0.1:${server.address().port}/tool-barrier'`
        : `curl --fail --silent http://127.0.0.1:${server.address().port}/tool-barrier`;
      delta({ role: "assistant", content: "A starts the tool.", tool_calls: [{ index: 0, id: "barrier-once", type: "function",
        function: { name: "Bash", arguments: JSON.stringify({ command, timeout: 45 }) } }] });
      delta({}, "tool_calls", { prompt_tokens: 101, completion_tokens: 11, total_tokens: 112 });
    } else {
      assert.equal(toolStarts, 1);
      assert.ok(JSON.stringify(body.messages).includes("hot-switch-original-prompt"));
      assert.ok(body.messages.some(message => message.role === "tool" && message.tool_call_id === "barrier-once" &&
        JSON.stringify(message.content).includes("hot-switch-tool-result-42")));
      delta({ role: "assistant", content: "B completed the same task." });
      delta({}, "stop", { prompt_tokens: 202, completion_tokens: 22, total_tokens: 224 });
    }
    res.end("data: [DONE]\n\n");
  } catch (error) { providerFailure = error; if (!res.headersSent) res.writeHead(500); res.end("fixture assertion failed"); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
async function freePort() {
  const socket = createNetServer(); await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
async function until(check, label, ignoreProviderFailure = false) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (providerFailure && !ignoreProviderFailure) throw providerFailure;
    const value = await check(); if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}\n${output.slice(-4000)}`);
}
async function connect(port, type) {
  const target = await until(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(target => target.type === type &&
      (type !== "page" || target.url.includes("/out/renderer/index.html") && !target.url.includes("surface="))); }
    catch { return null; }
  }, `CDP ${type}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", reject, { once: true }); });
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(String(data));
    if (packet.id && pending.has(packet.id)) {
      const { resolve, reject, timer } = pending.get(packet.id); clearTimeout(timer); pending.delete(packet.id);
      packet.error ? reject(new Error(JSON.stringify(packet.error))) : resolve(packet.result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30_000);
    pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, call, evaluate: async expression => {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails)); return result.result.value;
  } };
}
const ports = [await freePort(), await freePort()];
const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));
const env = { ...systemEnv, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"),
  TEMP: scratch, TMP: scratch, TMPDIR: scratch, NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1",
  PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PI_DESKTOP_AGENTS_DIR: join(home, ".agents"),
  PI_DESKTOP_DATA_DIR: join(scratch, "data"), PI_DESKTOP_HOST_BIN: resolveHostBinary(),
  // A missing local catalog selects the Host's bundled fallback without a network request.
  PI_DESKTOP_PLUGIN_MARKET_URL: pathToFileURL(join(scratch, "missing-marketplace-catalog.json")).href,
  PI_DESKTOP_START_MAXIMIZED: "0", ELECTRON_RENDERER_URL: "" };
if (process.platform === "win32") { env.APPDATA = join(scratch, "roaming"); env.LOCALAPPDATA = join(scratch, "local"); }
const child = spawn(resolveElectronBinary(root).electronBinary, [
  `--remote-debugging-port=${ports[0]}`, `--inspect=${ports[1]}`, `--user-data-dir=${join(scratch, "profile")}`, ".",
], { cwd: join(root, "apps/desktop"), env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
let main, page, passed = false, ownedPids = [], cleaned = false;
const receipt = { scratch, started: new Date().toISOString(), electronPid: child.pid };
try {
  main = await connect(ports[1], "node"); page = await connect(ports[0], "page");
  await until(() => page.evaluate("!!window.piDesktop && !!window.__PI_DESKTOP__"), "renderer startup");
  const invoke = async (key, ...input) => {
    const result = await page.evaluate(`piDesktop.invoke(piDesktop.channels.invoke[${JSON.stringify(key)}],...${JSON.stringify(input)})`);
    assert.equal(result.ok, true, `${key}: ${JSON.stringify(result)}`); return result.data;
  };
  await page.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  assert.equal((await invoke("mcpList", { projectPath: workspace })).servers.length, 0);
  assert.equal((await invoke("subagentList")).subagents.length, 0);
  const { provider } = await invoke("providersCreate", { name: "Hot switch local fixture", vendorKey: "custom",
    type: "openai_compatible", protocol: "openai_compatible", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    authKind: "api_key_and_base_url", defaultModelId: "model-a", secretValue: "local-fixture", apiStyle: "chat_completions" });
  await invoke("providersUpdate", { id: provider.id, models: ["model-a", "model-b", "small"].map((id, index) => ({ id,
    contextWindow: [1_000_000, 400_000, 128_000][index], contextWindowSource: "user",
    maxTokens: 8192, thinkingLevels: ["off"], defaultThinkingLevel: "off" })) });
  await invoke("settingsSet", { language: "en", defaultPermissionMode: "auto",
    ...(process.platform === "win32" ? { defaultCommandShell: "windows-powershell" } : {}) });
  const { session } = await invoke("sessionCreate", { title: "Model hot switch local fixture", mode: "agent",
    providerId: provider.id, modelId: "model-a", projectPath: workspace, permissionMode: "auto" });
  receipt.sessionId = session.id;
  await page.evaluate(`window.__PI_DESKTOP__.refreshProviders().then(() => window.__PI_DESKTOP__.selectSession(${JSON.stringify(session.id)}))`);
  await page.evaluate("window.__hotSwitchEvents = []; window.__hotSwitchUnsubscribe = piDesktop.on(piDesktop.channels.event.agentMessage, e => window.__hotSwitchEvents.push(e));");
  await until(() => page.evaluate(`document.querySelector('.composer-model-thinking-model')?.textContent === 'model-a' &&
    !!document.querySelector('.composer-input[contenteditable=true]')`), "Composer bound to model A");
  const openModels = async () => {
    await page.evaluate("document.querySelector('.composer-model-thinking-chip').click()");
    await until(() => page.evaluate("document.activeElement.matches('.composer-model-menu input')"), "model search initial focus");
    await page.evaluate(`document.querySelector('.composer-model-rail-item[title="Hot switch local fixture"]')?.click()`);
    await until(() => page.evaluate(`!!document.querySelector('.composer-model-list [role=menuitemradio][title="model-b"]')`), "model B menu item");
    await page.evaluate(`Promise.all(document.getAnimations().filter(animation => animation.effect?.target?.closest('.composer-model-menu')).map(animation => animation.finished))`);
  };
  await openModels();
  const slider = id => `document.querySelector('.composer-model-row:has([title="${id}"]) [role=slider]')`;
  const value = id => page.evaluate(`${slider(id)}?.getAttribute('aria-valuenow')`);
  const stored = async id => (await invoke("providersList")).providers.find(row => row.id === provider.id).models.find(model => model.id === id);
  assert.equal(await value("model-b"), "100");
  assert.equal(await page.evaluate(`document.querySelector('.composer-model-row:has([title="small"]) .composer-model-option-ctx')?.textContent`), "128K");
  assert.equal(await value("small"), undefined);
  const point = await page.evaluate(`(() => { const rect = ${slider("model-b")}.getBoundingClientRect(); return { x: rect.left + rect.width/2, y: rect.top + rect.height/2 }; })()`);
  const mouse = (type, extra) => page.call("Input.dispatchMouseEvent", { type, ...point, ...extra });
  await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
  await mouse("mouseMoved", { x: point.x - 110, button: "left", buttons: 1 });
  await until(async () => await value("model-b") === "50", "drag B to 50%");
  assert.match(await page.evaluate("document.querySelector('.model-context-hud').textContent"), /50% · 200K \/ 400K/);
  await mouse("mouseReleased", { x: point.x - 110, button: "left", clickCount: 1 });
  await until(() => page.evaluate("!document.querySelector('.model-context-hud')"), "drag HUD dismissed");
  await mouse("mouseWheel", { deltaY: 20, deltaX: 0 });
  await until(async () => await value("model-b") === "49", "wheel step");
  await page.evaluate(`${slider("model-b")}.focus()`);
  for (const [key, modifiers, expected] of [["Home", 0, 32], ["ArrowRight", 8, 37], ["ArrowLeft", 0, 36], ["End", 0, 100]]) {
    await page.call("Input.dispatchKeyEvent", { type: "keyDown", key, modifiers });
    await until(async () => await value("model-b") === String(expected), `keyboard ${key}`);
  }
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Home" });
  await until(async () => (await stored("model-b")).contextWindowPercent === 32, "B preference persisted");
  await mouse("mousePressed", { button: "left", buttons: 1, clickCount: 2 });
  await mouse("mouseReleased", { button: "left", clickCount: 2 });
  await until(async () => !("contextWindowPercent" in await stored("model-b")), "B double-click reset");
  assert.equal((await invoke("sessionGet", session.id)).session.modelId, "model-a");
  await page.evaluate("document.querySelector('.composer-model-thinking-chip').click()");
  const send = async text => {
    await until(() => page.evaluate(`(() => {
        const editor = document.querySelector('.composer-input[contenteditable=true]');
        if (!editor) return false;
        if (!editor.textContent.includes(${JSON.stringify(text)})) {
          editor.focus();
          editor.textContent = ${JSON.stringify(text)};
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: editor.textContent }));
          return false;
        }
        return !!document.querySelector('.send-btn:not(:disabled)');
      })()`), "send enabled");
    await page.evaluate("document.querySelector('.send-btn').click()");
  };
  await send("hot-switch-original-prompt: run the fixture tool once, then finish.");
  await until(() => toolStarts === 1, "actual Bash tool reached barrier");
  assert.equal(requests.length, 1, "switch barrier precedes the second model request");
  await openModels();
  await page.evaluate(`${slider("model-a")}.focus()`);
  await page.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Home" });
  await until(() => page.evaluate("!!document.querySelector('.model-context-dot')"), "capped chip");
  await until(async () => (await invoke("agentGetStatus", session.id)).status.modelSwitch?.modelId === "model-a", "same-model cap queued");
  const capped = await stored("model-a");
  assert.deepEqual([capped.contextWindow, capped.contextWindowSource, capped.contextWindowPercent, capped.maxTokens], [1_000_000, "user", 13, 8192]);
  await page.evaluate("document.querySelector('.composer-model-list [role=menuitemradio][title=\"model-b\"]').click()");
  await until(async () => (await invoke("agentGetStatus", session.id)).status.modelSwitch?.modelId === "model-b", "B supersedes cap");
  await until(() => page.evaluate("Array.from(document.querySelectorAll('[role=status]')).some(e => e.textContent === 'Queued')"), "queued model indicator");
  const pending = await invoke("agentGetStatus", session.id);
  assert.equal(pending.status.modelSwitch.state, "queued");
  receipt.turnId = pending.status.currentTurnId;
  assert.equal(requests.length, 1);
  toolResponse.end("hot-switch-tool-result-42");
  await until(() => page.evaluate("window.__hotSwitchEvents.some(({event}) => event.type === 'turn_end')"), "durable turn completed");
  const events = await page.evaluate("window.__hotSwitchEvents");
  assert.ok(events.some(({ event }) => event.type === "status" && event.status.modelSwitch?.state === "applied"));
  const usage = events.flatMap(({ event }) => event.type === "usage" ? [event.usage] : []);
  assert.deepEqual(usage.map(value => value.modelId), ["model-a", "model-b"]);
  assert.deepEqual(usage.map(value => value.inputTokens), [101, 202]);
  assert.deepEqual(usage.map(value => value.outputTokens), [11, 22]);
  const durable = await invoke("sessionGet", session.id);
  assert.equal(durable.session.modelId, "model-b");
  const messages = durable.session.messages;
  assert.ok(messages.length > 0);
  assert.ok(messages.every(message => message.turnId === receipt.turnId), "same durable turn");
  const replies = messages.filter(message => message.role === "assistant");
  assert.ok(replies.some(message => message.modelId === "model-a"));
  assert.ok(replies.some(message => message.modelId === "model-b"));
  assert.equal(messages.filter(message => message.role === "tool" && message.toolCallId === "barrier-once").length, 1);
  assert.deepEqual([...new Set(events.filter(({ event }) => event.type === "turn_end").map(envelope => envelope.turnId))], [receipt.turnId]);
  assert.equal(events.filter(({ event }) => event.type === "agent_end").length, 1);
  assert.equal((await invoke("agentGetStatus", session.id)).status.isRunning, false);
  assert.deepEqual(requests.map(({ body }) => body.model), ["model-a", "model-b"]);
  assert.equal(toolStarts, 1);
  receipt.usage = usage; receipt.requestModels = requests.map(({ body }) => body.model); receipt.toolStarts = toolStarts;
  const { session: next } = await invoke("sessionCreate", { title: "Inherited model cap", mode: "agent",
    providerId: provider.id, modelId: "model-a", projectPath: workspace, permissionMode: "auto" });
  await page.evaluate(`window.__PI_DESKTOP__.refreshProviders().then(() => window.__PI_DESKTOP__.selectSession(${JSON.stringify(next.id)}))`);
  await until(() => page.evaluate("!!document.querySelector('.model-context-dot')"), "new session inherited the cap");
  const completed = count => page.evaluate(`window.__hotSwitchEvents.filter(e => e.sessionId === ${JSON.stringify(next.id)} && e.event.type === 'agent_end').length >= ${count}`);
  await send("First step of inherited context fixture.");
  await until(() => completed(1), "first inherited turn");
  await until(() => page.evaluate(`document.querySelector('.context-inspector-ring-value')?.textContent === '9%'`), "118K of 130K used");
  assert.deepEqual(inheritedTimeline, ["turn"]);
  await send("Finish the inherited context fixture.");
  await until(() => completed(2), "compacted inherited turn");
  assert.deepEqual(inheritedTimeline, ["turn", "summary", "turn"]);
  assert.equal(requests.at(-1).body.model, "model-a");
  receipt.inheritedTimeline = inheritedTimeline;
  passed = true;
} catch (error) {
  receipt.error = String(error);
  if (page) receipt.visible = await page.evaluate("document.body.innerText.slice(-4000)").catch(() => "unavailable");
  throw error;
} finally {
  page?.ws.close(); main?.ws.close(); toolResponse?.end("fixture cleanup");
  if (process.platform === "win32" && child.exitCode === null) {
    const snapshot = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$all = @(Get-CimInstance Win32_Process); $ids = @(${child.pid}); do { $next = @($all | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids } | ForEach-Object ProcessId); $ids += $next } while ($next.Count); $ids | ConvertTo-Json -Compress`], { timeout: 10000 });
    ownedPids = JSON.parse(snapshot.stdout); if (!Array.isArray(ownedPids)) ownedPids = [ownedPids];
    await run("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 10000 });
    await until(() => child.exitCode !== null || child.signalCode !== null, "Electron process exit", true);
    const alive = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `@(Get-Process -Id ${ownedPids.join(",")} -ErrorAction SilentlyContinue).Count`], { timeout: 10000 });
    assert.equal(Number(alive.stdout.trim()), 0, "all owned descendants must exit before profile cleanup");
  } else if (child.exitCode === null && child.signalCode === null) {
    process.kill(-child.pid, "SIGKILL");
    await until(() => child.exitCode !== null || child.signalCode !== null, "Electron process exit", true);
  }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  receipt.ownedPids = ownedPids; receipt.passed = passed; receipt.finished = new Date().toISOString();
  const evidenceDir = process.env.PI_MODEL_SWITCH_EVIDENCE_DIR;
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(join(evidenceDir, "desktop.log"), output);
    await writeFile(join(evidenceDir, "receipt.json"), JSON.stringify(receipt, null, 2));
  }
  if (passed) { await rm(scratch, { recursive: true, force: true }); cleaned = true; }
  console.log(JSON.stringify({ ...receipt, cleaned }));
}
