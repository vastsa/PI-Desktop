import {
  RACP_OPERATIONS,
  RACP_EVENT_NOTIFICATION,
  RACP_INITIALIZED_NOTIFICATION,
  RACP_PROTOCOL_VERSION,
  RACP_SUBSCRIPTION_CLOSED_NOTIFICATION,
  isDurableEventKind,
  type RacpCursor,
  type RacpEventEnvelope,
  type RacpInitializeParams,
  type RacpInitializeResult,
  type RacpOperation,
  type RacpParams,
  type RacpRemoteError,
  type RacpResult,
  RacpError,
} from "@pi-desktop/shared/racp";

import {
  encodeFrame,
  errorFromObject,
  isNotification,
  isRequest,
  isResponse,
  parseFrame,
  type JsonRpcId,
} from "@pi-desktop/shared/racp-jsonrpc";

import { createKeepalive, type Keepalive } from "./keepalive.js";

/** One client-side transport connection: the thing `ws` (or a test pair) provides. */
export interface ClientTransport {
  send(frame: string): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (frame: string) => void): void;
  onClose(handler: (info: { code: number; reason: string }) => void): void;
  onError(handler: (error: Error) => void): void;
}

/** Opens a transport; rejects with a typed error when the connection cannot be made. */
export type ClientTransportFactory = () => Promise<ClientTransport>;

export type RacpClientState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export type SubscriptionClosedNotice = {
  subscriptionId: string;
  error: RacpRemoteError;
  lastSafeCursor: RacpCursor;
};

export type RacpClientOptions = {
  transport: ClientTransportFactory;
  client: { name: string; version: string };
  /** Answer a server-initiated request (`approval/request`, `input/request`, `tool/execute`). */
  onServerRequest?: (method: string, params: unknown) => Promise<unknown>;
  onEvent?: (envelope: RacpEventEnvelope) => void;
  onSubscriptionClosed?: (notice: SubscriptionClosedNotice) => void;
  onStateChange?: (state: RacpClientState, error?: RacpError) => void;
  /** Re-establish subscriptions after a reconnect. */
  onReconnected?: (client: RacpClient) => Promise<void> | void;
  log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  requestTimeoutMs?: number;
  reconnect?: { enabled: boolean; baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
  sleep?: (ms: number) => Promise<void>;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: RacpError) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
};

/**
 * The `RACP-WS` client core. Requests are correlated by id, server requests
 * are answered through `onServerRequest`, and a dropped transport reconnects
 * with bounded backoff. Reconnect never re-sends an in-flight mutation: the
 * pending calls of the old connection are rejected with `HOST_DISCONNECTED`,
 * and the caller retries with the same idempotency key if it wants to (spec
 * §4.1, §10). Durable events are tracked per session so a subscription can
 * resume from its last cursor.
 */
export class RacpClient {
  private transport: ClientTransport | null = null;
  private keepalive: Keepalive | null = null;
  private lastError: RacpError | undefined;
  /** Ends the current backoff wait early. */
  private skipBackoff: (() => void) | null = null;
  private pending = new Map<string, Pending>();
  private counter = 0;
  private stateValue: RacpClientState = "disconnected";
  private closedByUser = false;
  private suspended = false;
  private reconnectAttempt = 0;
  private reconnecting: Promise<void> | null = null;
  private initializeResult: RacpInitializeResult | null = null;
  private readonly cursors = new Map<string, RacpCursor>();
  private hostCursor: RacpCursor | null = null;
  private generation = 0;
  private connecting: Promise<RacpInitializeResult> | null = null;

  constructor(private readonly options: RacpClientOptions) {}

  get state(): RacpClientState {
    return this.stateValue;
  }

  get initialized(): RacpInitializeResult | null {
    return this.initializeResult;
  }

  /** Last durable cursor seen for a session, for `after` on resubscribe. */
  cursorFor(sessionId: string): RacpCursor | undefined {
    return this.cursors.get(sessionId);
  }

  cursorForHost(): RacpCursor | undefined {
    return this.hostCursor ?? undefined;
  }

