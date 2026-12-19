// Clients for the two surfaces the driver works through: the app's MCP
// control plane (sessions, prompts, turn status) and the real renderer over
// the Chrome DevTools Protocol (the DOM the slots draw into).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function connectControl(dataDir) {
  const info = JSON.parse(readFileSync(join(dataDir, "mcp-control.json"), "utf8"));
  let session;
  let sequence = 0;
  async function rpc(method, params) {
    const res = await fetch(info.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
        ...(session ? { "Mcp-Session-Id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }),
    });
    session = res.headers.get("mcp-session-id") ?? session;
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  }
  async function tool(name, args = {}) {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = result?.content?.find((part) => part.type === "text")?.text;
    if (result?.isError) throw new Error(`${name}: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
  return {
    tool,
    async waitForTurn(sessionId, timeoutMs = 60_000, expectedTurnId, previousTurnId) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const result = await tool("pi_agent_status", { sessionId });
        const status = result?.status ?? result;
        // A fresh session reports `isRunning: false` before its first turn is
        // admitted; only treat the turn as finished once a turn identity is
        // visible (or the caller's expected turn is the one that settled).
        let settled = expectedTurnId
          ? status?.currentTurnId === expectedTurnId
          : Boolean(status?.currentTurnId);
        // An async subagent continuation can start and finish after the
        // expected turn and replace its turnId before the first idle poll.
        if (
          !settled &&
          previousTurnId !== undefined &&
          status?.currentTurnId &&
          status.currentTurnId !== previousTurnId
        ) {
          settled = true;
        }
        if (status?.isRunning === false && settled) return;
        await sleep(250);
      }
      throw new Error("turn did not finish");
    },
    async messages(sessionId) {
      const detail = await tool("pi_session_get", { id: sessionId, messageLimit: 200 });
      return detail?.session?.messages ?? [];
    },
  };
}

/**
 * The main window's page. `run(fn, arg)` evaluates `fn(arg)` in the page and
 * returns its (awaited, JSON) value; `until` polls `run` until it is truthy.
 */
export async function connectRenderer(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl && entry.url.endsWith("/renderer/index.html"));
  if (!target) throw new Error("Missing Electron renderer target");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const reply = JSON.parse(String(data));
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    clearTimeout(waiter.timer);
    if (reply.error) waiter.reject(new Error(reply.error.message));
    else waiter.resolve(reply.result);
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  async function run(fn, arg) {
    const reply = await call("Runtime.evaluate", {
      expression: `(${fn})(${JSON.stringify(arg ?? null)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.exceptionDetails) {
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    }
    return reply.result?.value;
  }
  // The window may sit behind other apps; without page focus Chromium ignores
  // element.focus(), and the focus-return checks would read the desktop's
  // window stacking instead of the app.
  await call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // A fresh profile shows the first-launch guide over the shell; automation
  // drives the shell itself, so keep the startup overlays off. The automation
  // surface is installed when the shell mounts, before the overlays decide.
  {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const skipped = await run(() => {
        if (!window.__PI_DESKTOP__?.skipStartupOverlays) return false;
        window.__PI_DESKTOP__.skipStartupOverlays();
        return true;
      });
      if (skipped) break;
      await sleep(50);
    }
  }
  return {
    cdp: call,
    run,
    async until(fn, arg, label, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      let last;
      while (Date.now() < deadline) {
        last = await run(fn, arg);
        if (last) return last;
        await sleep(50);
      }
      throw new Error(`timed out waiting for ${label} (last ${JSON.stringify(last)})`);
    },
    /**
     * A person's click on the first element `selector` matches: CDP mouse
     * input at its center, so the page sees trusted events. Waits a moment
     * for the element to show and settle (a popup still easing in), then
     * throws when it is missing or something else is on top of it.
     */
    async click(selector) {
      const locate = () => run((selector) => {
        const node = document.querySelector(selector);
        if (!node) return { missing: true };
        node.scrollIntoView({ block: "nearest" });
        const box = node.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        const hit = document.elementFromPoint(x, y);
        const covered = !(hit && node.contains(hit));
        return { x, y, covered, by: covered ? (hit?.outerHTML.slice(0, 80) ?? "nothing") : null };
      }, selector);
      const deadline = Date.now() + 2_000;
      let point = await locate();
      while ((point.missing || point.covered) && Date.now() < deadline) {
        await sleep(50);
        point = await locate();
      }
      if (point.missing || point.covered) {
        throw new Error(`cannot click ${selector}: ${point.missing ? "missing" : `covered by ${point.by}`}`);
      }
      for (const type of ["mousePressed", "mouseReleased"]) {
        await call("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
      }
    },
    /** A person's typing into the focused element. */
    async type(text) {
      await call("Input.insertText", { text });
    },
    async screenshot() {
      return (await call("Page.captureScreenshot", { format: "png" })).data;
    },
    close() {
      socket.close();
    },
  };
}
