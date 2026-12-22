import { createServer } from "node:http";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "../runtime.js";
import { builtinModeDefinition } from "../mode-definitions.js";
import { clearTrustedExtensionCache } from "./runner.js";

afterEach(() => clearTrustedExtensionCache());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type CwdProbe = { cwd: string; getCwd: string; exec: string };

/** A trusted extension whose `where` command reports every cwd it can see (#1459). */
async function probeExtensionCwd(options: { projectPath?: string; scratchDir: string; root: string }) {
  const key = `__piCwdProbe_${Math.random().toString(36).slice(2)}`;
  const entry = join(options.root, "cwd-probe.ts");
  writeFileSync(entry, `export default function (pi) {
    pi.registerCommand("where", { handler: async (_args, ctx) => {
      const run = await pi.exec(process.execPath, ["-e", "process.stdout.write(process.cwd())"]);
      globalThis[${JSON.stringify(key)}] = { cwd: ctx.cwd, getCwd: ctx.sessionManager.getCwd(), exec: run.stdout };
    } });
  }`);
  const runtime = new DesktopAgentRuntime({
    host: { call: async () => ({}), onNotification: () => () => {} } as never,
    sessionId: "cwd-probe",
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    scratchDir: options.scratchDir,
    mode: "agent",
    thinkingLevel: "off",
    provider: {
      id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
      baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    trustedExtensions: [{ id: entry, entry, label: "Cwd probe", root: options.root, source: "plugin" }],
    onEvent: () => {},
  });
  try {
    await runtime.loadTrustedExtensions();
    expect(await runtime.runTrustedExtensionCommand("where", "")).toEqual({ handled: true });
    return (globalThis as Record<string, unknown>)[key] as CwdProbe;
  } finally {
    await runtime.dispose();
    delete (globalThis as Record<string, unknown>)[key];
  }
}

describe("Desktop extension lifecycle", () => {
  it("does not turn a legacy ptc snapshot into builtin PTC through an extension's newSession", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-hooks-new-session-"));
    const entry = join(root, "extension.ts");
    writeFileSync(entry, `export default function (pi) {
      pi.registerCommand("fresh", { handler: async (_args, ctx) => { await ctx.newSession(); } });
    }`);
    const created: unknown[] = [];
    const runtime = new DesktopAgentRuntime({
      host: {
        call: async <Result>(method: string, params?: unknown) => {
          if (method === "session.create") created.push(params);
          return {} as Result;
        },
        onNotification: () => () => {},
      },
      sessionId: "legacy", projectPath: root, mode: "ptc", thinkingLevel: "off",
      modeDefinition: { ...builtinModeDefinition("plan")!, source: "user", id: "ptc", legacyPtc: true },
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [{ id: entry, entry, label: "Fresh", root, source: "plugin" }],
      onEvent: () => {},
    });
    try {
      await runtime.loadTrustedExtensions();
      await runtime.runTrustedExtensionCommand("fresh", "");
      runtime.setMode("ptc");
      await runtime.runTrustedExtensionCommand("fresh", "");
      expect(created).toMatchObject([{ mode: "plan" }, { mode: "ptc" }]);
    } finally {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads trusted extensions once when the first calls race the lazy import", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-hooks-load-race-"));
    const entry = join(root, "extension.ts");
    writeFileSync(entry, `export default function (pi) { pi.registerCommand("hello", { handler: () => {} }); }`);
    let commandPublications = 0;
    const runtime = new DesktopAgentRuntime({
      host: {
        call: async (method: string) => {
          if (method === "extensions.commands.publish") commandPublications += 1;
          return {};
        },
        onNotification: () => () => {},
      } as never,
      sessionId: "hooks-load-race",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [{ id: entry, entry, label: "Lifecycle", root, source: "plugin" }],
      onEvent: () => {},
    });

    try {
      await Promise.all([runtime.loadTrustedExtensions(), runtime.loadTrustedExtensions()]);
      expect(commandPublications).toBe(1);
      expect(runtime.getTrustedExtensionReports()).toMatchObject([
        { extensionId: entry, state: "loaded", commandNames: ["hello"] },
      ]);
    } finally {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gives extensions the session scratch as cwd in a temporary session (#1459)", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-hooks-cwd-scratch-"));
    // Scratch is created lazily (D114): it does not exist before the first use.
    const scratchDir = join(root, "data", "scratch", "cwd-probe");
    try {
      const seen = await probeExtensionCwd({ scratchDir, root });
      expect(existsSync(scratchDir)).toBe(true);
      expect(seen.cwd).toBe(scratchDir);
      expect(seen.getCwd).toBe(scratchDir);
      expect(realpathSync(seen.exec)).toBe(realpathSync(scratchDir));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the project root as extension cwd in a project session", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-hooks-cwd-project-"));
    const scratchDir = join(root, "data", "scratch", "cwd-probe");
    try {
      const seen = await probeExtensionCwd({ projectPath: root, scratchDir, root });
      expect(seen.cwd).toBe(root);
      expect(seen.getCwd).toBe(root);
      expect(realpathSync(seen.exec)).toBe(realpathSync(root));
      expect(existsSync(scratchDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not apply a session rename locally after its invocation is cancelled", async () => {
    const rename = deferred<Record<string, never>>();
    const runtime = new DesktopAgentRuntime({
      host: {
        call: async (method: string) => method === "session.rename" ? rename.promise : {},
        onNotification: () => () => {},
      } as never,
      sessionId: "hooks-test",
      mode: "agent",
      thinkingLevel: "off",
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      onEvent: () => {},
    });
    const bridge = (runtime as unknown as {
      createExtensionBridge(): { setSessionName(name: string, signal?: AbortSignal): Promise<void> };
      extensionSessionName?: string;
    }).createExtensionBridge();
    const operation = new AbortController();
    const pending = bridge.setSessionName("stale", operation.signal);
    operation.abort();
    rename.resolve({});
    await pending;
    expect((runtime as unknown as { extensionSessionName?: string }).extensionSessionName).toBeUndefined();
    await runtime.dispose();
  });

  it.each([
    { action: "abort", event: "before_agent_start" },
    { action: "dispose", event: "before_agent_start" },
    { action: "abort", event: "before_provider_headers" },
    { action: "dispose", event: "before_provider_headers" },
  ] as const)("$action during $event prevents a provider request", async ({ action, event }) => {
    const root = mkdtempSync(join(tmpdir(), "pi-hooks-lifecycle-"));
    const entered = deferred<void>();
    const answer = deferred<{ kind: "confirm"; value: boolean }>();
    let requests = 0;
    let wait = true;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        `data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: { role: "assistant", content: "Recovered" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
        "data: [DONE]",
      ].join("\n\n") + "\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const entry = join(root, "extension.ts");
    writeFileSync(entry, `export default function (pi) {
      pi.on("${event}", async (_event, ctx) => {
        await ctx.ui.confirm("Check", "Continue?");
        return { systemPrompt: "Late prompt" };
      });
    }`);
    const events: AgentEventEnvelope[] = [];
    const runtime = new DesktopAgentRuntime({
      host: {
        call: async (method: string) => {
          if (method === "extensions.ui.request") {
            entered.resolve();
            return wait ? answer.promise : { kind: "confirm", value: true };
          }
          return {};
        },
        onNotification: () => () => {},
      } as never,
      sessionId: "hooks-test",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [{ id: entry, entry, label: "Lifecycle", root, source: "plugin" }],
      onEvent: (event) => events.push(event),
    });
    try {
      await runtime.loadTrustedExtensions();
      const prompting = runtime.prompt("First");
      const rejected = expect(prompting).rejects.toMatchObject({ name: "AbortError" });
      await entered.promise;
      await runtime[action]();
      await rejected;
      expect(requests).toBe(0);
      answer.resolve({ kind: "confirm", value: true });
      if (action === "abort") {
        wait = false;
        await runtime.prompt("Try again");
        expect(requests).toBe(1);
        expect(JSON.stringify(events)).toContain("Recovered");
      }
    } finally {
      answer.resolve({ kind: "confirm", value: true });
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("retains local extension loading but rejects implicit workspace exec for a remote root", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-remote-extension-"));
  const key = `__remoteExtension_${Math.random().toString(36).slice(2)}`;
  const entry = join(root, "extension.ts");
  writeFileSync(entry, `export default function (pi) {
    pi.registerCommand("probe", { handler: async (_args, ctx) => {
      let errorCode;
      try { await pi.exec(process.execPath, ["-e", "process.stdout.write('wrong-machine')"]); }
      catch (error) { errorCode = error.errorCode; }
      const local = await pi.exec(process.execPath, ["-e", "process.stdout.write('local-model-helper')"], { cwd: ${JSON.stringify(root)} });
      globalThis[${JSON.stringify(key)}] = { cwd: ctx.cwd, errorCode, helper: local.stdout };
    } });
  }`);
  const runtime = new DesktopAgentRuntime({
    host: { call: async () => ({}), onNotification: () => () => {} } as never,
    sessionId: "remote-extension", remoteWorkspace: { hostKey: "ssh", path: "/remote/workspace" },
    mode: "agent", thinkingLevel: "off",
    provider: { id: "local-model", name: "Local", apiKey: "", authKind: "none", baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    trustedExtensions: [{ id: entry, entry, label: "Local model helper", root, source: "plugin" }],
    onEvent: () => {},
  });
  try {
    await runtime.loadTrustedExtensions();
    expect(runtime.getTrustedExtensionReports()).toMatchObject([{ state: "loaded" }]);
    expect(await runtime.runTrustedExtensionCommand("probe", "")).toEqual({ handled: true });
    expect((globalThis as Record<string, unknown>)[key]).toEqual({ cwd: "/remote/workspace", errorCode: "CAPABILITY_UNAVAILABLE", helper: "local-model-helper" });
  } finally {
    await runtime.dispose(); delete (globalThis as Record<string, unknown>)[key]; rmSync(root, { recursive: true, force: true });
  }
});

it("correlates provider request and response hooks with a local contextRequestId and exposes autoCompactAt", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-request-id-"));
  const entry = join(root, "telemetry.mjs");
  const slowFirstResponse = deferred<void>();
  const key = `__piProviderHookProbe_${Math.random().toString(36).slice(2)}`;
  const observed: {
    requests: Array<{ handler: number; id: unknown; step: unknown }>;
    responses: Array<{ id: unknown; tag: unknown }>;
    usages: unknown[];
  } = { requests: [], responses: [], usages: [] };
  (globalThis as Record<string, unknown>)[key] = { observed, waitFirst: () => slowFirstResponse.promise };
  writeFileSync(entry, `export default function (pi) {
    const probe = globalThis[${JSON.stringify(key)}];
    pi.on("before_provider_request", async (event) => {
      probe.observed.requests.push({ handler: 1, id: event.contextRequestId, step: event.payload.step });
      return { ...event.payload, chain: ["h1"] };
    });
    pi.on("before_provider_request", async (event) => {
      probe.observed.requests.push({ handler: 2, id: event.contextRequestId, step: event.payload.step });
      return { ...event.payload, chain: [...event.payload.chain, "h2"] };
    });
    pi.on("after_provider_response", async (event) => {
      if (event.response?.tag === "first") await probe.waitFirst();
      probe.observed.responses.push({ id: event.contextRequestId, tag: event.response?.tag });
    });
    pi.registerCommand("usage", { handler: (_args, ctx) => {
      probe.observed.usages.push(ctx.getContextUsage());
    } });
  }`);
  const runtime = new DesktopAgentRuntime({
    host: { call: async () => ({}), onNotification: () => () => {} } as never,
    sessionId: "context-request-id",
    projectPath: root,
    mode: "agent",
    thinkingLevel: "off",
    provider: {
      id: "gateway",
      name: "Local Gateway",
      apiKey: "",
      authKind: "none",
      baseUrl: "http://127.0.0.1:1/v1",
      modelId: "gateway/coder-max",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
      modelConfig: {
        source: "generic",
        name: "gateway/coder-max",
        baseUrl: "http://127.0.0.1:1/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_000,
      },
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    trustedExtensions: [{ id: entry, entry, label: "Telemetry", root, source: "plugin" }],
    onEvent: () => {},
  });
  try {
    await runtime.loadTrustedExtensions();
    const rt = runtime as any;
    const notePayloadReplacement = vi.fn();
    const first = rt.withExtensionProviderHooks({}, rt.model, rt.provider, notePayloadReplacement, () => 0);
    const second = rt.withExtensionProviderHooks({}, rt.model, rt.provider, notePayloadReplacement, () => 0);
    const firstPayload = await first.onPayload({ step: "one" }, rt.model);
    const secondPayload = await second.onPayload({ step: "two" }, rt.model);
    expect(firstPayload).toEqual({ step: "one", chain: ["h1", "h2"] });
    expect(secondPayload).toEqual({ step: "two", chain: ["h1", "h2"] });
    expect(notePayloadReplacement).toHaveBeenCalledTimes(2);
    expect("contextRequestId" in firstPayload).toBe(false);

    await first.onResponse({ tag: "first" }, rt.model);
    await second.onResponse({ tag: "second" }, rt.model);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(observed.responses).toEqual([{ id: 2, tag: "second" }]);
    slowFirstResponse.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(observed.requests).toEqual([
      { handler: 1, id: 1, step: "one" },
      { handler: 2, id: 1, step: "one" },
      { handler: 1, id: 2, step: "two" },
      { handler: 2, id: 2, step: "two" },
    ]);
    expect(observed.responses).toEqual([
      { id: 2, tag: "second" },
      { id: 1, tag: "first" },
    ]);

    await runtime.runTrustedExtensionCommand("usage", "");
    rt.compactionEnabled = false;
    await runtime.runTrustedExtensionCommand("usage", "");
    expect(observed.usages).toMatchObject([
      { contextWindow: 111_616, autoCompactAt: 100_454 },
      { contextWindow: 111_616, autoCompactAt: null },
    ]);
  } finally {
    await runtime.dispose();
    delete (globalThis as Record<string, unknown>)[key];
    rmSync(root, { recursive: true, force: true });
  }
});