  connect(): Promise<RacpInitializeResult> {
    if (this.stateValue === "connected" && this.initializeResult) return Promise.resolve(this.initializeResult);
    if (this.connecting) return this.connecting;
    const generation = ++this.generation;
    this.closedByUser = false;
    this.suspended = false;
    this.setState("connecting");
    const operation = this.open(generation).then(result => {
      this.assertCurrent(generation);
      this.reconnectAttempt = 0;
      this.setState("connected");
      return result;
    }).catch(error => {
      const typed = toRacpError(error, "REMOTE_CONNECTION_FAILED");
      if (generation === this.generation && !this.closedByUser) this.setState("error", typed);
      throw typed;
    }).finally(() => { if (this.connecting === operation) this.connecting = null; });
    this.connecting = operation;
    return operation;
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    this.generation++;
    this.connecting = null;
    this.reconnecting = null;
    const transport = this.detach();
    this.rejectPending(new RacpError("HOST_DISCONNECTED", "client closed"));
    transport?.close(1000, "client closed");
    this.setState("disconnected");
  }

  /**
   * Run one catalog operation with its typed parameters and result. Reuse the
   * idempotency key when retrying the same intent after a lost reply.
   */
  call<K extends RacpOperation>(
    operation: K, params: RacpParams<K>, options: { timeoutMs?: number; idempotencyKey?: string } = {},
  ): Promise<RacpResult<K>> {
    // A 1.0 Host rejects the extra field on strict operations and never deduplicates them.
    const keyed = options.idempotencyKey !== undefined && RACP_OPERATIONS[operation].idempotency === "key" &&
      this.initializeResult?.operations !== undefined;
    const input = keyed
      ? { ...(params as object), context: { requestId: options.idempotencyKey, idempotencyKey: options.idempotencyKey } }
      : params;
    return this.request<RacpResult<K>>(operation, input, options.timeoutMs);
  }

  /**
   * Whether the connected Host performs an operation. A 1.0 Host sends no list;
   * its fixed catalog minus the capabilities it lacks answers instead.
   */
  supports(operation: RacpOperation): boolean {
    const init = this.initializeResult;
    if (!init) return false;
    if (init.operations) return init.operations.includes(operation);
    if (operation.startsWith("terminal/")) return init.capabilities.terminal;
    if (operation.startsWith("workspace/tool")) return init.capabilities.workspaceTools === true;
    if (operation === "workspace/files") return init.capabilities.workspaceFiles === true;
    if (operation === "workspace/pluginFiles") return init.capabilities.workspacePluginFiles === true;
    if (operation.startsWith("attachment/")) return init.capabilities.attachments;
    if (operation === "tools/advertise") return init.capabilities.toolRelay;
    return operation in RACP_OPERATIONS && operation !== "session/archive" && operation !== "host/list";
  }

  /** Release the socket while an app is in the background; cursors are kept. */
  suspend(): void {
    if (this.closedByUser || this.suspended || this.stateValue === "disconnected" || this.stateValue === "error") return;
    this.suspended = true;
    this.generation++;
    this.connecting = null;
    this.reconnecting = null;
    const transport = this.detach();
    this.rejectPending(new RacpError("HOST_DISCONNECTED", "client suspended", { retriable: true }));
    transport?.close(1000, "client suspended");
    this.setState("reconnecting");
  }

  /** Return to the foreground: reconnect now instead of waiting out a backoff. */
  resume(): void {
    if (this.closedByUser || this.stateValue !== "reconnecting") return;
    this.suspended = false;
    this.generation++;
    this.reconnectAttempt = 0;
    this.startReconnecting(true);
  }

