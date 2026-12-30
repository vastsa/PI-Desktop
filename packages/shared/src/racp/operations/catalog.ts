import Type from "typebox";

import type {
  LanConversation, LanMessage, LanModelCatalog, LanPage, LanProject, LanSession, LanSessionContext,
} from "../../lan-webui.js";
import { Id, OkResult, SessionIdParams, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const ListParams = {
  query: Type.Optional(Type.String({ maxLength: 200 })),
  archived: Type.Optional(Type.Boolean()),
  cursor: Type.Optional(Type.String({ maxLength: 32 })),
};
/** Exactly one change per request; `revision` is the value the client saw. */
const change = {
  revision: Id,
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  pinned: Type.Optional(Type.Boolean()),
  archived: Type.Optional(Type.Boolean()),
};

/** Ready-to-render reads and organization, as every remote view of a Host needs them. */
export const catalogOperations = {
  "project/catalog": defineOperation({
    role: "viewer", idempotency: "none", params: Type.Object(ListParams, strict), result: typed<LanPage<LanProject>>(),
  }),
  "project/organize": defineOperation({
    role: "controller", idempotency: "key", params: Type.Object({ projectId: Id, ...change }, strict), result: OkResult,
  }),
  /** Without `projectId`, every project's sessions by recent activity. */
  "session/catalog": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({ projectId: Type.Optional(Id), ...ListParams }, strict), result: typed<LanPage<LanSession>>(),
  }),
  /** Full text of the conversations `session/catalog` lists; `matches` quote the messages found. */
  "session/search": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({ query: Type.String({ minLength: 1, maxLength: 1000 }), cursor: ListParams.cursor }, strict),
    result: typed<LanPage<{ session: LanSession; matches: Array<{ messageId: string; role: "user" | "assistant"; snippet: string }> }>>(),
  }),
  "session/organize": defineOperation({
    role: "controller", idempotency: "key", params: Type.Object({ sessionId: Id, ...change }, strict), result: OkResult,
  }),
  "session/conversation": defineOperation({
    role: "viewer", idempotency: "none", params: SessionIdParams, result: typed<LanConversation>(),
  }),
  "session/transcript": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({ sessionId: Id, cursor: Type.String({ maxLength: 32 }) }, strict), result: typed<LanPage<LanMessage>>(),
  }),
  "session/models": defineOperation({
    role: "viewer", idempotency: "none", params: SessionIdParams, result: typed<LanModelCatalog>(),
  }),
  /** Applies only while the session is idle and unchanged since `revision`. */
  "session/selectModel": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({ sessionId: Id, providerId: Id, modelId: Id, revision: Id }, strict), result: OkResult,
  }),
  "session/selectThinking": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({ sessionId: Id, level: Id, revision: Id }, strict), result: OkResult,
  }),
  "session/context": defineOperation({
    role: "viewer", idempotency: "none", params: SessionIdParams, result: typed<LanSessionContext>(),
  }),
};
