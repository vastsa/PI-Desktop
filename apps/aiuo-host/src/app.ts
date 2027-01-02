import { mkdir } from "node:fs/promises";
import { networkInterfaces } from "node:os";

import { AgentHost, RacpError, type ApprovalPort } from "@pi-desktop/agent-host";
import { lookupBuiltinModelConfig } from "@pi-desktop/agent-runtime";
import {
  AgentSidecar,
  AttachmentUploads,
  HostProcess,
  PlanExecutionDispatcher,
  RuntimeService,
  RuntimeSupervisor,
  createHeadlessLaunchResolver,
  createHostQueueStore,
  createHostSessionPort,
  listPendingToolRequests,
  readAttachmentBlob,
} from "@pi-desktop/host-runtime";
import { DeviceTokenAuthenticator, RacpServer, base64urlnopad, bindRacpWebSocket, formatPairingUri, isLoopbackAddress, type RacpCatalogAccess, type RacpHostOperations, type WsBinding } from "@pi-desktop/racp";
import { APP_VERSION, RACP_DEFAULT_LIMITS, RACP_WS_PATH, publicRacpEndpoint, type AgentEventEnvelope } from "@pi-desktop/shared";

import type { AiuoHostConfig } from "./config.js";
import { FileCredentialStore, loadOrCreateHostId, loadOrCreateHostKey } from "./credentials.js";
import { createHostOperations, hostError } from "./host-operations.js";
import { createLogger, type HostLogger } from "./logger.js";
import { TerminalService, loadPty } from "./terminal.js";
import { createAiuoHostAdmin } from "./admin-operations.js";
import { prepareAdminDirectory, startAdminSocket } from "./admin-socket.js";
import { createAiuoHostCatalog } from "./catalog.js";
import { createFileOrganization } from "./organization.js";

