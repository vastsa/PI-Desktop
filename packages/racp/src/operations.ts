import type { AgentHost, Principal } from "@pi-desktop/agent-host";
import { RacpError } from "@pi-desktop/agent-host";
import {
  RACP_OPERATIONS,
  RacpRequestContextSchema,
  adminOperations,
  catalogOperations,
  isWorkspaceSkillList,
  isWorkspaceSkillRead,
  raisesPermissionMode,
  type RacpCursor,
  type RacpEventEnvelope,
  type RacpLimits,
  type RacpOperation,
  type RacpParams,
  type RacpPermissionMode,
  type RacpResult,
  type RacpRole,
  type RacpServerCapabilities,
} from "@pi-desktop/shared";
import type Type from "typebox";
import * as Value from "typebox/value";

import type { DeviceTokenAuthenticator } from "./auth.js";
import type { RacpHostOperations } from "./host-operations.js";
import type { IdempotencyLedger } from "./idempotency.js";
import type { RacpConnection } from "./server.js";

export type OperationContext = {
  connection: RacpConnection;
  principal: Principal;
  agentHost: AgentHost;
  operations: RacpHostOperations;
  authenticator: Pick<DeviceTokenAuthenticator, "pair">;
  limits: RacpLimits;
  capabilities: RacpServerCapabilities;
  traceId: string;
  now: () => number;
  revokeDevice: (deviceId: string) => Promise<boolean>;
  setDeviceRoles: (deviceId: string, roles: RacpRole[]) => Promise<void>;
  ledger: IdempotencyLedger;
  /** `false` when a durable event no longer fits the connection's send queue. */
  deliverEvent: (envelope: RacpEventEnvelope) => boolean;
  closeSubscription: (subscriptionId: string, error: RacpError, lastSafeCursor: RacpCursor) => void;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
};

/** Catalog operations no Host performs yet; they are never advertised. */
type UnboundOperation =
  | "connection/initialize" | "host/list" | "tools/advertise" | "session/archive";
type BoundOperation = Exclude<RacpOperation, UnboundOperation>;

type AdminOperation = keyof typeof adminOperations;
type Handler<K extends BoundOperation> = (context: OperationContext, params: RacpParams<K>) => Promise<RacpResult<K>>;

const adminNames = Object.keys(adminOperations) as AdminOperation[];
/** Each runs the function the Host bound under the same name. */
const adminHandlers = Object.fromEntries(adminNames.map((name) => [name, async (context: OperationContext, input: never) =>
  offered(context.operations.admin?.[name] as ((input: never, principal: Principal) => Promise<unknown>) | undefined, name)(input, context.principal),
])) as { [K in AdminOperation]: Handler<K> };

type Handlers = {
  [K in BoundOperation]: Handler<K>;
};

function offered<T>(service: T | undefined, name: string): T {
  if (!service) throw new RacpError("CAPABILITY_UNAVAILABLE", `this Host does not offer ${name}`);
  return service;
}

/** Operations this Host can perform now (spec §3.1). */
export function availableOperations(host: RacpHostOperations): RacpOperation[] {
  const missing = new Set<string>();
  if (!host.workspaceFiles) missing.add("workspace/files");
  if (!host.workspacePluginFiles) missing.add("workspace/pluginFiles");
  if (!host.revokeDevice) missing.add("session/revoke").add("device/revoke");
  if (!host.catalog) for (const name of Object.keys(catalogOperations)) missing.add(name);
  for (const name of adminNames) if (!host.admin?.[name]) missing.add(name);
  if (!host.devices) missing.add("device/list").add("device/setRoles");
  if (!host.attachments) for (const name of ["attachment/create", "attachment/append", "attachment/complete", "blob/read"]) missing.add(name);
  return ["connection/initialize" as const, ...(Object.keys(handlers) as BoundOperation[])].filter((operation) =>
    !missing.has(operation) &&
    (host.terminal || !operation.startsWith("terminal/")) &&
    (host.workspaceTools || !operation.startsWith("workspace/tool")));
}

