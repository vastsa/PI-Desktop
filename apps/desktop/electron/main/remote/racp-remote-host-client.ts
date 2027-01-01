/**
 * RACP-WS-backed {@link RemoteHostClient}: adapts the single-callback
 * `RacpClient.onEvent` seam into the multi-listener `subscribe()` shape
 * `RemoteHostConnection` consumes. This is the only file in
 * `electron/main/remote/` that speaks the `@pi-desktop/racp` protocol
 * package; everything above it is transport-agnostic.
 */
import { wsClientTransport } from "@pi-desktop/racp";
import { RacpClient, type ClientTransportFactory, type RacpClientState } from "@pi-desktop/racp-client";
import { ErrorCodes, rolesAllowOperation, type RacpEventEnvelope, type RacpInitializeResult, type RacpOperation } from "@pi-desktop/shared";
import type { RemoteHostClient, RemoteSubscriptionClosed } from "./remote-host-connection.js";

export type PairingExchangeOptions = {
  /** Loopback RACP endpoint for local pairing. */
  url: string;
  /** Single-use `ppt1.` token the host printed at start. */
  pairingToken: string;
  /** Device label the host records against the minted device. */
  label: string;
  clientInfo: { name: string; version: string };
  expectedHostId?: string;
  log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

/**
 * Spend a single-use pairing token on a throwaway connection and return the
 * durable `pdt1.` device token the host minted.
 */
export async function exchangePairingToken(options: PairingExchangeOptions): Promise<{ deviceToken: string; deviceId?: string }> {
  const pairing = createRacpRemoteHostClient({
    transport: wsClientTransport({ url: options.url, token: options.pairingToken }),
    clientInfo: options.clientInfo,
    expectedHostId: options.expectedHostId,
    log: options.log,
  });
  try {
    await pairing.connect();
    const result = (await pairing.client.request("connection/pair", {
      deviceLabel: options.label,
    })) as { deviceToken?: unknown; device?: { id?: unknown }; deviceId?: unknown };
    if (typeof result?.deviceToken !== "string" || result.deviceToken.length === 0) {
      throw Object.assign(new Error("remote host did not return a device token"), {
        errorCode: ErrorCodes.PAIRING_FAILED,
      });
    }
    const deviceId = typeof result.deviceId === "string"
      ? result.deviceId
      : typeof result.device?.id === "string"
        ? result.device.id
        : undefined;
    return { deviceToken: result.deviceToken, ...(deviceId ? { deviceId } : {}) };
  } finally {
    await pairing.close().catch(() => undefined);
  }
}

export type RacpRemoteHostClientOptions = {
  transport: ClientTransportFactory;
  /** Identity sent in `connection/initialize`. */
  clientInfo: { name: string; version: string };
  expectedHostId?: string;
  /** Deadline for a single request; the RACP default of 15s is used when omitted. */
  requestTimeoutMs?: number;
  /** Reconnect policy; the RACP client stays disconnected when omitted. */
  reconnect?: {
    enabled: boolean;
    baseDelayMs?: number;
    maxDelayMs?: number;
    maxAttempts?: number;
  };
  onReconnected?: () => Promise<void>;
  onStateChange?: (state: RacpClientState) => void;
  /** Optional structured log; defaults to a no-op. */
  log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
};

export type RacpRemoteHostClient = {
  /** The multi-listener {@link RemoteHostClient} the connection module consumes. */
  readonly client: RemoteHostClient;
  /** Underlying RACP client state. */
  readonly state: () => RacpClientState;
  /** Live `connection/initialize` handshake metadata, when connected. */
  initialized?(): RacpInitializeResult | undefined;
  /** Whether the connected Host advertises `operation` and permits it for this device's roles. */
  supports?(operation: RacpOperation): boolean;
  /** Open the transport and initialize the RACP session. */
  connect(): Promise<void>;
  /** Verify the connection, or retry now, after sleep or a network change. */
  wake?(): void;
  /** Close the transport; safe to call before {@link connect} and after failure. */
  close(): Promise<void>;
};

export function createRacpRemoteHostClient(
  options: RacpRemoteHostClientOptions,
): RacpRemoteHostClient {
  const listeners = new Set<(envelope: RacpEventEnvelope) => void>();
  const reconnectListeners = new Set<() => Promise<void>>();
  const stateListeners = new Set<(state: RacpClientState) => void>();
  const closedListeners = new Set<(notice: RemoteSubscriptionClosed) => void>();
  let closed = false;
  let generation = 0;
  let visibleState: RacpClientState = "disconnected";
  const notify = <T>(subscribers: Set<(value: T) => void>, value: T) => {
    for (const listener of subscribers) {
      try { listener(value); }
      catch (error) { options.log?.("warn", "remote lifecycle listener threw", { error: String(error) }); }
    }
  };
  const publishState = (state: RacpClientState) => {
    visibleState = state;
    notify(stateListeners, state);
    try { options.onStateChange?.(state); }
    catch (error) { options.log?.("warn", "remote state listener threw", { error: String(error) }); }
  };
  const validateIdentity = () => {
    if (options.expectedHostId !== undefined && racp.initialized?.server.hostId !== options.expectedHostId) {
      throw Object.assign(new Error("Remote Host identity changed; pair the intended Host again"), {
        errorCode: "HOST_AUTH_FAILED", retriable: false,
      });
    }
  };
  const racp = new RacpClient({
    transport: options.transport,
    client: options.clientInfo,
    onStateChange: state => {
      if (closed && state !== "disconnected") return;
      if (state === "connected" && (visibleState === "reconnecting" || options.expectedHostId)) return;
      publishState(state);
    },
    onSubscriptionClosed: notice => { if (!closed) notify(closedListeners, notice); },
    onReconnected: async () => {
      if (closed) return;
      validateIdentity();
      const token = generation;
      const results = await Promise.allSettled([...reconnectListeners].map(listener => Promise.resolve().then(listener)));
      if (closed || token !== generation) return;
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "remote subscription recovery failed");
      await options.onReconnected?.();
      if (!closed && token === generation && racp.state === "connected") publishState("connected");
    },
    onEvent: (envelope) => {
      if (closed) return;
      for (const listener of listeners) {
        try {
          listener(envelope);
        } catch (error) {
          options.log?.("warn", "remote event listener threw", { error: String(error) });
        }
      }
    },
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.reconnect ? { reconnect: options.reconnect } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
  const client: RemoteHostClient = {
    async request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      return racp.request<T>(method, params, timeoutMs);
    },
    state: () => visibleState,
    subscribeReconnect(listener) { reconnectListeners.add(listener); return () => { reconnectListeners.delete(listener); }; },
    subscribeState(listener) { stateListeners.add(listener); return () => { stateListeners.delete(listener); }; },
    subscribeSubscriptionClosed(listener) { closedListeners.add(listener); return () => { closedListeners.delete(listener); }; },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    client,
    state: () => visibleState,
    initialized: () => racp.initialized ?? undefined,
    supports: (operation) => {
      const roles = racp.initialized?.principal.roles ?? [];
      return racp.supports(operation) && rolesAllowOperation([...roles], operation);
    },
    wake: () => racp.wake(),
    async connect() {
      closed = false;
      await racp.connect();
      if (options.expectedHostId) {
        try { validateIdentity(); }
        catch (error) { await racp.close(); throw error; }
        if (!closed && racp.state === "connected") publishState("connected");
      }
    },
    async close() {
      closed = true;
      generation++;
      listeners.clear(); reconnectListeners.clear(); closedListeners.clear();
      await racp.close();
      stateListeners.clear();
    },
  };
}