export type AiuoHostApp = {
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

/** Addresses another machine can try. Public HTTPS comes first; a wildcard bind lists this machine's own. */
export function pairingEndpoints({ host, port }: { host: string; port: number }, publicUrl?: string): string[] {
  const local = isLoopbackAddress(host)
    ? []
    : (host !== "0.0.0.0" && host !== "::" ? [host]
      : Object.values(networkInterfaces())
          .flatMap((entries) => entries ?? [])
          .filter((entry) => !entry.internal && (
            host === "::"
              ? entry.family === "IPv4" || (entry.family === "IPv6" && !entry.address.toLowerCase().startsWith("fe80:"))
              : entry.family === "IPv4"
          ))
          .map(({ address }) => address))
      .map((address) => `ws://${address.includes(":") ? `[${address}]` : address}:${port}${RACP_WS_PATH}`);
  if (!publicUrl) return local;
  const primary = publicRacpEndpoint(publicUrl);
  return [primary, ...local.filter((endpoint) => endpoint !== primary)];
}

function wireCatalog(catalog: RacpCatalogAccess): RacpCatalogAccess {
  return Object.fromEntries(
    Object.entries(catalog).map(([name, run]) => [
      name,
      (...args: Parameters<typeof run>) =>
        (run as (...input: typeof args) => Promise<unknown>)(...args).catch(hostError),
    ]),
  ) as RacpCatalogAccess;
}

/**
 * Compose the headless Host: host-core and the sidecar under the shared
 * supervisor, the runtime service as the module's runtime port, the Agent
 * Host module, and the RACP server on loopback. Everything the desktop
 * would own for a local session — transcript, queue, approvals, tools,
 * workspace — lives here on this machine.
 */
export async function startAiuoHost(config: AiuoHostConfig, options: { log?: HostLogger } = {}): Promise<AiuoHostApp> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await prepareAdminDirectory(config.dataDir);
  const log = options.log ?? createLogger({ dataDir: config.dataDir, minLevel: config.logLevel });
  const hostId = await loadOrCreateHostId(config.dataDir);
  const store = new FileCredentialStore(config.dataDir);
  const authenticator = new DeviceTokenAuthenticator(store);
  const direct = !isLoopbackAddress(config.host) || config.publicUrl
    ? { hostId, key: await loadOrCreateHostKey(config.dataDir) }
    : undefined;

  const state: { host: HostProcess | null; sidecar: AgentSidecar | null; stopping: boolean } = { host: null, sidecar: null, stopping: false };
  const getHost = () => state.host;
  const getSidecar = () => state.sidecar;

  const launch = createHeadlessLaunchResolver({
    getHost,
    dataDir: config.dataDir,
    catalog: { modelConfig: lookupBuiltinModelConfig },
    log: (level, message, data) => log(level, message, data),
  });
  const runtime = new RuntimeService({ getHost, getSidecar, launch, log, dataDir: config.dataDir });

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
  const changed = (topic: string) => { agentHost.hub.publish({ scope: "host", kind: "host.changed", revision: 0, payload: { topic } }); };
  const catalog = createAiuoHostCatalog({
    getHost, agentHost, runtime, launch, organization: createFileOrganization(config.dataDir),
    changed: (sessionId) => changed(sessionId ? "session" : "project"),
    log: (level, message) => log(level, message),
  });
  const plans = new PlanExecutionDispatcher({ getHost, getSidecar, launch, runtime, log });

  // Every runtime event feeds the module; a settled turn closes it there too.
  const abortingSessions = new Set<string>();
  runtime.onEvent((envelope: AgentEventEnvelope) => {
    const interrupted = envelope.event.type === "agent_end" && abortingSessions.has(envelope.sessionId);
    if (envelope.event.type === "agent_end" || envelope.event.type === "error") abortingSessions.delete(envelope.sessionId);
    catalog.ingest(envelope);
    try {
      agentHost.ingest(envelope, { interrupted });
    } catch (error) {
      log("warn", "agent host ingest failed", { sessionId: envelope.sessionId, type: envelope.event.type, error: String(error) });
    }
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
  runtime.onTurnEnded((info) => {
    abortingSessions.delete(info.sessionId);
    const status = info.reason === "aborted" ? "interrupted" : info.reason === "error" ? "failed" : "completed";
    try {
      agentHost.endTurn(info.sessionId, info.turnId, status, info.errorCode ? { error: { code: info.errorCode, message: info.errorCode, retriable: false, traceId: "" } } : {});
      agentHost.kick(info.sessionId);
    } catch (error) {
      log("warn", "agent host end turn failed", { sessionId: info.sessionId, turnId: info.turnId, error: String(error) });
    }
  });
  const originalAbort = runtime.abort.bind(runtime);
  runtime.abort = async (sessionId, turnId) => {
    abortingSessions.add(sessionId);
    try {
      await originalAbort(sessionId, turnId);
    } catch (error) {
      abortingSessions.delete(sessionId);
      throw error;
    }
  };

  const startHost = async () => {
    const host = new HostProcess({ binaryPath: config.hostCoreBinary, dataDir: config.dataDir, onStderr: log.child("host") });
    host.onExit(({ intentional }) => {
      if (state.host !== host) return;
      state.host = null;
      if (intentional || state.stopping) return;
      log("error", "host-core exited unexpectedly");
      void supervisor.superviseRestart("host");
    });
    state.host = host;
    try {
      await host.handshake();
      await host.call("session.recoverInflightMessages").catch((error: unknown) => log("warn", "in-flight recovery failed", { error: String(error) }));
    } catch (error) {
      if (state.host === host) state.host = null;
      await host.dispose();
      throw error;
    }
    runtime.attachHost(host);
    state.sidecar?.setHost(host);
    log("info", "host-core handshake ok", { generation: host.generation });
  };
  const startSidecar = async () => {
    const sidecar = new AgentSidecar({
      launch: { command: config.nodeBinary, args: [config.sidecarEntry], env: { ...process.env, PI_DESKTOP_DATA_DIR: config.dataDir } },
      onStderr: log.child("agent"),
    });
    sidecar.onExit(({ intentional, code, signal, stderrTail }) => {
      if (state.sidecar !== sidecar) return;
      state.sidecar = null;
      if (intentional || state.stopping) return;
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
    state.sidecar = sidecar;
    runtime.attachSidecar(sidecar);
    if (state.host) sidecar.setHost(state.host);
    await sidecar.call("sidecar.configure", { hostBinary: config.hostCoreBinary, dataDir: config.dataDir });
    log("info", "agent sidecar configured");
  };
  const supervisor = new RuntimeSupervisor({
    start: { host: startHost, sidecar: startSidecar },
    afterRestart: () => plans.drainApprovedPlanExecutions(),
    isShuttingDown: () => state.stopping,
    onEvent: (event) => {
      if (event.phase === "fatal") log("error", `${event.kind} restart gave up`, { reason: event.reason, error: event.error ? String(event.error) : undefined });
      else if (event.phase === "restarted") log("warn", `${event.kind} restarted after crash`, { attempt: event.attempt });
      else if (event.phase === "restart_failed") log("error", `${event.kind} restart failed`, { attempt: event.attempt, error: String(event.error) });
    },
  });

  // Claim the owner-only channel before spawning the sole SQLite writer.
  let liveAddress: WsBinding["address"] | undefined;
  const admin = process.platform === "win32" ? undefined : await startAdminSocket({
    dataDir: config.dataDir, getHost, log,
    async issuePairing() {
      if (!liveAddress || state.stopping || !getHost()) throw new Error("Host is unavailable");
      const pairing = await authenticator.issuePairingToken(config.pairingLifetimeMs);
      return {
        ready: { hostId, host: liveAddress.host, port: liveAddress.port, version: APP_VERSION, pairingProtocol: 1 },
        pairing,
        ...(direct ? { uri: formatPairingUri({
          endpoints: pairingEndpoints(liveAddress, config.publicUrl), hostId, hostPublicKey: base64urlnopad.encode(direct.key.publicKey),
          pairingToken: pairing.token, expiresAt: pairing.expiresAt,
        }) } : {}),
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

  const uploads = new AttachmentUploads({ dataDir: config.dataDir, limits: { maxBytes: RACP_DEFAULT_LIMITS.maxAttachmentBytes } });
  const operations: RacpHostOperations = {
    attachments: {
      create: (input, owner) => uploads.create(input, owner),
      append: (id, offset, bytes, owner) => uploads.append(id, offset, bytes, owner),
      complete: (id, owner) => uploads.complete(id, owner),
      resolve: (ids, sessionId, owner) => uploads.resolve(ids, sessionId, owner),
      retain: (ids) => uploads.retain(ids),
      readBlob: (ref, offset, length) => readAttachmentBlob(config.dataDir, ref, offset, length),
    },
    ...createHostOperations({
      getHost,
      runtime,
      browseRoot: config.browseRoot,
      dataDir: config.dataDir,
      projectPath: catalog.projectPath,
      disposeSession: async (sessionId) => {
        await terminal?.closeSession(sessionId);
        const sidecar = getSidecar();
        if (sidecar) {
          sidecar.clearProjectInstructionRoot(sessionId);
          await sidecar.call("agent.disposeSession", { sessionId }).catch(() => undefined);
        }
        agentHost.forgetSession(sessionId);
      },
      revokeDevice: (deviceId) => store.revokeDevice(deviceId, new Date().toISOString()),
    }),
    catalog: wireCatalog(catalog.catalog),
    admitTurn: (sessionId) => catalog.admitTurn(sessionId).catch(hostError),
    admin: createAiuoHostAdmin({
      getHost,
      agentHost,
      changed,
      browseRoot: config.browseRoot,
      dataDir: config.dataDir,
      currentVersion: APP_VERSION,
      projectPath: catalog.projectPath,
      log: (level, message, data) => log(level, message, data),
    }),
    devices: {
      list: async () => (await store.listDevices()).filter(({ revokedAt }) => !revokedAt).map(({ deviceId, label, roles, lastSeenAt, createdAt }) =>
        ({ id: deviceId, label, kind: "app" as const, roles, lastSeenAt: lastSeenAt ?? createdAt })),
      async setRoles(deviceId, roles) {
        if (!(await store.setRoles(deviceId, roles))) throw new RacpError("NOT_FOUND", `device ${deviceId} is unknown`);
      },
    },
    ...(terminal ? { terminal } : {}),
  };
  const server = new RacpServer({ agentHost, operations, authenticator, hostId, kind: "aiuo-host", serverVersion: APP_VERSION, log });
  let binding: WsBinding;
  try {
    binding = await bindRacpWebSocket({ server: server, authenticator, host: config.host, port: config.port, log, ...(direct ? { noise: direct } : {}) });
    liveAddress = binding.address;
  } catch (error) {
    state.stopping = true;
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
  log("info", "aiuo-host ready", { hostId, host: binding.address.host, port: binding.address.port, version: APP_VERSION, terminal: Boolean(terminal) });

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
      log("info", "aiuo-host stopping");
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