/** Validate against the catalog and run one operation the Host offers. */
export async function runOperation(operation: RacpOperation, context: OperationContext, params: unknown): Promise<unknown> {
  const definition = RACP_OPERATIONS[operation];
  const handler = handlers[operation as BoundOperation] as (context: OperationContext, params: unknown) => Promise<unknown>;
  if (definition.idempotency !== "key") {
    validate(definition.params, params);
    return handler(context, params);
  }
  // Keyed operations carry the common request context beside their own fields.
  const { context: request, ...input } = params as { context?: unknown };
  validate(definition.params, input);
  if (request === undefined) return handler(context, input);
  validate(RacpRequestContextSchema, request);
  const key = request.idempotencyKey;
  if (!key) return handler(context, input);
  return context.ledger.run({ subject: context.principal.subject, operation, key }, input, () => handler(context, input));
}

function validate<T extends Type.TSchema>(schema: T, value: unknown): asserts value is Type.Static<T> {
  if (Value.Check(schema, value)) return;
  const first = Value.Errors(schema, value)[Symbol.iterator]().next().value as { path?: string; message?: string } | undefined;
  throw new RacpError("INVALID_ARGUMENT", `invalid params${first?.path ? ` at ${first.path}` : ""}: ${first?.message ?? "schema mismatch"}`);
}

/** Selecting a broader mode replaces approval, so it needs the approver role (security §4.3). */
function requireApproverToRaise(principal: Principal, current: RacpPermissionMode, requested: RacpPermissionMode | undefined): void {
  if (!requested || !raisesPermissionMode(current, requested)) return;
  if (principal.roles.includes("owner") || principal.roles.includes("approver")) return;
  throw new RacpError("FORBIDDEN", "raising the permission mode needs the approver role");
}

async function findSession(context: OperationContext, sessionId: string) {
  return (await context.operations.sessions.list()).find((candidate) => candidate.id === sessionId);
}

async function requireSession(context: OperationContext, sessionId: string) {
  const summary = await findSession(context, sessionId);
  if (!summary) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
  return summary;
}

async function publishChanged(context: OperationContext, sessionId: string): Promise<void> {
  const summary = await findSession(context, sessionId);
  if (summary) context.agentHost.publishSessionChange("session.changed", summary);
}

const toolOwner = (context: OperationContext) => ({
  deviceId: context.principal.subject, connectionId: context.connection.id,
});

const catalog = (context: OperationContext) => offered(context.operations.catalog, "the session catalog");

