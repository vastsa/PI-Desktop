import { randomUUID } from "node:crypto";

import { AgentHost, RacpError, type Principal } from "@pi-desktop/agent-host";
import {
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  RACP_EVENT_NOTIFICATION,
  RACP_INITIALIZED_NOTIFICATION,
  RACP_PROTOCOL_VERSION,
  RACP_SUBSCRIPTION_CLOSED_NOTIFICATION,
  RacpInitializeParamsSchema,
  protocolVersionsCompatible,
  RACP_OPERATIONS,
  isDurableEventKind,
  rolesAllowOperation,
  isRacpOperation,
  type RacpEventEnvelope,
  type RacpHostKind,
  type RacpInitializeResult,
  type RacpLimits,
  type RacpOperation,
  type RacpPolicy,
  type RacpRole,
  type RacpServerCapabilities,
} from "@pi-desktop/shared";
import * as Value from "typebox/value";

import type { ConnectionAuth, DeviceTokenAuthenticator } from "./auth.js";
import type { RacpHostOperations } from "./host-operations.js";
import { IdempotencyLedger } from "./idempotency.js";
import {
  encodeFrame,
  errorObjectFrom,
  isNotification,
  isRequest,
  isResponse,
  parseFrame,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
} from "@pi-desktop/shared/racp-jsonrpc";
import { availableOperations, runOperation, type OperationContext } from "./operations.js";

/** Unsent bytes one connection may hold before its subscriptions close (security §9). */
export const DEFAULT_SEND_QUEUE_BYTES = 4 * 1024 * 1024;

/** One accepted transport connection, as the server drives it. */
export interface ServerConnectionTransport {
  send(frame: string): void;
  close(code: number, reason: string): void;
  /** Bytes accepted by `send` that the peer has not taken yet. */
  bufferedBytes?(): number;
  onMessage(handler: (frame: string, byteLength: number) => void): void;
  onClose(handler: () => void): void;
}

export type RacpServerOptions = {
  agentHost: AgentHost;
  operations: RacpHostOperations;
  /** Exchanges a pairing token; listeners authenticate connections themselves. */
  authenticator: Pick<DeviceTokenAuthenticator, "pair">;
  /** Stable Host identity (D448). */
  hostId: string;
  /** What this Host is, for display (spec §3.1). */
  kind: RacpHostKind;
  serverName?: string;
  serverVersion: string;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy>;
  maxSendQueueBytes?: number;
  /** A mutation succeeded, so the Host can refresh its own views. */
  onMutation?: (mutation: { operation: RacpOperation; subject: string; sessionId?: string }) => void;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /** Deadline for `connection/initialize` after the socket opened (spec §12). */
  initializeTimeoutMs?: number;
};

type Subscription = { id: string; sessionId?: string };

