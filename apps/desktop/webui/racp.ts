/**
 * The WebUI's connection to Desktop (ADR racp-unified-control). Bundled into
 * `/racp.js` as the global `LanRacp`; the page itself stays plain DOM scripts.
 */
import katex from "katex";
import { RacpClient, createRacpFeed, sha256Hex, webSocketTransport, type RacpClientState } from "@pi-desktop/racp-client";
import {
  RACP_CHUNK_BYTES, RACP_WS_PATH, rolesAllowOperation, type RacpEventEnvelope, type RacpOperation, type RacpParams, type RacpResult,
} from "@pi-desktop/shared/racp";

type Options = {
  /** Something changed: one session, one Host topic, or possibly anything. */
  onChange(change: { sessionId?: string; topic?: string }): void;
  onState(state: RacpClientState): void;
};

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(text);
}

/** Calls back when the page may have lost its connection unnoticed. Returns the cleanup. */
function onReturn(wake: () => void): () => void {
  const visible = () => { if (document.visibilityState === "visible") wake(); };
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pageshow", visible);
  window.addEventListener("online", wake);
  return () => {
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("pageshow", visible);
    window.removeEventListener("online", wake);
  };
}

/**
 * Render LaTeX math as pure MathML (no inline CSS, no external fonts, strict-CSP safe).
 * Returns a sanitized `<math>` DOM node, or `null` when KaTeX cannot parse the expression.
 */
export function renderMath(tex: string, displayMode = false): Element | null {
  const source = typeof tex === "string" ? tex.trim() : "";
  if (!source) return null;
  try {
    const markup = katex.renderToString(source, {
      displayMode,
      output: "mathml",
      throwOnError: false,
      strict: "ignore",
      trust: false,
    });
    const doc = new DOMParser().parseFromString(markup, "text/html");
    const math = doc.querySelector("math");
    if (!math) return null;
    // Strip any stray `style` attribute KaTeX emits on MathML tables so strict `style-src 'self'` stays clean.
    math.removeAttribute("style");
    for (const node of math.querySelectorAll("[style]")) node.removeAttribute("style");
    return document.importNode(math, true);
  } catch {
    return null;
  }
}

export function connect({ onChange, onState }: Options) {
  let watched: string | null = null;
  const changed = ({ scope, sessionId, kind, payload }: RacpEventEnvelope) => {
    const { topic } = (payload ?? {}) as { topic?: unknown };
    onChange(scope === "session" && sessionId ? { sessionId } : kind === "host.changed" && typeof topic === "string" ? { topic } : {});
  };
  const client: RacpClient = new RacpClient({
    transport: webSocketTransport({ url: `${location.origin.replace(/^http/, "ws")}${RACP_WS_PATH}` }),
    client: { name: "webui", version: "1" },
    reconnect: { enabled: true },
    onEvent: (envelope) => feed.handle(envelope),
    onSubscriptionClosed: (notice) => feed.closed(notice),
    onReconnected: async () => { await feed.reconnected(); onChange({}); },
    onStateChange: (state) => onState(state),
  });
  const feed = createRacpFeed({
    client, onEvent: changed,
    onSnapshot: (snapshot) => onChange({ sessionId: snapshot.session.id }),
    onHostResync: () => onChange({}),
  });

  const stopWaking = onReturn(() => client.wake());

  const call = <K extends RacpOperation>(operation: K, params: RacpParams<K>, idempotencyKey?: string, timeoutMs?: number): Promise<RacpResult<K>> =>
    client.call(operation, params, { ...(idempotencyKey ? { idempotencyKey } : {}), ...(timeoutMs ? { timeoutMs } : {}) });

  async function upload(sessionId: string | undefined, file: File, key: string): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { attachment } = await call("attachment/create", {
      ...(sessionId === undefined ? {} : { sessionId }), name: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: bytes.length, sha256: sha256Hex(bytes),
    }, key);
    for (let offset = 0; offset < bytes.length; offset += RACP_CHUNK_BYTES) {
      await call("attachment/append", { attachmentId: attachment.id, offset, data: base64(bytes.subarray(offset, offset + RACP_CHUNK_BYTES)) });
    }
    await call("attachment/complete", { attachmentId: attachment.id });
    return attachment.id;
  }

  return {
    call,
    /** Whether this Host offers the operation to this device's roles. */
    supports: (operation: RacpOperation): boolean =>
      client.supports(operation) && rolesAllowOperation(client.initialized?.principal.roles ?? [], operation),
    async open(): Promise<void> {
      try {
        await client.connect();
      } catch (error) {
        // Keep trying behind the caller's notice; the Host stream opens with the connection.
        void feed.watchHost().catch(() => undefined);
        client.wake();
        throw error;
      }
      await feed.watchHost();
    },
    /** Follow one conversation; `null` follows none. */
    watch(sessionId: string | null): void {
      if (watched === sessionId) return;
      if (watched) void feed.unwatch(watched).catch(() => undefined);
      watched = sessionId;
      if (sessionId) void feed.watch(sessionId).catch(() => undefined);
    },
    /** Upload a file for the Host itself; the id goes to the operation that takes it. */
    uploadToHost: (file: File) => upload(undefined, file, crypto.randomUUID()),
    /** Repeating a send with the same key never starts a second turn. */
    async send(sessionId: string, input: { text: string; queue: boolean; key: string; files?: readonly File[]; startGoal?: boolean }): Promise<{ id: string }> {
      const attachments: string[] = [];
      for (const [index, file] of (input.files ?? []).entries()) attachments.push(await upload(sessionId, file, `${input.key}:${index}`));
      const { turn } = await call("turn/start", {
        sessionId, idempotencyKey: input.key, admission: input.queue ? "queue" : "reject_if_busy",
        input: { text: input.text, ...(attachments.length ? { attachments, messageId: input.key } : {}), ...(input.startGoal ? { startGoal: true } : {}) },
        context: { requestId: input.key },
      });
      return { id: turn.id };
    },
    async close(): Promise<void> {
      stopWaking();
      await feed.dispose();
      await client.close();
    },
  };
}