/** The operation catalog bound to the Agent Host module and the Host operations. */
const handlers: Handlers = {
  ...adminHandlers,
  "project/catalog": (context, input) => catalog(context)["project/catalog"](input, context.principal),
  "project/organize": (context, input) => catalog(context)["project/organize"](input, context.principal),
  "session/catalog": (context, input) => catalog(context)["session/catalog"](input, context.principal),
  "session/search": (context, input) => catalog(context)["session/search"](input, context.principal),
  "session/organize": async (context, input) => {
    const result = await catalog(context)["session/organize"](input, context.principal);
    await publishChanged(context, input.sessionId);
    return result;
  },
  "session/conversation": (context, input) => catalog(context)["session/conversation"](input, context.principal),
  "session/transcript": (context, input) => catalog(context)["session/transcript"](input, context.principal),
  "session/models": (context, input) => catalog(context)["session/models"](input, context.principal),
  "session/selectModel": (context, input) => catalog(context)["session/selectModel"](input, context.principal),
  "session/selectThinking": (context, input) => catalog(context)["session/selectThinking"](input, context.principal),
  "session/context": (context, input) => catalog(context)["session/context"](input, context.principal),
  "connection/ping": async (context) => ({ ok: true, serverTime: new Date(context.now()).toISOString() }),
  "connection/pair": async (context, input) => {
    if (context.connection.auth.kind !== "pairing") {
      throw new RacpError("FORBIDDEN", "connection/pair needs a pairing token on the upgrade request");
    }
    const paired = await context.authenticator.pair(
      context.connection.auth.tokenHash,
      input.deviceLabel?.trim() || "desktop",
      ["owner"],
    ).catch((error: unknown) => {
      const code = (error as { errorCode?: string })?.errorCode;
      if (code === "PAIRING_FAILED" || code === "PAIRING_TOKEN_EXPIRED") {
        throw new RacpError(code, error instanceof Error ? error.message : String(error));
      }
      throw error;
    });
    context.log("info", "device paired", { deviceId: paired.deviceId, connectionId: context.connection.id });
    // The pairing connection stays unprivileged: the client reconnects with the device token.
    return { deviceId: paired.deviceId, deviceToken: paired.token, roles: ["owner"] };
  },

  "device/list": async (context) => ({
    devices: (await offered(context.operations.devices, "device administration").list())
      .map((device) => ({ ...device, current: device.id === context.principal.subject })),
  }),
  "device/setRoles": async (context, input) => {
    await context.setDeviceRoles(input.deviceId, input.roles);
    return { ok: true };
  },
  "device/revoke": async (context, input) => ({ revoked: await context.revokeDevice(input.deviceId) }),

  "workspace/files": async (context, input) => {
    const result = await offered(context.operations.workspaceFiles, "workspace files").read(input);
    if ((input.operation === "skills.list" && !isWorkspaceSkillList(result)) ||
        (input.operation === "skills.read" && (!isWorkspaceSkillRead(result) || (result.skill && result.skill.id !== input.id)))) {
      throw new RacpError("INTERNAL", "invalid workspace Skill response");
    }
    return result;
  },
  "workspace/pluginFiles": async (context, input) =>
    offered(context.operations.workspacePluginFiles, "plugin workspace reads").read(input),
  "workspace/toolExecute": async (context, input) =>
    offered(context.operations.workspaceTools, "workspace tools").execute(input, toolOwner(context)),
  "workspace/toolAbort": async (context, input) => {
    await offered(context.operations.workspaceTools, "workspace tools").abort(input, toolOwner(context));
    return { ok: true };
  },
  "workspace/toolShell": async (context) => ({ shell: await offered(context.operations.workspaceTools, "workspace tools").shell() }),
  "workspace/list": async (context, input) => context.operations.workspace.list(input.sessionId, input.path ?? ""),
  "workspace/read": async (context, input) => {
    if (!input.path) throw new RacpError("INVALID_ARGUMENT", "path is required");
    return context.operations.workspace.read(input.sessionId, input.path);
  },
  "workspace/diff": async (context, input) => context.operations.workspace.diff(input.sessionId),

  "project/list": async (context) => ({ projects: await context.operations.projects.list() }),
  "project/register": async (context, input) => ({ project: await context.operations.projects.register(input.path) }),
  "project/browse": async (context, input) => context.operations.projects.browse(input.path),

  "session/list": async (context) => {
    const sessions = await context.operations.sessions.list();
    return { sessions: sessions.map((summary) => context.agentHost.describeSession(summary)) };
  },
  "session/get": async (context, input) => ({
    session: context.agentHost.describeSession(await requireSession(context, input.sessionId)),
  }),
  "session/create": async (context, input) => {
    requireApproverToRaise(context.principal, "ask", input.permissionMode);
    const summary = await context.operations.sessions.create(input, context.principal);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  },
  "session/attach": async (context, input) =>
    context.agentHost.attach(context.principal, {
      sessionId: input.sessionId,
      ...(input.role ? { role: input.role } : {}),
      ...(input.after ? { after: input.after } : {}),
      ...(input.includeSnapshot !== undefined ? { includeSnapshot: input.includeSnapshot } : {}),
    }),
  "session/history": async (context, input) => context.agentHost.history(context.principal, input),
  "session/revoke": async (context, input) => ({ revoked: await context.revokeDevice(input.deviceId) }),
  "session/configure": async (context, { sessionId, ...input }) => {
    if (input.permissionMode) {
      const current = await requireSession(context, sessionId);
      requireApproverToRaise(context.principal, current.permissionMode, input.permissionMode);
    }
    const summary = await context.operations.sessions.configure(sessionId, input);
    context.agentHost.publishSessionChange("session.changed", summary);
    return { session: context.agentHost.describeSession(summary) };
  },
  "session/fork": async (context, input) => {
    const summary = await context.operations.sessions.fork(input.sessionId, input);
    context.agentHost.publishSessionChange("session.created", summary);
    return { session: context.agentHost.describeSession(summary) };
  },
  "session/rename": async (context, input) => {
    await context.operations.sessions.rename(input.sessionId, input.title);
    await publishChanged(context, input.sessionId);
    return { ok: true };
  },
  "session/deriveTitle": async (context, input) => {
    // The Host owns title eligibility: it refuses a session the user renamed,
    // and the derived text stays replaceable by the title plugin.
    const updated = await context.operations.sessions.deriveTitle(input.sessionId, input.title);
    if (updated) await publishChanged(context, input.sessionId);
    return { updated };
  },
  "session/delete": async (context, input) => {
    await context.operations.sessions.delete(input.sessionId);
    return { ok: true };
  },
  "session/compact": async (context, input) => context.operations.sessions.compact(input.sessionId),

  "events/subscribe": async (context, input) => {
    if (context.connection.subscriptions.size >= context.limits.maxSubscriptionsPerConnection) {
      throw new RacpError("RATE_LIMITED", "subscription limit reached for this connection", {
        details: { limit: context.limits.maxSubscriptionsPerConnection },
      });
    }
    let lastSafeCursor = input.after;
    let subscriptionId: string | undefined;
    let slow = false;
    // Replay runs inside `subscribe`, before its id is known.
    const stop = () => {
      slow = true;
      if (!subscriptionId) return;
      context.agentHost.unsubscribe(subscriptionId, input.sessionId);
      context.closeSubscription(subscriptionId, new RacpError("CLIENT_TOO_SLOW", "the connection's send queue is full"), lastSafeCursor!);
    };
    const result = context.agentHost.subscribe(
      context.principal,
      { scope: input.scope, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.after ? { after: input.after } : {}) },
      {
        deliver: (envelope) => {
          if (slow) return;
          if (!context.deliverEvent(envelope)) return stop();
          if (envelope.sequence !== undefined) lastSafeCursor = { epoch: envelope.epoch, sequence: envelope.sequence };
        },
        close: (error, cursor) => context.closeSubscription(result.subscriptionId, error, cursor),
      },
    );
    context.connection.subscriptions.set(result.subscriptionId, {
      id: result.subscriptionId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
    subscriptionId = result.subscriptionId;
    lastSafeCursor ??= { epoch: result.starting.epoch, sequence: Math.max(0, result.starting.sequence - 1) };
    if (slow) stop();
    return result;
  },
  "events/unsubscribe": async (context, input) => {
    const subscription = context.connection.subscriptions.get(input.subscriptionId);
    if (!subscription) return { removed: false };
    context.connection.subscriptions.delete(input.subscriptionId);
    return { removed: context.agentHost.unsubscribe(subscription.id, subscription.sessionId) };
  },
  "events/ack": async (context, input) => {
    if (context.connection.subscriptions.has(input.subscriptionId)) {
      context.agentHost.ack(input.subscriptionId, input.sequence);
    }
    return { ok: true };
  },

  "turn/start": async (context, input) => {
    if (Buffer.byteLength(input.input.text, "utf8") > context.limits.maxPromptBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "prompt exceeds maxPromptBytes");
    }
    const ids = input.input.attachments ?? [];
    const uploads = ids.length ? offered(context.operations.attachments, "attachments") : undefined;
    const attachments = uploads?.resolve(ids, input.sessionId, context.principal.subject);
    if (attachments) await requireSession(context, input.sessionId);
    const release = await context.operations.admitTurn?.(input.sessionId);
    const started = await context.agentHost.startTurn(context.principal, {
      sessionId: input.sessionId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.admission ? { admission: input.admission } : {}),
      input: {
        text: input.input.text,
        ...(input.input.sessionMessageId ? { sessionMessageId: input.input.sessionMessageId } : {}),
        ...(input.input.messageId ? { userMessageId: input.input.messageId } : {}),
        ...(attachments ? { attachments } : {}),
        ...(input.input.startGoal ? { startGoal: true } : {}),
      },
      context: input.context,
    }).finally(release);
    uploads?.retain(ids);
    return started;
  },
  "turn/steer": async (context, { turnId, input }) => {
    if (Buffer.byteLength(input.text, "utf8") > context.limits.maxPromptBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "prompt exceeds maxPromptBytes");
    }
    const ids = input.attachments ?? [];
    if (!input.text.trim() && !ids.length) throw new RacpError("INVALID_ARGUMENT", "the message is empty");
    const uploads = ids.length ? offered(context.operations.attachments, "attachments") : undefined;
    const attachments = uploads?.resolve(ids, context.agentHost.getTurn(turnId).sessionId, context.principal.subject);
    const turn = await context.agentHost.steerTurn(context.principal, turnId, { content: input.text, ...(attachments ? { attachments } : {}) });
    uploads?.retain(ids);
    return { turn };
  },
  "turn/get": async (context, input) => ({ turn: context.agentHost.getTurn(input.turnId) }),
  "turn/stop": async (context, input) => ({ turn: await context.agentHost.stopTurn(context.principal, input.turnId) }),
  "turn/interrupt": async (context, input) => ({ turn: await context.agentHost.interruptTurn(context.principal, input.turnId) }),
  "turn/cancel": async (context, input) => ({ turn: await context.agentHost.cancelTurn(context.principal, input.turnId) }),
  "turn/prioritize": async (context, input) => ({ turn: await context.agentHost.prioritizeTurn(context.principal, input.turnId) }),
  "approval/respond": async (context, input) => context.agentHost.respondApproval(context.principal, input),
  "input/respond": async (context, input) => context.agentHost.respondInput(context.principal, input),

  "attachment/create": async (context, input) => {
    const uploads = offered(context.operations.attachments, "attachments");
    if (input.sessionId !== undefined) await requireSession(context, input.sessionId);
    else if (!context.principal.roles.includes("owner")) throw new RacpError("FORBIDDEN", "a file for the Host itself needs the owner role");
    return { attachment: await uploads.create(input, context.principal.subject) };
  },
  "attachment/append": async (context, input) => {
    const bytes = Buffer.from(input.data, "base64");
    if (bytes.toString("base64") !== input.data) throw new RacpError("INVALID_ARGUMENT", "data is not base64");
    return offered(context.operations.attachments, "attachments").append(input.attachmentId, input.offset, bytes, context.principal.subject);
  },
  "attachment/complete": async (context, input) => ({
    attachment: await offered(context.operations.attachments, "attachments").complete(input.attachmentId, context.principal.subject),
  }),
  "blob/read": async (context, input) => offered(context.operations.attachments, "attachments").readBlob(input.ref, input.offset, input.length),

  "terminal/open": async (context, input) => {
    const terminal = offered(context.operations.terminal, "terminals");
    const sink = {
      output: (data: string) =>
        context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.output", { terminalId: opened.terminalId, data })),
      exit: (code: number | null) => {
        context.connection.terminals.delete(opened.terminalId);
        context.deliverEvent(terminalEvent(context, input.sessionId, "terminal.changed", { terminalId: opened.terminalId, state: "exited", code }));
      },
    };
    let opened: Awaited<ReturnType<typeof terminal.open>>;
    if (input.terminalId) {
      const attached = await terminal.attach(input.terminalId, sink);
      if (!attached) throw new RacpError("NOT_FOUND", `terminal ${input.terminalId} is not open`);
      opened = attached;
    } else {
      opened = await terminal.open(input.sessionId, { cols: input.cols ?? 80, rows: input.rows ?? 24 }, sink);
    }
    context.connection.terminals.add(opened.terminalId);
    return opened;
  },
  "terminal/input": async (context, input) => {
    await offered(context.operations.terminal, "terminals").input(input.terminalId, input.data);
    return { ok: true };
  },
  "terminal/resize": async (context, input) => {
    await offered(context.operations.terminal, "terminals").resize(input.terminalId, input.cols, input.rows);
    return { ok: true };
  },
  "terminal/close": async (context, input) => {
    context.connection.terminals.delete(input.terminalId);
    await offered(context.operations.terminal, "terminals").close(input.terminalId);
    return { ok: true };
  },
};

/** Terminal events are connection-local: they never enter the replay log (spec §5.3). */
function terminalEvent(
  context: OperationContext,
  sessionId: string,
  kind: "terminal.output" | "terminal.changed",
  payload: Record<string, unknown>,
): RacpEventEnvelope {
  const cursor = context.agentHost.hub.stream(sessionId).cursor();
  return {
    eventId: `term_${context.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    scope: "session",
    sessionId,
    epoch: cursor.epoch,
    ...(kind === "terminal.output" ? { afterSequence: cursor.sequence } : { sequence: cursor.sequence }),
    revision: 0,
    kind,
    occurredAt: new Date(context.now()).toISOString(),
    payload,
  };
}
