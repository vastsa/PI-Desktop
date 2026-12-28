import { mkdir } from "node:fs/promises";

import { AgentHost, type ApprovalPort } from "@pi-desktop/agent-host";
import {
  AgentSidecar,
  HostProcess,
  PlanExecutionDispatcher,
  RuntimeService,
  RuntimeSupervisor,
  createAsyncContinuationServices,
  createHeadlessRequests,
  subagentBatchKey,
  createHeadlessLaunchResolver,
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
} from "@pi-desktop/host-runtime";
import { DeviceTokenAuthenticator, RacpServer, bindRacpWebSocket, type RacpHostOperations, type WsBinding } from "@pi-desktop/racp";
import { APP_VERSION, type AgentEventEnvelope } from "@pi-desktop/shared";

import type { PiHostConfig } from "./config.js";
import { FileCredentialStore, loadOrCreateHostId } from "./credentials.js";
import { createHostOperations } from "./host-operations.js";
import { createLogger, type HostLogger } from "./logger.js";
import { TerminalService, loadPty } from "./terminal.js";
import { prepareAdminDirectory, startAdminSocket } from "./admin-socket.js";

export type PiHostApp = {
  hostId: string;
  address: { host: string; port: number };
  agentHost: AgentHost;
  runtime: RuntimeService;
  authenticator: DeviceTokenAuthenticator;
  server: RacpServer;
  log: HostLogger;
  /** Mint a single-use pairing token for the bootstrap channel. */
  issuePairingToken(lifetimeMs: number): Promise<{ token: string; expiresAt: string }>;
  stop(): Promise<void>;
};

const APPROVAL_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Compose the headless Host: host-core and the sidecar under the shared
 * supervisor, the runtime service as the module's runtime port, the Agent
 * Host module, and the RACP server on loopback. Everything the desktop
 * would own for a local session — transcript, queue, approvals, tools,
 * workspace — lives here on this machine.
 */