type ServerRequestWaiter = {
  resolve: (value: unknown) => void;
  reject: (error: RacpError) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Per-connection state; the server keeps one per accepted socket. */
export class RacpConnection {
  readonly id = `conn_${randomUUID()}`;
  principal: Principal;
  initialized = false;
  readonly subscriptions = new Map<string, Subscription>();
  readonly terminals = new Set<string>();
  /** Device administration in progress on this connection. */
  administering = 0;
  /** Its own access changed: answer, then close. */
  closeAfterResponse = false;
  private readonly pendingServerRequests = new Map<string, ServerRequestWaiter>();
  private serverRequestCounter = 0;
  private closed = false;

  constructor(
    readonly auth: ConnectionAuth,
    readonly transport: ServerConnectionTransport,
    private readonly server: RacpServer,
  ) {
    this.principal = { ...auth.principal, connectionId: this.id };
  }

  get bufferedBytes(): number {
    return this.transport.bufferedBytes?.() ?? 0;
  }

  send(message: JsonRpcMessage): void {
    this.sendFrame(encodeFrame(message));
  }

  sendFrame(frame: string): void {
    if (this.closed) return;
    try {
      this.transport.send(frame);
    } catch (error) {
      this.server.log("warn", "racp send failed", { connectionId: this.id, error: String(error) });
    }
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** A server-initiated request (spec §4.3); resolves with the client's result. */
  request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    this.serverRequestCounter += 1;
    const id = `srv_${this.serverRequestCounter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingServerRequests.delete(id);
        reject(new RacpError("TOOL_FAILED", `client did not answer ${method} in time`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingServerRequests.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  handleResponse(id: JsonRpcId, result: unknown, error: JsonRpcErrorObject | undefined): void {
    const waiter = this.pendingServerRequests.get(String(id));
    if (!waiter) return;
    this.pendingServerRequests.delete(String(id));
    clearTimeout(waiter.timer);
    if (error) waiter.reject(new RacpError(error.data?.code ?? "TOOL_FAILED", error.message));
    else waiter.resolve(result);
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pendingServerRequests.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new RacpError("AGENT_UNAVAILABLE", "connection closed"));
    }
    this.pendingServerRequests.clear();
    try {
      this.transport.close(code, reason);
    } catch {
      // Already gone.
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/**
 * The `RACP-WS` server core: connection admission, initialization, request
 * dispatch with role checks from the operation catalog, event fan-out from
 * the Agent Host hub, and connection teardown that releases every
 * subscription and terminal the connection held. Transport framing is
 * injected so the same core runs over `ws` in `aiuo-host` and over an
 * in-memory pair in tests.
 */
export class RacpServer {
  readonly limits: RacpLimits;
  readonly policy: RacpPolicy;
  readonly capabilities: RacpServerCapabilities;
  private readonly connections = new Map<string, RacpConnection>();
  /** Operations this Host performs, advertised on initialization. */
  readonly operations: ReadonlySet<RacpOperation>;
  private readonly now: () => number;
  /** Devices revoked while this server runs; device ids are never reused. */
  private readonly revokedDevices = new Set<string>();
  private readonly ledger: IdempotencyLedger;
  private readonly maxSendQueueBytes: number;
  private closed = false;

  constructor(private readonly options: RacpServerOptions) {
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.now = options.now ?? (() => Date.now());
    this.ledger = new IdempotencyLedger({ now: this.now });
    this.maxSendQueueBytes = options.maxSendQueueBytes ?? DEFAULT_SEND_QUEUE_BYTES;
    this.capabilities = {
      eventReplay: true,
      snapshot: true,
      approvals: true,
      inputRequests: true,
      attachments: Boolean(options.operations.attachments),
      serverRequests: true,
      turnQueue: true,
      hostEvents: true,
      history: true,
      remoteHostProfile: true,
      toolRelay: false,
      terminal: Boolean(options.operations.terminal),
      workspaceTools: Boolean(options.operations.workspaceTools),
      workspaceFiles: Boolean(options.operations.workspaceFiles),
      workspacePluginFiles: Boolean(options.operations.workspacePluginFiles),
      notifications: false,
      bindings: ["RACP-WS"],
    };
    this.operations = new Set(availableOperations(options.operations));
  }

  get log(): RacpServerOptions["log"] {
    return this.options.log;
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Admit one authenticated transport. Returns the connection, or `null`
   * when the Host is at its client limit (the transport is closed with
   * `RATE_LIMITED`).
   */
  accept(auth: ConnectionAuth, transport: ServerConnectionTransport): RacpConnection | null {
    if (this.closed) {
      transport.close(1001, "server closing");
      return null;
    }
    // Revocation can land between the upgrade's credential check and here.
    if (this.revokedDevices.has(auth.principal.subject)) {
      transport.close(1008, "TOKEN_REVOKED");
      return null;
    }
    if (this.connections.size >= this.limits.maxConnectedClients) {
      this.options.log("warn", "racp connection refused: client limit", { limit: this.limits.maxConnectedClients });
      transport.close(1013, "RATE_LIMITED");
      return null;
    }
    const connection = new RacpConnection(auth, transport, this);
    this.connections.set(connection.id, connection);
    const initializeTimer = setTimeout(() => {
      if (!connection.initialized) {
        this.options.log("warn", "racp connection closed: initialize deadline", { connectionId: connection.id });
        connection.close(1002, "PROTOCOL_MISMATCH");
      }
    }, this.options.initializeTimeoutMs ?? 10_000);
    initializeTimer.unref?.();
    transport.onMessage((frame, byteLength) => {
      if (byteLength > this.limits.maxFrameBytes) {
        connection.send({
          jsonrpc: "2.0",
          id: 0,
          error: errorObjectFrom(new RacpError("PAYLOAD_TOO_LARGE", "frame exceeds maxFrameBytes"), this.traceId()),
        });
        return;
      }
      void this.handleFrame(connection, frame);
    });
    transport.onClose(() => {
      clearTimeout(initializeTimer);
      this.release(connection);
    });
    this.options.log("info", "racp connection accepted", {
      connectionId: connection.id,
      subject: auth.principal.subject,
      kind: auth.kind,
    });
    return connection;
  }

  /**
   * End a device's connections. A revoked device also loses its queued turns
   * and may not return; one whose roles changed reconnects with the new ones.
   * A running turn is untouched (security §11).
   */
  async closeDevice(deviceId: string, options: { revoked: boolean }): Promise<void> {
    if (options.revoked) this.revokedDevices.add(deviceId);
    for (const connection of [...this.connections.values()]) {
      if (connection.principal.subject !== deviceId) continue;
      // The device that asked still receives its response first.
      if (connection.administering) connection.closeAfterResponse = true;
      else this.drop(connection);
    }
    if (options.revoked) await this.options.agentHost.revokePrincipal(deviceId);
  }

  private async revokeDevice(requester: RacpConnection, deviceId: string): Promise<boolean> {
    const revoke = this.options.operations.revokeDevice;
    if (!revoke) throw new RacpError("CAPABILITY_UNAVAILABLE", "device revocation is not offered by this Host");
    return this.administer(requester, async () => {
      const revoked = await revoke(deviceId);
      // A repeat call for a device revoked here retries an incomplete cleanup.
      if (revoked || this.revokedDevices.has(deviceId)) await this.closeDevice(deviceId, { revoked: true });
      return revoked;
    });
  }

  private async setDeviceRoles(requester: RacpConnection, deviceId: string, roles: RacpRole[]): Promise<void> {
    const devices = this.options.operations.devices;
    if (!devices) throw new RacpError("CAPABILITY_UNAVAILABLE", "device administration is not offered by this Host");
    await this.administer(requester, async () => {
      await devices.setRoles(deviceId, roles);
      await this.closeDevice(deviceId, { revoked: false });
    });
  }

  private async administer<T>(requester: RacpConnection, work: () => Promise<T>): Promise<T> {
    requester.administering += 1;
    try {
      return await work();
    } finally {
      requester.administering -= 1;
    }
  }

  private drop(connection: RacpConnection): void {
    if (this.revokedDevices.has(connection.principal.subject)) connection.close(1008, "TOKEN_REVOKED");
    else connection.close(1012, "DEVICE_CHANGED");
    this.release(connection);
  }

  /** Stop accepting and close every connection; running turns are untouched. */
  close(): void {
    this.closed = true;
    for (const connection of [...this.connections.values()]) {
      connection.close(1001, "server closing");
      this.release(connection);
    }
  }

  private traceId(): string {
    return `trace_${randomUUID()}`;
  }

  private release(connection: RacpConnection): void {
    if (!this.connections.delete(connection.id)) return;
    for (const subscription of connection.subscriptions.values()) {
      this.options.agentHost.unsubscribe(subscription.id, subscription.sessionId);
    }
    connection.subscriptions.clear();
    for (const terminalId of connection.terminals) {
      this.options.operations.terminal?.detach(terminalId);
    }
    connection.terminals.clear();
    void this.options.operations.workspaceTools?.disconnect(connection.id).catch(() => {
      this.options.log("warn", "workspace tool disconnect cleanup failed", { connectionId: connection.id });
    });
    connection.close(1000, "closed");
    this.options.log("info", "racp connection released", { connectionId: connection.id });
  }

  private async handleFrame(connection: RacpConnection, frame: string): Promise<void> {
    // A closing socket still delivers frames the peer sent before it noticed.
    if (connection.isClosed || connection.closeAfterResponse) return;
    const message = parseFrame(frame);
    if (!message) {
      connection.send({
        jsonrpc: "2.0",
        id: 0,
        error: errorObjectFrom(new RacpError("INVALID_ARGUMENT", "frame is not a JSON-RPC 2.0 message"), this.traceId()),
      });
      return;
    }
    if (isResponse(message)) {
      connection.handleResponse(message.id, message.result, message.error);
      return;
    }
    if (!isRequest(message)) {
      if (isNotification(message) && message.method === RACP_INITIALIZED_NOTIFICATION) connection.initialized = true;
      return;
    }
    const traceId = this.traceId();
    const sessionId = this.sessionOf(message.params);
    try {
      const result = await this.dispatch(connection, message.method, message.params, traceId);
      this.audit(connection, message.method, message.params, traceId, "ok", sessionId);
      connection.send({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      this.audit(connection, message.method, message.params, traceId, error instanceof RacpError ? error.code : "INTERNAL", sessionId);
      if (!(error instanceof RacpError)) {
        this.options.log("error", "racp operation failed", { method: message.method, traceId, error: String(error) });
      }
      connection.send({ jsonrpc: "2.0", id: message.id, error: errorObjectFrom(error, traceId) });
    }
    if (connection.closeAfterResponse) this.drop(connection);
  }

  private async dispatch(connection: RacpConnection, method: string, params: unknown, traceId: string): Promise<unknown> {
    if (method === "connection/initialize") {
      if (connection.initialized) throw new RacpError("CONFLICT", "the connection is already initialized");
      return this.initialize(connection, params);
    }
    if (!connection.initialized) {
      throw new RacpError("PROTOCOL_MISMATCH", "connection/initialize must complete first");
    }
    // `host/list` exists only behind a Gateway.
    if (!isRacpOperation(method) || method === "host/list") throw new RacpError("METHOD_NOT_FOUND", `unknown operation ${method}`);
    const operation = method;
    if (!rolesAllowOperation(connection.principal.roles, operation)) {
      throw new RacpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
    if (!this.operations.has(operation)) {
      throw new RacpError("CAPABILITY_UNAVAILABLE", `${operation} is not offered by this Host`);
    }
    const context: OperationContext = {
      connection,
      principal: connection.principal,
      agentHost: this.options.agentHost,
      operations: this.options.operations,
      authenticator: this.options.authenticator,
      limits: this.limits,
      capabilities: this.capabilities,
      traceId,
      now: this.now,
      ledger: this.ledger,
      revokeDevice: (deviceId) => this.revokeDevice(connection, deviceId),
      setDeviceRoles: (deviceId, roles) => this.setDeviceRoles(connection, deviceId, roles),
      deliverEvent: (envelope) => this.deliverEvent(connection, envelope),
      closeSubscription: (subscriptionId, error, lastSafeCursor) => {
        connection.subscriptions.delete(subscriptionId);
        connection.notify(RACP_SUBSCRIPTION_CLOSED_NOTIFICATION, {
          subscriptionId,
          error: error.toRemoteError(this.traceId()),
          lastSafeCursor,
        });
      },
      log: this.options.log,
    };
    return runOperation(operation, context, params ?? {});
  }

  /**
   * Queue one event. A client that stopped reading first loses ephemeral
   * events; `false` reports a durable event that no longer fits (spec §8).
   */
  private deliverEvent(connection: RacpConnection, envelope: RacpEventEnvelope): boolean {
    const frame = encodeFrame({ jsonrpc: "2.0", method: RACP_EVENT_NOTIFICATION, params: envelope });
    const buffered = connection.bufferedBytes;
    if (!isDurableEventKind(envelope.kind)) {
      if (buffered <= this.maxSendQueueBytes / 2) connection.sendFrame(frame);
      return true;
    }
    if (buffered > 0 && buffered + frame.length > this.maxSendQueueBytes) return false;
    connection.sendFrame(frame);
    return true;
  }

  /** The session a request names, directly or through an open request. Read before it settles. */
  private sessionOf(params: unknown): string | undefined {
    const { sessionId, approvalId, inputId } = (params ?? {}) as Record<string, unknown>;
    if (typeof sessionId === "string") return sessionId;
    const id = approvalId ?? inputId;
    return typeof id === "string" ? this.options.agentHost.sessionOfRequest(id) : undefined;
  }

  /** One record per mutation, without parameters or content (security §10). */
  private audit(connection: RacpConnection, method: string, params: unknown, traceId: string, outcome: string, sessionId?: string): void {
    if (!isRacpOperation(method)) return;
    const { role, idempotency } = RACP_OPERATIONS[method];
    if (role === "viewer" || role === "authenticated" || idempotency === "none") return;
    const { turnId } = (params ?? {}) as { turnId?: unknown };
    if (outcome === "ok") this.options.onMutation?.({ operation: method, subject: connection.principal.subject, ...(sessionId ? { sessionId } : {}) });
    this.options.log("info", "racp mutation", {
      traceId,
      connectionId: connection.id,
      subject: connection.principal.subject,
      roles: connection.principal.roles,
      operation: method,
      outcome,
      ...(sessionId ? { sessionId } : {}),
      ...(typeof turnId === "string" ? { turnId } : {}),
    });
  }

  private initialize(connection: RacpConnection, params: unknown): RacpInitializeResult {
    if (!Value.Check(RacpInitializeParamsSchema, params)) {
      throw new RacpError("INVALID_ARGUMENT", "invalid connection/initialize params");
    }
    if (!protocolVersionsCompatible(RACP_PROTOCOL_VERSION, params.protocolVersion)) {
      throw new RacpError("PROTOCOL_MISMATCH", `protocol ${params.protocolVersion} is not compatible with ${RACP_PROTOCOL_VERSION}`);
    }
    if (!params.bindings.includes("RACP-WS")) {
      throw new RacpError("PROTOCOL_MISMATCH", "client does not offer the RACP-WS binding");
    }
    // A pairing connection may only pair; everything else needs the device's roles.
    connection.initialized = true;
    return {
      protocolVersion: RACP_PROTOCOL_VERSION,
      server: {
        name: this.options.serverName ?? "aiuo-host",
        version: this.options.serverVersion,
        hostId: this.options.hostId,
        kind: this.options.kind,
      },
      operations: [...this.operations],
      connectionId: connection.id,
      principal: { subject: connection.principal.subject, roles: [...connection.principal.roles] },
      capabilities: this.capabilities,
      limits: this.limits,
      policy: this.policy,
    };
  }
}