  /**
   * The device woke up, the network changed or the user came back. Verifies a
   * live connection instead of replacing it, and otherwise retries now, also
   * after a failed first connection or a spent retry budget.
   */
  wake(): void {
    if (this.closedByUser || this.suspended) return;
    if (this.stateValue === "connected") {
      this.keepalive?.check();
    } else if (this.stateValue === "reconnecting") {
      this.reconnectAttempt = 0;
      this.skipBackoff?.();
    } else if (this.stateValue === "error" && this.lastError?.retriable && this.options.reconnect?.enabled) {
      this.generation++;
      this.reconnectAttempt = 0;
      this.setState("reconnecting");
      this.startReconnecting(true);
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const transport = this.transport;
    if (!transport || this.stateValue !== "connected") {
      return Promise.reject(new RacpError("HOST_DISCONNECTED", `not connected (${this.stateValue})`, { retriable: true }));
    }
    return this.send<T>(transport, method, params, timeoutMs);
  }

  private send<T>(transport: ClientTransport, method: string, params: unknown, timeoutMs?: number): Promise<T> {
    this.counter += 1;
    const id = `c${this.counter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RacpError("TIMEOUT", `${method} timed out`, { retriable: true }));
      }, timeoutMs ?? this.options.requestTimeoutMs ?? 15_000);
      // Node only: a pending request must not keep the process alive.
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer, method });
      try {
        transport.send(encodeFrame({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(toRacpError(error, "HOST_DISCONNECTED"));
      }
    });
  }

  /** Let go of the current transport together with everything that watches it. */
  private detach(): ClientTransport | null {
    const transport = this.transport;
    this.transport = null;
    this.keepalive?.stop();
    this.keepalive = null;
    return transport;
  }

  private assertCurrent(generation: number): void {
    if (this.closedByUser || generation !== this.generation) throw new RacpError("HOST_DISCONNECTED", "connection attempt canceled");
  }

  private async open(generation: number): Promise<RacpInitializeResult> {
    const transport = await this.options.transport();
    if (this.closedByUser || generation !== this.generation) {
      transport.close(1000, "connection attempt canceled");
      throw new RacpError("HOST_DISCONNECTED", "connection attempt canceled");
    }
    this.transport = transport;
    transport.onMessage((frame) => this.handleFrame(transport, frame));
    transport.onError((error) => this.options.log?.("warn", "racp transport error", { error: String(error) }));
    transport.onClose((info) => this.handleClose(transport, info));
    const params: RacpInitializeParams = {
      protocolVersion: RACP_PROTOCOL_VERSION,
      client: this.options.client,
      bindings: ["RACP-WS"],
      capabilities: { eventReplay: true, approvals: true, inputRequests: true, turnQueue: true, hostEvents: true, history: true, terminal: true },
    };
    try {
      const result = await this.send<RacpInitializeResult>(transport, "connection/initialize", params);
      this.assertCurrent(generation);
      if (transport !== this.transport) throw new RacpError("HOST_DISCONNECTED", "transport closed during initialization");
      transport.send(encodeFrame({ jsonrpc: "2.0", method: RACP_INITIALIZED_NOTIFICATION, params: {} }));
      this.initializeResult = result;
      this.keepalive = createKeepalive({
        // The answer needs no waiter: any frame counts, even an error.
        ping: () => {
          try { transport.send(encodeFrame({ jsonrpc: "2.0", id: "keepalive", method: "connection/ping", params: {} })); }
          catch { /* A socket that cannot send never answers, and the deadline ends it. */ }
        },
        onDead: () => {
          this.options.log?.("warn", "racp connection stopped answering");
          this.handleClose(transport, { code: 1006, reason: "connection stopped answering" });
          transport.close(1000, "connection stopped answering");
        },
      });
      return result;
    } catch (error) {
      if (this.transport === transport) this.detach();
      transport.close(1000, "initialization failed");
      throw error;
    }
  }

  private handleFrame(transport: ClientTransport, frame: string): void {
    if (transport !== this.transport) return;
    this.keepalive?.received();
    const message = parseFrame(frame);
    if (!message) return;
    if (isResponse(message)) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(errorFromObject(message.error));
      else pending.resolve(message.result);
      return;
    }
    if (isRequest(message)) {
      void this.answerServerRequest(transport, message.id, message.method, message.params);
      return;
    }
    if (!isNotification(message)) return;
    if (message.method === RACP_EVENT_NOTIFICATION) {
      const envelope = message.params as RacpEventEnvelope;
      this.track(envelope);
      this.options.onEvent?.(envelope);
    } else if (message.method === RACP_SUBSCRIPTION_CLOSED_NOTIFICATION) {
      this.options.onSubscriptionClosed?.(message.params as SubscriptionClosedNotice);
    }
  }

  private track(envelope: RacpEventEnvelope): void {
    if (!isDurableEventKind(envelope.kind) || typeof envelope.sequence !== "number") return;
    const cursor = { epoch: envelope.epoch, sequence: envelope.sequence };
    if (envelope.scope === "host") this.hostCursor = cursor;
    else if (envelope.sessionId) this.cursors.set(envelope.sessionId, cursor);
  }

  private async answerServerRequest(transport: ClientTransport, id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const handler = this.options.onServerRequest;
    let response: string;
    if (!handler) {
      response = encodeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "server requests are not handled", data: { code: "METHOD_NOT_FOUND", message: "unhandled", retriable: false, traceId: "" } },
      });
    } else {
      try {
        response = encodeFrame({ jsonrpc: "2.0", id, result: await handler(method, params) });
      } catch (error) {
        const typed = toRacpError(error, "TOOL_FAILED");
        response = encodeFrame({ jsonrpc: "2.0", id, error: { code: -32000, message: typed.message, data: typed.toRemoteError("") } });
      }
    }
    if (transport === this.transport) transport.send(response);
  }

  private handleClose(transport: ClientTransport, info: { code: number; reason: string }): void {
    if (transport !== this.transport) return;
    this.detach();
    this.rejectPending(new RacpError("HOST_DISCONNECTED", `connection closed (${info.code} ${info.reason})`, { retriable: true }));
    if (this.closedByUser) {
      this.setState("disconnected");
      return;
    }
    const policy = this.options.reconnect;
    if (!policy?.enabled || this.stateValue === "connecting") {
      this.setState("disconnected", new RacpError("HOST_DISCONNECTED", `connection closed (${info.code} ${info.reason})`, { retriable: true }));
      return;
    }
    this.setState("reconnecting");
    if (!this.reconnecting) this.startReconnecting();
  }

  private startReconnecting(immediate = false): void {
    const operation = this.reconnectLoop(this.generation, immediate).finally(() => {
      if (this.reconnecting === operation) this.reconnecting = null;
    });
    this.reconnecting = operation;
  }

  private async reconnectLoop(generation: number, immediate = false): Promise<void> {
    const policy = this.options.reconnect ?? { enabled: false, maxAttempts: 1 };
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    while (!this.closedByUser && generation === this.generation) {
      this.reconnectAttempt += 1;
      if (policy.maxAttempts !== undefined && this.reconnectAttempt > policy.maxAttempts) {
        this.setState("error", new RacpError("HOST_DISCONNECTED", "reconnect attempts exhausted", { retriable: true }));
        return;
      }
      const ceiling = Math.min((policy.baseDelayMs ?? 500) * 2 ** (this.reconnectAttempt - 1), policy.maxDelayMs ?? 15_000);
      if (!immediate || this.reconnectAttempt > 1) {
        // Half of it is random, so clients do not all return at once when a Host restarts.
        const skipped = new Promise<void>((resolve) => { this.skipBackoff = resolve; });
        await Promise.race([sleep(ceiling / 2 + (ceiling / 2) * Math.random()), skipped]);
        if (generation === this.generation) this.skipBackoff = null;
      }
      if (this.closedByUser || generation !== this.generation) return;
      try {
        await this.open(generation);
        this.assertCurrent(generation);
        this.setState("connected");
        await this.options.onReconnected?.(this);
        this.assertCurrent(generation);
        if (!this.transport) throw new RacpError("HOST_DISCONNECTED", "transport closed during recovery");
        this.reconnectAttempt = 0;
        return;
      } catch (error) {
        if (this.closedByUser || generation !== this.generation) return;
        this.options.log?.("warn", "racp reconnect failed", { attempt: this.reconnectAttempt, error: String(error) });
        const transport = this.detach();
        this.rejectPending(new RacpError("HOST_DISCONNECTED", "reconnect failed", { retriable: true }));
        transport?.close(1000, "reconnect failed");
        const failure = toRacpError(error, "HOST_DISCONNECTED");
        if (!failure.retriable) {
          this.setState("error", failure);
          return;
        }
        this.setState("reconnecting");
      }
    }
  }

  private rejectPending(error: RacpError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private setState(state: RacpClientState, error?: RacpError): void {
    this.stateValue = state;
    this.lastError = error;
    try {
      this.options.onStateChange?.(state, error);
    } catch {
      // A listener failure must not affect the connection.
    }
  }
}

function toRacpError(error: unknown, fallbackCode: string): RacpError {
  if (error instanceof RacpError) return error;
  const fields = error && typeof error === "object" ? error as { errorCode?: string; retriable?: boolean } : undefined;
  const code = fields?.errorCode ?? fallbackCode;
  const retriable = fields?.retriable ?? !["HOST_AUTH_FAILED", "REMOTE_AUTH_FAILED", "HOST_VERSION_MISMATCH", "TOKEN_INVALID", "TOKEN_EXPIRED", "TOKEN_REVOKED"].includes(code);
  return new RacpError(code, error instanceof Error ? error.message : String(error), { retriable });
}