export async function startPiHost(config: PiHostConfig, options: { log?: HostLogger } = {}): Promise<PiHostApp> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await prepareAdminDirectory(config.dataDir);
  const log = options.log ?? createLogger({ dataDir: config.dataDir, minLevel: config.logLevel });
  const hostId = await loadOrCreateHostId(config.dataDir);
  const store = new FileCredentialStore(config.dataDir);
  const authenticator = new DeviceTokenAuthenticator(store);

  const state: { host: HostProcess | null; sidecar: AgentSidecar | null; stopping: boolean } = { host: null, sidecar: null, stopping: false };
  const getHost = () => state.host;
  const getSidecar = () => state.sidecar;

  const launch = createHeadlessLaunchResolver({ getHost, dataDir: config.dataDir, log: (level, message, data) => log(level, message, data) });
  const requests = createHeadlessRequests({
    read: async id => {
      const sources = await services.pendingSources(id);
      // The lifecycle also polls while waiting. Recover a missed change
      // notification without attaching another per-client scan loop.
      if (sources.bash.size || sources.delegates.size) wake();
      return sources;
    },
    busy: id => runtime.isBusy(id),
    kick: id => agentHost.kick(id),
    log: error => log("warn", "background settlement failed", { error: String(error) }),
  });
  const runtime: RuntimeService = new RuntimeService({
    getHost, getSidecar, launch, log, requests,
    authorizeContinuation: subject => store.canContinue(subject),
  });

  const approvals: ApprovalPort = {
    async resolveTool(requestId, decision) {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      await host.call("permissions.resolve", { requestId, decision });
    },
    async resolveContract(input) {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      const pending = await host.call<{ plans?: Array<{ id: string; turnId?: string; toolCallId?: string }> }>("plans.pending", { sessionId: input.sessionId });
      const proposal = (pending.plans ?? []).find((candidate) => candidate.id === input.proposalId);
      if (!proposal) throw Object.assign(new Error(`proposal ${input.proposalId} is not pending`), { errorCode: "NOT_FOUND" });
      const result = await host.call("plans.resolve", {
        proposalId: input.proposalId,
        sessionId: input.sessionId,
        turnId: proposal.turnId ?? "",
        toolCallId: proposal.toolCallId ?? "",
        action: input.action,
        ...(input.version !== undefined ? { version: input.version } : {}),
        ...(input.permissionMode ? { targetPermissionMode: input.permissionMode } : {}),
      });
      if (input.action === "approve") void plans.dispatchExecutionForProposal(input.proposalId);
      return void result;
    },
    listPendingTools: (sessionId) => listPendingToolRequests(getHost, sessionId),
  };
  const agentHost = new AgentHost({
    runtime,
    sessions: createHostSessionPort(getHost),
    approvals,
    queueStore: createHostQueueStore(getHost),
    hasPendingTranscriptMessage: async (sessionId, messageId) =>
      runtime.hasPendingTranscriptMessage(sessionId, messageId),
    localApprovalLifetimeMs: APPROVAL_REQUEST_TIMEOUT_MS,
  });
  const plans = new PlanExecutionDispatcher({ getHost, getSidecar, launch, runtime, log });

  const services = createAsyncContinuationServices({
    acquireSessionOperation: id => runtime.acquireSessionOperation(id),
    getHost, getSidecar, isQuitting: () => state.stopping,
    log: (message, error) => log("warn", message, { error: String(error) }),
    onCircuitBreakerTripped: sessionId => log("warn", "background continuation paused", { sessionId }),
    onDeliveryFailed: requests.failed,
    onSessionDrained: id => void requests.reconcile(id),
    start: async (id, origin) => {
      if (!getHost() || !getSidecar() || runtime.isBusy(id)) {
        throw Object.assign(new Error("Runtime busy"), { errorCode: "AGENT_BUSY" });
      }
      return agentHost.startBackgroundContinuation(requests.principal(id, origin), id, origin,
        origin.kind === "subagent" ? subagentBatchKey(id, origin.ids) : undefined);
    },
  });
  const { backgroundContinuations, subagentContinuations } = services;
  const wake = () => { backgroundContinuations.wake(); subagentContinuations.wake(); };

  runtime.onEvent((envelope: AgentEventEnvelope) => {
    backgroundContinuations.observe(envelope);
    if (envelope.event.type === "message_end" && envelope.event.message.role === "user") {
      services.circuitBreaker.recordUserPrompt(envelope.sessionId);
    }
    // The pipeline emits before persistence. Only the durable finalizer can
    // release AgentHost occupancy and its queue.
    if (!requests.defer(envelope)) agentHost.ingest(envelope);
  });
  runtime.onSteeringPersistence((sessionId, messageId, persisted) => {
    if (!persisted) {
      void agentHost.failPromotedDeliveryPersistence(sessionId, messageId);
      return;
    }
    void agentHost.retryPendingQueueAttachment(sessionId).catch((error: unknown) => {
      log("warn", "queue attachment after steering persistence failed", { sessionId, error: String(error) });
    });
  });
  runtime.onTurnEnded(info => {
    void requests.finish(info).then(terminal => {
      if (state.stopping) return;
      const status = !info.settled || info.reason === "aborted" ? "interrupted" : info.reason === "error" ? "failed" : "completed";
      let ingested = false;
      if (terminal && info.settled && (terminal.event.type === "error" || info.reason !== "error")) {
        try {
          agentHost.ingest(terminal, { interrupted: status === "interrupted" });
          ingested = true;
        } catch (error) {
          // Deferred terminals run outside RuntimeService.emit. Release only
          // the still-active turn using its already persisted outcome.
          log("warn", "terminal event ingest failed", {
            sessionId: info.sessionId, turnId: info.turnId, type: terminal.event.type, error: String(error),
          });
        }
      }
      if (!ingested) agentHost.endTurn(info.sessionId, info.turnId, status, info.errorCode ? {
        error: { code: info.errorCode, message: info.errorCode, retriable: false, traceId: "" },
      } : {});
      agentHost.kick(info.sessionId);
      wake();
    }).catch(error => log("error", "request settlement failed", { sessionId: info.sessionId, error: String(error) }));
  });

  const startHost = async () => {
    const host = new HostProcess({ binaryPath: config.hostCoreBinary, dataDir: config.dataDir, onStderr: log.child("host") });
    host.onExit(({ intentional }) => {
      if (state.host !== host) return;
      state.host = null;
      if (intentional || state.stopping) return;
      requests.lost("host");
      log("error", "host-core exited unexpectedly");
      void supervisor.superviseRestart("host");
    });
    // The transport can accept writes before the RPC handshake. Keep the
    // replacement private until it can serve authenticated session reads.
    try {
      await host.handshake();
      await host.call("session.recoverInflightMessages").catch((error: unknown) => log("warn", "in-flight recovery failed", { error: String(error) }));
      if (state.stopping || !host.isAvailable()) throw new Error("Host stopped during startup");
    } catch (error) {
      await host.dispose();
      throw error;
    }
    state.host = host;
    runtime.attachHost(host);
    host.onNotification(method => {
      if (getHost() === host && method === "backgroundTasks.changed") backgroundContinuations.wake();
    });
    wake();
    state.sidecar?.setHost(host);
    log("info", "host-core handshake ok", { generation: host.generation });
  };
  const startSidecar = async () => {
    const sidecar = new AgentSidecar({
      launch: { command: config.nodeBinary, args: [config.sidecarEntry], env: { ...process.env, PI_DESKTOP_DATA_DIR: config.dataDir } },
      onStderr: log.child("agent"),
    });
    // Runtime must observe the exit before the supervisor drops its identity.
    runtime.attachSidecar(sidecar);
    sidecar.onNotification((method, params) => {
      if (getSidecar() !== sidecar) return;
      if (method === "agent.event") subagentContinuations.observe(sidecar, params as AgentEventEnvelope);
      if (method === "subagent.lifecycle") subagentContinuations.lifecycle(sidecar, params);
      if (method === "subagent.statusChanged") subagentContinuations.status(sidecar, params);
      if (method === "subagent.deliveriesReady") subagentContinuations.wake();
    });
    sidecar.onExit(({ intentional, code, signal, stderrTail }) => {
      if (state.sidecar !== sidecar) return;
      state.sidecar = null;
      if (intentional || state.stopping) return;
      requests.lost("sidecar");
      void subagentContinuations.exited(sidecar, code != null || signal != null);
      log("error", "agent sidecar exited unexpectedly", { exitCode: code, signal, stderrTail });
      void supervisor.superviseRestart("sidecar");
    });
    sidecar.setProjectInstructionResolver(async ({ projectPath, path }) => {
      const { loadInstructionChain } = await import("@pi-desktop/agent-runtime");
      return loadInstructionChain(projectPath, path);
    });
    sidecar.setLocalTool("Skill", async ({ args, sessionId }) => {
      const id = String((args as { id?: unknown })?.id ?? "").trim();
      const host = getHost();
      if (!id || !host) return { ok: false, isError: true, content: "Skill: `id` is required." };
      const session = await host.call<{ session?: { projectPath?: string } | null }>("session.get", { id: sessionId, messageLimit: 1 }).catch(() => null);
      const result = await host.call<{ skill: { id: string; name: string } | null; body: string | null }>("skills.read", { id, projectPath: session?.session?.projectPath ?? null }).catch(() => null);
      if (!result?.skill || typeof result.body !== "string") return { ok: false, isError: true, content: `Skill: "${id}" is not available on this Host.` };
      return { ok: true, content: `# Skill: ${result.skill.name} (${result.skill.id})\n\n${result.body}` };
    });
    sidecar.setTrustedExtensionBridge({
      publishCommands: () => undefined,
      publishDiagnostics: () => undefined,
      requestUi: async () => {
        throw new Error("extension UI is not available on a headless host");
      },
      configureModel: async () => {
        throw new Error("extension model configuration is not available on a headless host");
      },
      queuePush: async (params) =>
        agentHost.startTurn({ subject: "extension", roles: ["controller"] }, {
          sessionId: String(params.sessionId ?? ""),
          admission: "queue",
          input: { text: String(params.content ?? "") },
          context: { requestId: `ext-${Date.now().toString(36)}`, ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}) },
        }),
      queuePrioritize: async (params) => agentHost.prioritizeTurn({ subject: "extension", roles: ["controller"] }, String(params.id ?? "")),
    });
    const initialHost = state.host;
    if (initialHost) sidecar.setHost(initialHost);
    try {
      await sidecar.call("sidecar.configure", { hostBinary: config.hostCoreBinary, dataDir: config.dataDir });
      if (state.stopping) throw new Error("Host stopped during sidecar startup");
      if (state.host && state.host !== initialHost) sidecar.setHost(state.host);
    } catch (error) {
      await sidecar.dispose();
      throw error;
    }
    state.sidecar = sidecar;
    requests.sidecarReady();
    wake();
    log("info", "agent sidecar configured");
  };
  const supervisor = new RuntimeSupervisor({
    start: { host: startHost, sidecar: startSidecar },
    afterRestart: () => plans.drainApprovedPlanExecutions(),
    isReady: kind => state[kind] !== null,
    isShuttingDown: () => state.stopping,
    onEvent: (event) => {
      if (event.phase === "fatal") {
        requests.lost(event.kind, true);
        log("error", `${event.kind} restart gave up`, { reason: event.reason, error: event.error ? String(event.error) : undefined });
      } else if (event.phase === "restarted") log("warn", `${event.kind} restarted after crash`, { attempt: event.attempt });
      else if (event.phase === "restart_failed") log("error", `${event.kind} restart failed`, { attempt: event.attempt, error: String(event.error) });
    },
  });

  // Claim the owner-only channel before spawning the sole SQLite writer.
  let liveAddress: WsBinding["address"] | undefined;
  const admin = process.platform === "win32" ? undefined : await startAdminSocket({
    dataDir: config.dataDir, getHost, log,
    async issuePairing() {
      if (!liveAddress || state.stopping || !getHost()) throw new Error("Host is unavailable");
      return {
        ready: { hostId, host: liveAddress.host, port: liveAddress.port, version: APP_VERSION, pairingProtocol: 1 },
        pairing: await authenticator.issuePairingToken(config.pairingLifetimeMs),
      };
    },
  });
  try {
    await startHost();
    await startSidecar();
    await agentHost.start();
    await plans.drainApprovedPlanExecutions().catch((error: unknown) => log("warn", "queued approved plan drain failed", { error: String(error) }));
  } catch (error) {
    state.stopping = true;
    services.dispose();
    requests.dispose();
    await admin?.close();
    plans.dispose();
    await state.sidecar?.dispose();
    await runtime.dispose();
    agentHost.dispose();
    await state.host?.dispose();
    throw error;
  }

  const pty = loadPty();
  const terminal = pty
    ? new TerminalService({
        pty,
        log,
        sessionRoot: async (sessionId) => {
          const host = getHost();
          if (!host) throw new Error("host unavailable");
          const result = await host.call<{ session?: { projectPath?: string } | null }>("session.get", { id: sessionId, messageLimit: 1 });
          const root = result.session?.projectPath?.trim();
          if (!root) throw Object.assign(new Error("the session has no project root"), { errorCode: "CONFLICT" });
          return root;
        },
      })
    : undefined;
  if (!pty) log("warn", "node-pty is not installed; terminals are disabled");

  const operations: RacpHostOperations = {
    ...createHostOperations({
      getHost,
      runtime: {
        isBusy: id => runtime.isBusy(id) || requests.waiting(id),
        compact: runtime.compact.bind(runtime),
      },
      browseRoot: config.browseRoot,
      dataDir: config.dataDir,
      disposeSession: async (sessionId) => {
        const sidecar = getSidecar();
        if (sidecar) {
          sidecar.clearProjectInstructionRoot(sessionId);
          await sidecar.call("agent.disposeSession", { sessionId }).catch(() => undefined);
        }
        subagentContinuations.cancel(sessionId);
        requests.forget(sessionId);
        agentHost.forgetSession(sessionId);
      },
      revokeDevice: (deviceId) => store.revokeDevice(deviceId, new Date().toISOString()),
    }),
    ...(terminal ? { terminal } : {}),
  };
  const server = new RacpServer({ agentHost, operations, authenticator, hostId, serverVersion: APP_VERSION, log });
  let binding: WsBinding;
  try {
    binding = await bindRacpWebSocket({ server: server, authenticator, host: config.host, port: config.port, log });
    liveAddress = binding.address;
  } catch (error) {
    state.stopping = true;
    services.dispose();
    requests.dispose();
    await admin?.close();
    server.close();
    await terminal?.closeAll();
    plans.dispose();
    await state.sidecar?.dispose();
    await runtime.dispose();
    agentHost.dispose();
    await state.host?.dispose();
    throw error;
  }
  log("info", "pi-host ready", { hostId, host: binding.address.host, port: binding.address.port, version: APP_VERSION, terminal: Boolean(terminal) });

  return {
    hostId,
    address: binding.address,
    agentHost,
    runtime,
    authenticator,
    server,
    log,
    issuePairingToken: (lifetimeMs) => authenticator.issuePairingToken(lifetimeMs),
    async stop() {
      if (state.stopping) return;
      state.stopping = true;
      services.dispose();
      requests.dispose();
      log("info", "pi-host stopping");
      await admin?.close();
      server.close();
      await binding.close();
      await terminal?.closeAll();
      plans.dispose();
      await state.sidecar?.dispose();
      await runtime.dispose();
      agentHost.dispose();
      await state.host?.dispose();
      state.sidecar = null;
      state.host = null;
    },
  };
}
