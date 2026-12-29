/**
 * Plugin host process (ADR 0008).
 *
 * One instance runs exactly one plugin's main module, outside the Electron main
 * process. It owns no host capability: every `pi.*` call is proxied back to the
 * broker in `plugin-runtime.ts`, where the permission gateway and the host API
 * allowlist live. Plain ESM JS (not TS) so the same file can be forked directly
 * by tests and bundled to `out/main/plugin-host-process.js` for the app.
 *
 * Wire protocol (both directions, one JSON message per frame):
 *   parent -> child  { t: "init", id, pluginId, pluginPath, main, manifest }
 *   parent -> child  { t: "call", id, method, payload, invocationId? } command.run | tool.execute |
 *                                                        service.start | service.stop |
 *                                                        lifecycle.unload
 *   child  -> parent { t: "call", id, api, args, invocationId? } host API request
 *   parent -> child  { t: "cancel", invocationId, reason } abort one tool invocation
 *   *      -> *      { t: "res", id, ok, value } | { t: "res", id, ok: false, error: { code, message } }
 *   parent -> child  { t: "event", event, ... }           push, no reply (bus.message, host events)
 *   child  -> parent { t: "log", level, message }         diagnostics, fire and forget
 *   child  -> parent { t: "ping", id } / parent -> child { t: "pong", id }
 *                                                    keepalive proving the parent is alive
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseContextCardItems } from "@pi-desktop/plugin-sdk";
import { clearLoadedExpertModules, handleExpertParentCall } from "./experts/plugin-expert-host.mjs";

const parentPort = process.parentPort;

// Once the parent channel is gone, diagnostics must never re-enter it: every
// further send attempt would only produce a new failure to report. One stderr
// note is the last thing a broken channel gets. The terminal path is
// idempotent: whichever failure surface gets here first (a synchronous throw
// in `send`, an async delivery error callback, or a process-level transport
// error) runs the single `process.exit` — later arrivals see the flag and stop.
let transportBroken = false;
let exitStarted = false;

function markBrokenAndExit(error) {
  if (transportBroken) return;
  transportBroken = true;
  const reason = error?.code || error?.message || String(error ?? "unknown");
  try {
    process.stderr.write(`plugin host: parent IPC channel is broken (${reason})\n`);
  } catch {
    // Even stderr can be gone (closed pipe); nothing left to report to.
  }
  if (exitStarted) return;
  exitStarted = true;
  // The channel to the owner is gone: nothing this process does is useful
  // anymore, and lingering here would leak the plugin host. A settled
  // process.exit cannot recurse through further diagnostics.
  process.exit(0);
}

// Async delivery failures on the node IPC channel do not throw inside `send`:
// with the parent connector gone, `process.send` fails asynchronously and the
// channel reports it as a process-level `error` event (typically EPIPE).
// Handling it here keeps it out of `uncaughtException`, where the diagnostics
// send would otherwise recurse forever. It is the same terminal break.
process.on("error", (error) => {
  markBrokenAndExit(error);
});
if (parentPort) {
  // Electron's pinned parent-port never surfaces `disconnect`: the gone
  // connector shows up as `close`, and undeliverable frames as `messageerror`.
  // Treat both as the same terminal break.
  parentPort.on("close", () => markBrokenAndExit(new Error("parent-port closed")));
  parentPort.on("messageerror", (error) => markBrokenAndExit(error));
}

/**
 * Send over the parent transport. On the node IPC channel delivery is
 * asynchronous: failures are reported through `onDeliveryError` (or the
 * process-level `error` handler above), never synchronously, so callers must
 * not assume `send` returning means the parent received the frame.
 */
function send(message, onDeliveryError) {
  if (parentPort) parentPort.postMessage(message);
  else process.send?.(message, (error) => onDeliveryError?.(error));
}

/** Best-effort send. Never throws, so callers that report failures through
 * this channel cannot recurse into reporting the failure of the report. */
function trySend(message) {
  if (transportBroken) return false;
  try {
    send(message, (error) => {
      if (error) markBrokenAndExit(error);
    });
    return true;
  } catch (error) {
    markBrokenAndExit(error);
  }
  return false;
}

function log(level, message) {
  trySend({ t: "log", level, message: String(message) });
}

// Keepalive tunables. The parent answers every `ping` with a `pong`; missing
// that round-trip repeatedly means the parent (or its connector) is gone.
function positiveIntEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
const PING_INTERVAL_MS = positiveIntEnv("PI_PLUGIN_PING_INTERVAL_MS", 10_000);
const PING_MISSES = positiveIntEnv("PI_PLUGIN_PING_MISSES", 2);
// Exit status for "the parent stopped answering pings" (EX_TEMPFAIL). The
// parent may only be stalled, so the broker treats this as recoverable.
// Must match PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE in plugin-runtime.ts.
const PARENT_UNRESPONSIVE_EXIT_CODE = 75;
let missedPings = 0;
let lastPongAt = Date.now();
let nextPingId = 1;

let pluginId = "";
let pluginPath = "";
let manifest = { id: "", name: "", version: "", main: "", schemaVersion: 1 };
let pluginModule = null;

