#!/usr/bin/env node
/**
 * US-UI-11 Electron user path (#2405 / #2537): select A, start a turn, create
 * the empty composing B via New Task while A is still streaming, let A's
 * background output bump its updatedAt, then verify:
 *   1) the selected empty B still leads Recent above the now-newer A,
 *   2) New Task reuses B instead of creating a duplicate,
 *   3) after B's first message lands, New Task creates a fresh session.
 *
 * Real app, real host-core, real sidecar, local deterministic provider, driven
 * over CDP exactly like scripts/e2e-background-continuation-ui.mjs. The A/B
 * turns are identified by their prompt text in the provider request, so the
 * assertions run only after A's background append has actually landed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveElectronBinary, desktopPaths } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";

const PROMPT_A = "Question for A while it streams.";
const PROMPT_B = "First message in B.";
const root = mkdtempSync(join(tmpdir(), "pi-us-ui-11-"));
const dataDir = join(root, "data");
const profile = join(root, "profile");
mkdirSync(dataDir);

const acks = { aSeen: false, aDone: false, bSeen: false, bDone: false };
const requests = [];
const provider = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  try {
    body = JSON.parse(raw);
  } catch {}
  const wire = JSON.stringify(body);
  const isA = wire.includes(PROMPT_A);
  const isB = wire.includes(PROMPT_B);
  const index = requests.length;
  requests.push({ index, isA, isB, messages: Array.isArray(body.messages) ? body.messages.length : null });
  if (isB) acks.bSeen = true;
  if (isA) {
    acks.aSeen = true;
    // Keep A streaming while the user creates the composing empty B.
    await delay(7000);
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const text = isA ? "Background answer for A." : `Answer ${index}.`;
  res.write(
    `data: ${JSON.stringify({
      id: `fixture-${index}`,
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: `fixture-${index}`,
      object: "chat.completion.chunk",
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
  if (isA) acks.aDone = true;
  if (isB) acks.bDone = true;
  console.log(`provider served request ${index} (A=${isA} B=${isB})`);
});

const evidence = { steps: [] };
const record = (name, value) => {
  evidence.steps.push({ name, ...value });
  console.log(`EVIDENCE ${name} ${JSON.stringify(value)}`);
};

// ---- seed the host before the app starts (its own host process takes over) ----
const host = new Host(resolveHostBinary(), dataDir);
let sessionA;
try {
  await host.start();
  await host.call("settings.set", { language: "en" });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const { provider: seeded } = await host.call("providers.create", {
    name: "US-UI-11 local acceptance",
    vendorKey: "custom",
    type: "openai_compatible",
    protocol: "openai_compatible",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    authKind: "api_key_and_base_url",
    defaultModelId: "fixture",
    secretValue: "local-fixture",
    apiStyle: "chat_completions",
  });
  const { session } = await host.call("session.create", {
    title: "Session A",
    mode: "agent",
    providerId: seeded.id,
    modelId: "fixture",
  });
  sessionA = session;
  await host.call("session.configure", {
    id: sessionA.id,
    mode: "agent",
    permissionMode: "auto",
    thinkingLevel: "off",
  });
  const stamp = new Date().toISOString();
  await host.call("session.appendMessage", {
    sessionId: sessionA.id,
    message: { id: "seed-user-1", role: "user", content: "Earlier question in A.", createdAt: stamp },
  });
  await host.call("session.appendMessage", {
    sessionId: sessionA.id,
    message: { id: "seed-assistant-1", role: "assistant", content: "Earlier answer in A.", createdAt: stamp },
  });
  record("seeded", { sessionA: sessionA.id, providerId: seeded.id });
} catch (error) {
  await new Promise((resolve) => provider.close(resolve));
  await host.stop();
  throw error;
} finally {
  await host.stop();
}

// ---- launch the real app ----
const { appDir } = desktopPaths();
const { electronBinary } = resolveElectronBinary();
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
const port = await freePort();
const userDataDir = `${profile}-1`;
mkdirSync(userDataDir);
const env = {
  ...process.env,
  PI_DESKTOP_DATA_DIR: dataDir,
  PI_DESKTOP_START_MAXIMIZED: "0",
  ELECTRON_RENDERER_URL: "",
};
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(
  electronBinary,
  [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, "."],
  { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
child.stdout.on("data", (chunk) => {
  output = (output + chunk).slice(-4000);
});
child.stderr.on("data", (chunk) => {
  output = (output + chunk).slice(-4000);
});

let ws;
try {
  let target;
  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(output);
      try {
        target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
          (entry) =>
            entry.type === "page" &&
            entry.url.includes("index.html") &&
            !entry.url.includes("plugin-launcher"),
        );
        return !!target;
      } catch {
        return false;
      }
    },
    45_000,
    "desktop CDP target",
  );
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 20_000);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? "evaluate failed");
    }
    return result.result.value;
  };
  await send("Page.enable");
  await waitFor(
    () =>
      evaluate(`!!document.querySelector('[data-composer-dock]') && !document.querySelector('.startup-splash')`),
    45_000,
    "app shell",
  );

  const rows = () =>
    evaluate(`Array.from(document.querySelectorAll('[data-sidebar-session-row]')).map((el) => ({
      id: el.getAttribute('data-sidebar-session-row'),
      active: el.classList.contains('active'),
      title: (el.querySelector('.thread-item-title') || {}).textContent || '',
    }))`);
  const clickNewTask = () =>
    evaluate(`(() => {
      const button = document.querySelector('[data-action="new-standalone-session"]');
      if (!button) return false;
      button.click();
      return true;
    })()`);
  const clickRow = (id) =>
    evaluate(`(() => {
      const row = document.querySelector('[data-sidebar-session-row="${id}"]');
      if (!row) return false;
      (row.querySelector('.thread-item-main') || row).click();
      return true;
    })()`);
  const typePrompt = (text) =>
    evaluate(`(() => {
      const dock = document.querySelector('[data-composer-dock]');
      if (!dock) return 'no-dock';
      const input = dock.querySelector('.composer-input[role="textbox"]')
        || dock.querySelector('[contenteditable="true"]')
        || dock.querySelector('textarea');
      if (!input) return 'no-input';
      input.focus();
      if (input.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(text)});
      } else {
        input.textContent = ${JSON.stringify(text)};
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // The composer sends on Alt+Enter; plain Enter inserts a newline.
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
        altKey: true, bubbles: true, cancelable: true,
      }));
      return 'sent';
    })()`);

  // Ground truth from the app's own session-list IPC.
  const sessionList = () => evaluate(`window.piDesktop.invoke('pi-desktop/session/list')`);
  const listedSessions = async () => {
    const list = await sessionList();
    return list?.data?.sessions ?? list?.sessions ?? [];
  };
  // The row highlight leads the selection: `activeSessionId`, the id a send
  // targets, commits once the session's transcript is on screen. A prompt sent
  // before that leaves from the previous context (from the empty home it starts
  // a new session), so every send waits the cold switch out and is then
  // checked against the session list.
  const selectionSettled = () =>
    evaluate(`!document.querySelector('.chat-surface.session-switching')`);

  // 1) A is listed; select it.
  await waitFor(async () => (await rows()).some((row) => row.id === sessionA.id), 20_000, "session A listed");
  assert.equal(await clickRow(sessionA.id), true, "session A row must be clickable");
  await waitFor(async () => (await rows()).find((row) => row.id === sessionA.id)?.active, 15_000, "A selected");
  await waitFor(
    () => evaluate(`!document.querySelector('.chat-surface.session-switching') && document.body.innerText.includes('Earlier answer in A.')`),
    45_000,
    "A transcript on screen",
  );
  record("selected-a", { rows: await rows() });

  // 2) Start A's turn; the provider keeps this request streaming for 7s.
  assert.equal(await typePrompt(PROMPT_A), "sent", "composer must accept input");
  await waitFor(() => Promise.resolve(acks.aSeen), 25_000, "A turn request reached the provider");
  await waitFor(async () => {
    const a = (await listedSessions()).find((session) => session.id === sessionA.id);
    return (a?.messageCount ?? 0) > 2;
  }, 30_000, "A turn landed in A");
  record("a-turn-started", { requests: requests.length });

  // 3) Create the composing empty B while A is still streaming. The click can
  // race a streaming render, so retry a bounded number of times.
  let created = false;
  for (let attempt = 0; attempt < 4 && !created; attempt += 1) {
    assert.equal(await clickNewTask(), true, "New Task must be clickable");
    for (let wait = 0; wait < 20 && !created; wait += 1) {
      await delay(500);
      created = (await rows()).length === 2;
    }
  }
  assert.ok(created, `empty B must be created by New Task: ${JSON.stringify(await rows())}`);
  const afterCreate = await rows();
  const sessionB = afterCreate.find((row) => row.id !== sessionA.id);
  assert.ok(sessionB, "B must exist");
  await waitFor(async () => (await rows()).find((row) => row.id === sessionB.id)?.active, 15_000, "B selected");
  record("created-b-while-a-streams", { sessionB: sessionB.id, rows: await rows() });

  // 4) A's background turn lands; only now is A newer than B.
  await waitFor(() => Promise.resolve(acks.aDone), 45_000, "A background turn served");
  // Session-list ground truth: A must actually be newer than B before the
  // ordering assertion can mean anything.
  let lastList = null;
  try {
    await waitFor(async () => {
      const list = await sessionList();
      lastList = list;
      const sessions = list?.data?.sessions ?? list?.sessions ?? [];
      const a = sessions.find((session) => session.id === sessionA.id);
      const b = sessions.find((session) => session.id === sessionB.id);
      return Boolean(a && b && Date.parse(a.updatedAt) > Date.parse(b.updatedAt));
    }, 45_000, 'A background append advanced A past B');
  } catch (error) {
    record('ground-truth-timeout', { lastList, error: String(error) });
    throw error;
  }
  const truth = await sessionList();
  const truthSessions = truth?.data?.sessions ?? truth?.sessions ?? [];
  const truthA = truthSessions.find((session) => session.id === sessionA.id);
  const truthB = truthSessions.find((session) => session.id === sessionB.id);
  record('session-list-ground-truth', {
    a: { updatedAt: truthA?.updatedAt, messageCount: truthA?.messageCount },
    b: { updatedAt: truthB?.updatedAt, messageCount: truthB?.messageCount },
  });
  // Eventual assertion: a background append triggers refreshes, so the sidebar
  // may render one stale frame before the promoted order lands.
  await waitFor(async () => {
    const current = await rows();
    const ids = current.map((row) => row.id);
    return ids.indexOf(sessionB.id) >= 0 && ids.indexOf(sessionB.id) < ids.indexOf(sessionA.id);
  }, 30_000, 'selected empty B leads Recent after the background append');
  const orderingRows = await rows();
  const orderIds = orderingRows.map((row) => row.id);
  const runtimeProbe = await evaluate(`({
    chat: !!document.querySelector('.conversation-topbar'),
    transcriptRows: document.querySelectorAll('[data-message-id]').length,
    showsABackgroundAnswer: document.body.innerText.includes('Background answer for A.'),
    bRowText: (document.querySelector('[data-sidebar-session-row="${sessionB.id}"]') || {}).innerText || '',
  })`);
  const orderingLeads = orderIds.indexOf(sessionB.id) < orderIds.indexOf(sessionA.id);
  record("ordering-after-a-background-append", {
    rows: orderingRows,
    probe: runtimeProbe,
    aIndex: orderIds.indexOf(sessionA.id),
    bIndex: orderIds.indexOf(sessionB.id),
    leads: orderingLeads,
  });
  evidence.orderingLeads = orderingLeads;
  evidence.probe = runtimeProbe;

  // 5) New Task must reuse B, not create a duplicate. One click only: a
  // duplicate would show up as a third row, which is the failure being tested.
  assert.equal(await clickNewTask(), true, "New Task must be clickable");
  let afterReuse = await rows();
  for (let wait = 0; wait < 20 && afterReuse.length === 2; wait += 1) {
    await delay(250);
    afterReuse = await rows();
  }
  record("after-new-task-with-updated-a", { rows: afterReuse });
  evidence.reuseHeld = afterReuse.length === 2;
  evidence.reusedAndSelected = afterReuse.find((row) => row.id === sessionB.id)?.active === true;

  // 6) Release: B keeps the selection after reuse, then its first message must
  // make New Task create a fresh session. Both legs run unconditionally so a
  // lost selection fails here instead of skipping the release check.
  assert.ok(evidence.reusedAndSelected, "the reused B must stay selected before B's first message");
  await waitFor(selectionSettled, 30_000, "B selection settled");
  assert.equal(await typePrompt(PROMPT_B), "sent", "composer must accept B's first message");
  await waitFor(() => Promise.resolve(acks.bSeen), 25_000, "B turn request reached the provider");
  await waitFor(async () => {
    const b = (await listedSessions()).find((session) => session.id === sessionB.id);
    return (b?.messageCount ?? 0) > 0;
  }, 30_000, "B's first message landed in B");
  await waitFor(() => Promise.resolve(acks.bDone), 45_000, "B turn served");
  await delay(3000);
  let released = false;
  for (let attempt = 0; attempt < 4 && !released; attempt += 1) {
    assert.equal(await clickNewTask(), true, "New Task must be clickable");
    for (let wait = 0; wait < 20 && !released; wait += 1) {
      await delay(500);
      released = (await rows()).length === 3;
    }
  }
  assert.ok(released, "a fresh session must be created after B's first message");
  record("released-b", { rows: await rows() });
  evidence.releaseWorked = true;

  evidence.ok = Boolean(
    evidence.orderingLeads && evidence.reuseHeld && evidence.reusedAndSelected && evidence.releaseWorked,
  );
  evidence.requests = requests;
  console.log(`US_UI_11_EVIDENCE ${JSON.stringify(evidence)}`);
  if (!evidence.ok) {
    throw new Error(
      `US-UI-11 acceptance not met: orderingLeads=${evidence.orderingLeads} reuseHeld=${evidence.reuseHeld} reusedAndSelected=${evidence.reusedAndSelected} releaseWorked=${evidence.releaseWorked} probe=${JSON.stringify(runtimeProbe)}`,
    );
  }
} finally {
  try {
    ws?.close();
  } catch {}
  if (child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await Promise.race([exited, delay(10_000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await new Promise((resolve) => provider.close(resolve));
}