const pending = new Map();
const invocations = new Map();
const invocationContext = new AsyncLocalStorage();
const userGestureContext = new AsyncLocalStorage();
const panelCallContext = new AsyncLocalStorage();
let nextCallId = 1;

function runWithUserGesture(token, callback) {
  if (!token) return callback();
  const gesture = { token };
  try {
    return userGestureContext.run(gesture, callback);
  } finally {
    // Async descendants can inherit the context, not the gesture. Revoke it
    // when the handler returns, without waiting for its returned promise.
    gesture.token = undefined;
  }
}

const runListeners = new Map();
async function runAgent(input) {
  if (input?.onEvent === undefined) return call("agent.run", [input ?? {}]);
  const { onEvent, ...request } = input;
  if (typeof onEvent !== "function") throw new TypeError("onEvent must be a function");
  const key = String(nextCallId++);
  runListeners.set(key, onEvent);
  try {
    const result = await call("agent.run", [request, key]);
    if (!request.background || result.state === "finished") runListeners.delete(key);
    return result;
  } catch (error) {
    runListeners.delete(key);
    throw error;
  }
}

/** Proxy a host API call to the broker and await its verdict. */
function call(api, args = []) {
  const invocation = invocationContext.getStore();
  if (invocation && (invocation.controller.signal.aborted || invocations.get(invocation.id) !== invocation)) {
    return Promise.reject(invocation.controller.signal.reason ?? toolAbortedError("Plugin tool invocation finished"));
  }
  const gestureToken = !invocation && (api === "desktop.invoke" || api === "ui.revealView") ? userGestureContext.getStore()?.token : undefined;
  const id = `c${nextCallId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, invocationId: invocation?.id });
    try {
      send(
        {
          t: "call",
          id,
          api,
          args,
          ...(invocation ? { invocationId: invocation.id } : {}),
          ...(api === "themes.trial" && !invocation ? { panelCallId: panelCallContext.getStore() } : {}),
          ...(typeof gestureToken === "string" && gestureToken ? { userGestureToken: gestureToken } : {}),
        },
        // An async delivery failure means the channel to the broker is gone:
        // fail the pending call and take the same terminal break as every
        // other transport error. A null argument is a successful flush, not
        // a failure: the child channel reports delivery as callback(null).
        (error) => {
          if (!error) return;
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            entry.reject(error);
          }
          markBrokenAndExit(error);
        },
      );
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

function toolAbortedError(reason) {
  return Object.assign(new Error(reason), { code: "PLUGIN_TOOL_ABORTED" });
}

/**
 * The same refusal the broker returns for the audio surface, for the two
 * synchronous registration helpers that cannot reject.
 */
function audioUnavailable(api) {
  return Object.assign(new Error(`host api not available: ${api}`), {
    code: "UNSUPPORTED",
  });
}

function rejectInvocationCalls(invocationId, error) {
  for (const [id, entry] of pending) {
    if (entry.invocationId !== invocationId) continue;
    pending.delete(id);
    entry.reject(error);
  }
}

function cancelInvocation(invocationId, reason) {
  const invocation = invocations.get(invocationId);
  if (!invocation || invocation.controller.signal.aborted) return;
  const error = toolAbortedError(reason || "Plugin tool execution aborted");
  invocation.controller.abort(error);
  rejectInvocationCalls(invocationId, error);
}

function settle(message) {
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.ok) {
    entry.resolve(message.value);
    return;
  }
  const error = new Error(message.error?.message || "plugin host call failed");
  error.code = message.error?.code || "UNKNOWN";
  entry.reject(error);
}

function asUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (!value || typeof value !== "object") return new Uint8Array();
  const bytes = Object.entries(value)
    .filter(([key]) => /^\d+$/.test(key))
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([, byte]) => Number(byte));
  return Uint8Array.from(bytes);
}

function normalizeClipboardHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) =>
    entry?.type === "image"
      ? { ...entry, data: asUint8Array(entry.data) }
      : entry,
  );
}

function normalizeBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (!value || typeof value !== "object") return new Uint8Array();
  if (value.type === "Buffer" && Array.isArray(value.data)) {
    return Uint8Array.from(value.data);
  }
  return Uint8Array.from(
    Object.entries(value)
      .filter(([key]) => /^\d+$/.test(key))
      .sort(([left], [right]) => Number(left) - Number(right))
      .map(([, byte]) => Number(byte)),
  );
}

// Contribution points registered by this plugin. The callable half stays here;
// the broker only ever holds the descriptor plus a proxy back into this process.
const commands = new Map();
const tools = new Map();
const speechHandles = new Map();
// Parent initiated OAuth callbacks can outlive the UI prompt. Their own
// cancellation signal lets the plugin stop polling or clean up local state.
const parentCallControllers = new Map();
// Resident services declared in the manifest. The broker decides when they run;
// this map only holds the callables and whether they are currently up.
const services = new Map();
// Bus subscriptions keyed by the id the broker handed out, plus the `pi.events`
// listeners. Both are driven by the parent's push frames.
const busHandlers = new Map();
const eventListeners = new Map();

function buildApi() {
  return {
    app: {
      getVersion: () => call("app.getVersion"),
      getLocale: () => call("app.getLocale"),
      getAppearance: () => call("app.getAppearance"),
      getCapabilities: () => call("app.getCapabilities"),
      setTheme: (themeId) => call("app.setTheme", [themeId]),
    },
    themes: {
      preview: (input) => call("themes.preview", [input]),
      trial: (themeId) => call("themes.trial", [themeId]),
      upsert: (input) => call("themes.upsert", [input]),
      remove: (themeId) => call("themes.remove", [themeId]),
      list: () => call("themes.list"),
      setVariables: (themeId, values) => call("themes.setVariables", [themeId, values]),
    },
    plugin: {
      getId: () => pluginId,
      getManifest: () => manifest,
      getSettings: () => call("plugin.getSettings"),
      setSettings: (partial) => call("plugin.setSettings", [partial]),
      getDataPath: () => call("plugin.getDataPath"),
    },
    commands: {
      register: async (command) => {
        if (!command || typeof command.id !== "string" || !command.id) {
          throw new Error("command.id is required");
        }
        if (typeof command.run !== "function") {
          throw new Error("command.run must be a function");
        }
        commands.set(command.id, command.run);
        try {
          await call("commands.register", [
            {
              id: command.id,
              title: command.title,
              keywords: command.keywords,
              category: command.category,
            },
          ]);
        } catch (error) {
          commands.delete(command.id);
          throw error;
        }
      },
      unregister: async (id) => {
        commands.delete(id);
        await call("commands.unregister", [id]);
      },
    },
    speech: {
      registerAdapter: async (adapter) => {
        if (!adapter || typeof adapter.protocol !== "string" || !adapter.protocol.trim()) {
          throw new Error("speech protocol is required");
        }
        if (typeof adapter.handle !== "function") {
          throw new Error("speech handle must be a function");
        }
        const protocol = adapter.protocol.trim();
        const roles = Array.isArray(adapter.roles) ? adapter.roles : [];
        speechHandles.set(protocol, adapter.handle);
        try {
          await call("speech.registerAdapter", [
            {
              protocol,
              label: adapter.label,
              roles,
            },
          ]);
        } catch (error) {
          speechHandles.delete(protocol);
          throw error;
        }
      },
      unregisterAdapter: async (protocol) => {
        speechHandles.delete(String(protocol ?? ""));
        await call("speech.unregisterAdapter", [protocol]);
      },
    },
    ui: {
      openPanel: (options) => call("ui.openPanel", [options]),
      closePanel: () => call("ui.closePanel"),
      showToast: (message, level) => call("ui.showToast", [message, level]),
      refreshContextCard: (id, sessionId) => call("ui.refreshContextCard", [id, sessionId]),
      // The work panel is the shell's own surface: the plugin names one of its
      // declared views and the subject, and the main process refuses a session
      // that stopped being the one the user is looking at.
      revealView: (input) => call("ui.revealView", [input ?? {}]),
      notify: (input) => call("ui.notify", [input]),
      getNotificationPermission: () => call("ui.getNotificationPermission"),
      requestNotificationPermission: () => call("ui.requestNotificationPermission"),
      showNativeNotification: (input) => call("ui.showNativeNotification", [input]),
    },
    // One line into the session's composer placeholder (ADR 0333). The shell
    // answers whether it went on screen, so a plugin never has to guess before
    // spending another completion.
    composer: {
      suggest: (input) => call("composer.suggest", [input ?? {}]),
      getSuggestionTarget: (input) => call("composer.getSuggestionTarget", [input]),
      suggestCandidates: (input) => call("composer.suggestCandidates", [input]),
      clearSuggestion: (input) => call("composer.clearSuggestion", [input ?? {}]),
    },
    project: {
      create: (input) => call("project.create", [input ?? {}]),
    },
    providers: {
      oauth: {
        prompt: (loginId, input) => call("providers.oauth.prompt", [loginId, input]),
        notify: (loginId, event) => call("providers.oauth.notify", [loginId, event]),
      },
    },
    workspace: {
      get: () => call("workspace.get"),
    },
    projects: {
      list: () => call("projects.list"),
    },
    desktop: {
      listOperations: () => call("desktop.listOperations"),
      invoke: (input) => call("desktop.invoke", [input ?? {}]),
    },
    fs: {
      readText: (path) => call("fs.readText", [path]),
      stat: (path, grantId) => call("fs.stat", [path, grantId]),
      readRange: (path, byteOffset, length, grantId) =>
        call("fs.readRange", [path, byteOffset, length, grantId]).then((result) => ({
          ...result,
          bytes: normalizeBytes(result?.bytes),
        })),
      readPreview: (path, options) => call("fs.readPreview", options === undefined ? [path] : [path, options]),
      openDefault: (path) => call("fs.openDefault", [path]),
      openInBrowser: (path) => call("fs.openInBrowser", [path]),
      reveal: (path) => call("fs.reveal", [path]),
      writeText: (path, content) => call("fs.writeText", [path, content]),
      glob: (pattern) => call("fs.glob", [pattern]),
      list: (path, options) => call("fs.list", options === undefined ? [path] : [path, options]),
      remove: (path) => call("fs.remove", [path]),
      requestDirectory: () => call("fs.requestDirectory"),
      projectRoot: (input) => call("fs.projectRoot", [input]),
    },
    agent: {
      setSessionContext: async (key) => { await call("agent.setSessionContext", [key]); },
      registerTool: async (tool) => {
        if (!tool || typeof tool.name !== "string" || !tool.name) {
          throw new Error("tool.name is required");
        }
        if (typeof tool.execute !== "function") {
          throw new Error("tool.execute must be a function");
        }
        tools.set(tool.name, tool.execute);
        try {
          await call("agent.registerTool", [
            {
              name: tool.name,
              description: tool.description,
              risk: tool.risk,
              schema: tool.schema,
              // The broker validates this list against the schema action
              // enum (ADR 0211); dropping it here hides every declared
              // plan-safe action from Plan and Goal.
              planSafeActions: tool.planSafeActions,
            },
          ]);
        } catch (error) {
          tools.delete(tool.name);
          throw error;
        }
      },
      unregisterTool: async (name) => {
        tools.delete(name);
        await call("agent.unregisterTool", [name]);
      },
      run: runAgent,
      complete: (input) => call("agent.complete", [input ?? {}]),
    },
    models: {
      list: () => call("models.list"),
    },
    session: {
      // The selected session, as the shell shows it. A snapshot is a value: a
      // plugin compares `sessionId` rather than assuming the session still holds.
      getActive: () => call("session.getActive"),
      getActiveDirectory: () => call("session.getActiveDirectory"),
      artifacts: Object.fromEntries(["list", "preview", "reveal", "saveAs"].map(method =>
        [method, input => call(`session.artifacts.${method}`, [input])])),
      getLlmContext: () => call("session.getLlmContext"),
      getAutoTitleContext: (input) => call("session.getAutoTitleContext", [input ?? {}]),
      setAutoTitle: (input) => call("session.setAutoTitle", [input ?? {}]),
      list: (input) => call("session.list", [input ?? {}]),
      get: (input) => call("session.get", [input ?? {}]),
      listMessages: (input) => call("session.listMessages", [input ?? {}]),
      import: (input) => call("session.import", [input ?? {}]),
      importBatch: (input) => call("session.importBatch", [input ?? {}]),
      rename: (input) => call("session.rename", [input ?? {}]),
      delete: (input) => call("session.delete", [input ?? {}]),
      // Message-level writes (`session.update.all` / `session.delete.all`, ADR
      // 0339). The plugin supplies no scope: the main-process gateway derives it
      // from the granted permissions.
      appendMessage: (input) => call("session.appendMessage", [input ?? {}]),
      replaceMessages: (input) => call("session.replaceMessages", [input ?? {}]),
      deleteMessage: (input) => call("session.deleteMessage", [input ?? {}]),
      truncateFrom: (input) => call("session.truncateFrom", [input ?? {}]),
    },
    // Read-only usage facts (`usage.read`). The main-process dispatch owns
    // the permission check and parameter bounds; the host returns per-turn
    // counters and identifiers only, so no message body crosses this bridge.
    usage: {
      listTurns: (input) => call("usage.listTurns", [input ?? {}]),
    },
    /**
     * Resident background workers (spec 07 §3). Registration is local: the
     * manifest already declared the service, and the broker starts it only when
     * `background.service` was granted — so a plugin that registers without the
     * permission simply never runs.
     */
    services: {
      register: (service) => {
        if (!service || typeof service.id !== "string" || !service.id) {
          throw new Error("service.id is required");
        }
        if (typeof service.start !== "function") {
          throw new Error("service.start must be a function");
        }
        services.set(service.id, {
          start: service.start,
          stop: typeof service.stop === "function" ? service.stop : undefined,
          running: false,
        });
      },
      unregister: async (id) => {
        const entry = services.get(String(id ?? ""));
        services.delete(String(id ?? ""));
        if (entry?.running && entry.stop) await entry.stop();
      },
    },
    /**
     * Inter-plugin message bus (spec 07 §3). Topics must be declared in
     * `contributes.bus`; the broker owns the routing table, so this side only
     * keeps the handler for each subscription it was given.
     */
    bus: {
      publish: (topic, payload) => call("bus.publish", [topic, payload]),
      subscribe: async (topic, handler) => {
        if (typeof handler !== "function") {
          throw new Error("bus.subscribe handler must be a function");
        }
        const result = await call("bus.subscribe", [topic]);
        const id = String(result?.subscriptionId ?? "");
        busHandlers.set(id, handler);
        return async () => {
          busHandlers.delete(id);
          await call("bus.unsubscribe", [id]);
        };
      },
    },
    clipboard: {
      readText: () => call("clipboard.readText"),
      writeText: (text) => call("clipboard.writeText", [text]),
      getHistory: () => call("clipboard.getHistory").then(normalizeClipboardHistory),
    },
    shell: {
      openExternal: (url) => call("shell.openExternal", [url]),
    },
    browser: {
      reveal: () => call("browser.reveal"),
      navigate: (input) => call("browser.navigate", [input ?? {}]),
      action: (input) => call("browser.action", [input]),
      setBounds: (hole) => call("browser.setBounds", [hole]),
      setVisible: (visible) => call("browser.setVisible", [visible]),
      getState: () => call("browser.getState"),
      openExternal: () => call("browser.openExternal"),
      snapshot: () => call("browser.snapshot"),
      screenshot: (input) => call("browser.screenshot", [input ?? {}]),
      click: (input) => call("browser.click", [input]),
      fill: (input) => call("browser.fill", [input]),
      evaluate: (input) => call("browser.evaluate", [input]),
      console: (input) => call("browser.console", [input ?? {}]),
      cdp: (input) => call("browser.cdp", [input]),
    },
    net: {
      getCapabilities: () => call("net.getCapabilities"),
      fetch: (input) => call("net.fetch", [input]),
      // Real-time connections (`net.websocket`). Frames arrive back as
      // `net:websocket:message` host events, so a plugin subscribes with
      // `pi.events.on` exactly as it does for any other host event.
      websocket: {
        connect: (input) => call("net.websocket.connect", [input ?? {}]),
        send: (input) => call("net.websocket.send", [input ?? {}]),
        close: (input) => call("net.websocket.close", [input ?? {}]),
      },
    },
    /**
     * Background audio (`audio.capture.background`, `audio.playback.background`).
     * The host has no device backend yet, so the async calls travel to the
     * broker and come back as a coded `UNSUPPORTED` refusal — a plugin can
     * branch on `error.code` instead of catching a TypeError. The two
     * registration helpers are synchronous by contract and cannot reject, so
     * they throw the same refusal immediately rather than registering a handler
     * that could never fire.
     */
    audio: {
      getInputDevices: () => call("audio.getInputDevices"),
      openInput: (options) => call("audio.openInput", [options ?? {}]),
      closeInput: (streamId) => call("audio.closeInput", [streamId]),
      getCaptureState: () => call("audio.getCaptureState"),
      onInputFrame: () => {
        throw audioUnavailable("audio.onInputFrame");
      },
      offInputFrame: () => {
        throw audioUnavailable("audio.offInputFrame");
      },
      openOutput: (options) => call("audio.openOutput", [options ?? {}]),
      writeOutput: (input) => call("audio.writeOutput", [input ?? {}]),
      stopOutput: (streamId) => call("audio.stopOutput", [streamId]),
      closeOutput: (streamId) => call("audio.closeOutput", [streamId]),
    },
    // System-wide accelerators. The arrow handlers live in the host: this
    // object only carries requests across the boundary.
    keyboard: {
      registerGlobalShortcut: (input) => call("keyboard.registerGlobalShortcut", [input]),
      unregisterGlobalShortcut: (id) => call("keyboard.unregisterGlobalShortcut", [id]),
      listGlobalShortcuts: () => call("keyboard.listGlobalShortcuts"),
    },
    // Fed by the parent's `event` frames; bus deliveries also arrive as
    // `bus.message` here, so a plugin can watch the raw stream if it wants to.
    events: {
      on: (event, handler) => {
        if (typeof handler !== "function") return;
        const listeners = eventListeners.get(event) ?? new Set();
        listeners.add(handler);
        eventListeners.set(event, listeners);
      },
      off: (event, handler) => {
        eventListeners.get(event)?.delete(handler);
      },
    },
  };
}

/** Dispatch one parent push frame; a throwing handler must not kill the plugin. */
function handleHostEvent(message) {
  const event = String(message.event ?? "");
  if (event === "bus.message") {
    const handler = busHandlers.get(String(message.subscriptionId ?? ""));
    if (handler) {
      try {
        handler(message.message);
      } catch (error) {
        log("warn", `bus handler failed for ${message.message?.topic}: ${error?.message ?? error}`);
      }
    }
  }
  const args = message.args ?? [message.message];
  for (const listener of [...(eventListeners.get(event) ?? [])]) {
    try {
      listener(...args);
    } catch (error) {
      log("warn", `event handler failed for ${event}: ${error?.message ?? error}`);
    }
  }
}

async function loadPluginModule(entry) {
  const require = createRequire(import.meta.url);
  try {
    delete require.cache[require.resolve(entry)];
    return require(entry);
  } catch (error) {
    if (error?.code === "ERR_REQUIRE_ESM" || error?.code === "ERR_REQUIRE_ASYNC_MODULE") {
      const mod = await import(pathToFileURL(entry).href);
      return mod?.default && typeof mod.default === "object" ? mod.default : mod;
    }
    throw error;
  }
}

async function handleInit(message) {
  pluginId = String(message.pluginId ?? "");
  pluginPath = String(message.pluginPath ?? "");
  manifest = message.manifest ?? manifest;
  const entry = join(pluginPath, String(message.main ?? manifest.main ?? ""));

  globalThis.pi = buildApi();
  pluginModule = await loadPluginModule(entry);
  const oauthProviders = Array.isArray(manifest?.contributes?.providers)
    ? manifest.contributes.providers.filter((provider) => provider?.authKind === "oauth")
    : [];
  if (oauthProviders.length > 0 && typeof pluginModule?.onProviderOAuth !== "function") {
    const error = new Error("OAuth providers require an onProviderOAuth hook");
    error.code = "PLUGIN_INVALID";
    throw error;
  }
  if (pluginModule?.onLoad) await pluginModule.onLoad();
  return { pluginId };
}

// Even a hook that ignores a host timeout cannot accumulate unbounded calls.
let pendingCardHooks = 0;
let unsettledCardHooks = 0;
const MAX_PENDING_CARD_HOOKS = 16;
const MAX_UNSETTLED_CARD_HOOKS = 64;
const MAX_CONCURRENT_EXPERT_CALLS = 16;
let pendingExpertCalls = 0;

async function handleParentCall(method, payload, invocationId, callId, gestureToken) {
  switch (method) {
    case "contextCards.items":
    case "contextCards.action": {
      const items = method === "contextCards.items";
      const handler = items ? pluginModule?.onContextCardItems : pluginModule?.onContextCardAction;
      if (
        typeof handler !== "function" ||
        pendingCardHooks >= MAX_PENDING_CARD_HOOKS ||
        unsettledCardHooks >= MAX_UNSETTLED_CARD_HOOKS
      ) {
        throw new Error("Context card hook unavailable");
      }
      pendingCardHooks++;
      unsettledCardHooks++;
      let releasedPending = false;
      const releasePending = () => {
        if (releasedPending) return;
        releasedPending = true;
        pendingCardHooks = Math.max(0, pendingCardHooks - 1);
      };
      let releasedUnsettled = false;
      const releaseUnsettled = () => {
        if (releasedUnsettled) return;
        releasedUnsettled = true;
        unsettledCardHooks = Math.max(0, unsettledCardHooks - 1);
      };
      let controller;
      if (items && typeof callId === "string" && callId && !parentCallControllers.has(callId)) {
        controller = new AbortController();
        parentCallControllers.set(callId, controller);
      }
      try {
        const runHandler = () =>
          Promise.resolve()
            .then(() => (controller ? handler(payload, { signal: controller.signal }) : handler(payload)))
            .finally(releaseUnsettled);
        const answer = controller
          ? await new Promise((resolve, reject) => {
              const onAbort = () => {
                releasePending();
                reject(controller.signal.reason ?? toolAbortedError("Context card hook cancelled"));
              };
              if (controller.signal.aborted) {
                onAbort();
                return;
              }
              controller.signal.addEventListener("abort", onAbort, { once: true });
              runHandler().then(
                (value) => {
                  controller.signal.removeEventListener("abort", onAbort);
                  resolve(value);
                },
                (err) => {
                  controller.signal.removeEventListener("abort", onAbort);
                  reject(err);
                },
              );
            })
          : await runHandler();
        return items ? parseContextCardItems(answer) : null;
      } catch (error) {
        if (controller?.signal.aborted) throw error;
        throw new Error("Context card hook failed");
      } finally {
        if (controller) parentCallControllers.delete(callId);
        releasePending();
      }
    }
    case "panel.invoke": {
      const invoke = pluginModule?.onPanelInvoke;
      if (typeof invoke !== "function") {
        const error = new Error("plugin does not expose panel operations");
        error.code = "UNSUPPORTED";
        throw error;
      }
      return panelCallContext.run(callId, () =>
        runWithUserGesture(gestureToken, () => invoke(String(payload?.channel ?? ""), payload?.payload ?? {})),
      );
    }
    case "provider.oauth": {
      const handle = pluginModule?.onProviderOAuth;
      if (typeof handle !== "function") {
        const error = new Error("plugin does not expose provider OAuth operations");
        error.code = "UNSUPPORTED";
        throw error;
      }
      if (typeof callId !== "string" || !callId || parentCallControllers.has(callId)) {
        const error = new Error("provider OAuth requires a unique parent call ID");
        error.code = "INVALID_ARGUMENT";
        throw error;
      }
      const controller = new AbortController();
      parentCallControllers.set(callId, controller);
      try {
        return await handle(payload ?? {}, { signal: controller.signal });
      } finally {
        parentCallControllers.delete(callId);
      }
    }
    case "command.run": {
      const run = commands.get(String(payload?.id ?? ""));
      if (!run) {
        const error = new Error(`command not registered: ${payload?.id}`);
        error.code = "NOT_FOUND";
        throw error;
      }
      await run();
      return { ok: true };
    }
    case "speech.handle": {
      const handle = speechHandles.get(String(payload?.protocol ?? ""));
      if (!handle) {
        const error = new Error(`speech adapter not registered: ${payload?.protocol}`);
        error.code = "NOT_FOUND";
        throw error;
      }
      return handle(payload ?? {});
    }
    case "tool.execute": {
      if (typeof invocationId !== "string" || !invocationId || invocations.has(invocationId)) {
        throw toolAbortedError("A unique host tool invocation ID is required");
      }
      const execute = tools.get(String(payload?.name ?? ""));
      if (!execute) {
        const error = new Error(`tool not registered: ${payload?.name}`);
        error.code = "TOOL_NOT_FOUND";
        throw error;
      }
      const invocation = { id: invocationId, controller: new AbortController() };
      invocations.set(invocationId, invocation);
      try {
        const result = await invocationContext.run(invocation, () => execute(payload?.args, {
          sessionId: payload?.sessionId,
          ...(payload?.runId ? { runId: payload.runId, projectId: payload.projectId } : {}),
          turnId: payload?.turnId,
          ...(payload?.agentId ? { agentId: payload.agentId } : {}),
          ...(payload?.agentRole ? { agentRole: payload.agentRole } : {}),
          ...(payload?.toolCallId ? { toolCallId: payload.toolCallId } : {}),
          mode: payload?.mode,
          modelKey: payload?.modelKey,
          thinkingLevel: payload?.thinkingLevel,
          signal: invocation.controller.signal,
          log: (msg) => log("info", msg),
        }));
        return result ?? null;
      } finally {
        invocations.delete(invocationId);
        rejectInvocationCalls(invocationId, toolAbortedError("Plugin tool invocation finished"));
      }
    }
    case "service.start": {
      const id = String(payload?.id ?? "");
      const entry = services.get(id);
      if (!entry) {
        const error = new Error(`service not registered: ${id}`);
        error.code = "NOT_FOUND";
        throw error;
      }
      // Idempotent: a restart of the host process re-runs start, but a second
      // start inside one process must not spawn a duplicate worker.
      if (entry.running) return { ok: true, alreadyRunning: true };
      await entry.start({ log: (msg) => log("info", msg) });
      entry.running = true;
      return { ok: true };
    }
    case "service.stop": {
      const entry = services.get(String(payload?.id ?? ""));
      if (!entry?.running) return { ok: true };
      entry.running = false;
      if (entry.stop) await entry.stop();
      return { ok: true };
    }
    case "renderer.call": {
      const handler = pluginModule?.onRendererCall;
      if (typeof handler !== "function") {
        const error = new Error("plugin does not implement onRendererCall");
        error.code = "PLUGIN_CALL_NO_HANDLER";
        throw error;
      }
      const answer = await runWithUserGesture(gestureToken, () => handler(String(payload?.method ?? ""), payload?.args ?? {}));
      // The relay answers JSON only. A cycle, a BigInt or a bare function is
      // the plugin's bug and is reported as one, instead of surfacing as a
      // structured-clone failure without a code.
      let text;
      try {
        text = JSON.stringify(answer ?? null);
      } catch {
        text = undefined;
      }
      if (text === undefined) {
        const error = new Error("onRendererCall answer is not JSON");
        error.code = "PLUGIN_CALL_UNSERIALIZABLE";
        throw error;
      }
      return JSON.parse(text);
    }
    case "composer.transform": {
      const handler = pluginModule?.onComposerTransform;
      if (typeof handler !== "function") {
        const error = new Error("plugin does not implement onComposerTransform");
        error.code = "PLUGIN_TRANSFORM_NO_HANDLER";
        throw error;
      }
      const answer = await handler({
        id: String(payload?.id ?? ""),
        text: String(payload?.text ?? ""),
        ...(typeof payload?.modelKey === "string" ? { modelKey: payload.modelKey } : {}),
      });
      if (typeof answer !== "string") {
        const error = new Error("onComposerTransform must return a text string");
        error.code = "PLUGIN_INVALID_RESULT";
        throw error;
      }
      return answer;
    }
    case "agent.sessionContext":
    case "agent.modelContext": {
      const handler = method === "agent.sessionContext" ? pluginModule?.onSessionContext : pluginModule?.onModelContext;
      if (typeof handler !== "function") return null;
      const controller = new AbortController();
      parentCallControllers.set(callId, controller);
      // Release the controller even if the plugin never settles its promise.
      const release = () => parentCallControllers.delete(callId);
      controller.signal.addEventListener("abort", release, { once: true });
      try {
        const answer = await handler(payload, { signal: controller.signal });
        if (controller.signal.aborted || answer === undefined || answer === null) return null;
        // Reject before crossing IPC; don't copy arbitrary plugin objects.
        const text = answer.text;
        if (typeof text !== "string" || text.length > 4096 || Buffer.byteLength(text, "utf8") > 4096) {
          throw Object.assign(new Error(`${method} requires text of at most 4096 UTF-8 bytes`), {
            code: "PLUGIN_INVALID_RESULT",
          });
        }
        return { text };
      } finally {
        release();
      }
    }
    case "expert.activate":
    case "expert.deactivate":
    case "expert.executeTool":
    case "expert.beforeTurnFinish": {
      if (pendingExpertCalls >= MAX_CONCURRENT_EXPERT_CALLS) {
        const error = new Error(`Too many concurrent expert calls (limit ${MAX_CONCURRENT_EXPERT_CALLS})`);
        error.code = "LIMIT_EXCEEDED";
        throw error;
      }
      pendingExpertCalls += 1;
      const controller = new AbortController();
      parentCallControllers.set(callId, controller);
      const release = () => parentCallControllers.delete(callId);
      controller.signal.addEventListener("abort", release, { once: true });
      try {
        return await handleExpertParentCall({ method, payload, pluginPath, pluginModule, callBroker: call, signal: controller.signal });
      } finally {
        pendingExpertCalls = Math.max(0, pendingExpertCalls - 1);
        release();
      }
    }
    case "lifecycle.unload": {
      clearLoadedExpertModules();
      for (const id of invocations.keys()) cancelInvocation(id, "Plugin unloaded");
      for (const [id, controller] of parentCallControllers) {
        controller.abort(toolAbortedError("Plugin unloaded"));
        parentCallControllers.delete(id);
      }
      try {
        if (pluginModule?.onUnload) await pluginModule.onUnload();
      } catch (error) {
        log("warn", `onUnload failed: ${error?.message ?? error}`);
      }
      commands.clear(); tools.clear(); speechHandles.clear(); services.clear(); busHandlers.clear(); eventListeners.clear();
      return { ok: true };
    }
    default: {
      const error = new Error(`unknown method: ${method}`);
      error.code = "UNSUPPORTED";
      throw error;
    }
  }
}

function onHostMessage(handler) {
  if (parentPort) parentPort.on("message", (event) => handler(event.data));
  else process.on("message", handler);
}

// Parent liveness keepalive (utilityProcess parent-port or child_process disconnect).
if (parentPort) {
  const heartbeat = setInterval(() => {
    missedPings += 1;
    if (missedPings > PING_MISSES) {
      clearInterval(heartbeat);
      // The parent may only be stalled, not gone. Record why this exit is
      // recoverable with numeric counters only; a parent-port frame queued
      // behind earlier pings can be dropped when the host exits, so write a
      // short line to stderr for the broker's plugin.stdio audit stream.
      let exiting = false;
      let flushFallback;
      const exitAfterFlush = () => {
        if (exiting) return;
        exiting = true;
        if (flushFallback) clearTimeout(flushFallback);
        process.exit(PARENT_UNRESPONSIVE_EXIT_CODE);
      };
      flushFallback = setTimeout(exitAfterFlush, 100);
      try {
        process.stderr.write(
          `plugin host: parent unresponsive after ${missedPings} missed pings ` +
            `(heartbeat timeout: pingMisses=${PING_MISSES} ` +
            `pingIntervalMs=${PING_INTERVAL_MS} ` +
            `sinceLastPongMs=${Date.now() - lastPongAt})\n`,
          exitAfterFlush,
        );
      } catch {
        // stderr may be gone too; the exit code still reaches the broker.
        exitAfterFlush();
      }
    }
    if (!trySend({ t: "ping", id: nextPingId++ })) {
      clearInterval(heartbeat);
      process.exit(0);
    }
  }, PING_INTERVAL_MS);
  heartbeat.unref?.();
} else {
  process.on("disconnect", () => {
    process.exit(0);
  });
}

onHostMessage((message) => {
  if (!message || typeof message !== "object") return;
  if (message.t === "pong") {
    missedPings = 0;
    lastPongAt = Date.now();
    return;
  }
  if (message.t === "run-event") {
    const listener = runListeners.get(message.key);
    if (message.event?.state === "finished") runListeners.delete(message.key);
    if (listener) void Promise.resolve().then(() => listener(message.event)).catch(() => log("warn", "Agent run listener failed"));
    return;
  }
  if (message.t === "res") {
    settle(message);
    return;
  }
  if (message.t === "event") {
    handleHostEvent(message);
    return;
  }
  if (message.t === "cancel") {
    if (typeof message.callId === "string") {
      const controller = parentCallControllers.get(message.callId);
      if (controller && !controller.signal.aborted) {
        controller.abort(toolAbortedError(String(message.reason ?? "Plugin call cancelled")));
      }
    }
    cancelInvocation(message.invocationId, String(message.reason ?? ""));
    return;
  }
  if (message.t === "init") {
    void handleInit(message)
      .then((value) => {
        trySend({ t: "res", id: message.id, ok: true, value });
      })
      .catch((error) => {
        trySend({
          t: "res",
          id: message.id,
          ok: false,
          error: {
            code: error?.code || "PLUGIN_LOAD_FAILED",
            message: error?.message ? String(error.message) : String(error),
          },
        });
      });
    return;
  }
  if (message.t === "call") {
    const gestureToken =
      typeof message.userGestureToken === "string" && message.userGestureToken
        ? message.userGestureToken
        : undefined;
    void invocationContext.run(undefined, () =>
      handleParentCall(message.method, message.payload, message.invocationId, message.id, gestureToken),
    )
      .then((value) => {
        trySend({ t: "res", id: message.id, ok: true, value: value ?? null });
      })
      .catch((error) => {
        trySend({
          t: "res",
          id: message.id,
          ok: false,
          error: {
            code: error?.code || "PLUGIN_CALL_FAILED",
            message: error?.message ? String(error.message) : String(error),
          },
        });
      });
  }
});

// Keep diagnostics bounded without crashing the parent process.
process.on("uncaughtException", (error) => {
  try { log("error", `uncaught exception: ${error?.stack || error}`); } catch {}
});
process.on("unhandledRejection", (reason) => {
  try {
    log("error", `unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
  } catch {
    // Reporting failed; survive to keep the transport diagnostics bounded.
  }
});
