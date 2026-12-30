import Type from "typebox";

import type { CommandShellOption } from "../../command-shells.js";
import { WorkspaceFilesRequestSchema } from "../../racp-workspace-files.js";
import type { FsEntry, FsReadResult } from "../../types/filesystem.js";
import type { WorkspaceDiff } from "../../types/workpanel.js";
import { RacpProjectSummarySchema } from "../resources.js";
import {
  WorkspacePluginFilesRequestSchema,
  WorkspacePluginFilesResultSchema,
  WorkspaceToolAbortSchema,
  WorkspaceToolExecuteSchema,
  type WorkspaceToolResult,
} from "../workspace.js";
import { EmptyParams, Id, OkResult, SessionIdParams, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const PathParams = Type.Object({ sessionId: Id, path: Type.Optional(Type.String()) });
const size = Type.Integer({ minimum: 1, maximum: 1000 });

export const workspaceOperations = {
  "project/list": defineOperation({
    role: "viewer", idempotency: "none", params: EmptyParams, result: Type.Object({ projects: Type.Array(RacpProjectSummarySchema) }),
  }),
  /** Register a Host directory as a project; the Host canonicalizes and validates the path. */
  "project/register": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ path: Id }),
    result: Type.Object({ project: Type.Intersect([RacpProjectSummarySchema, Type.Object({ path: Type.String() })]) }),
  }),
  /** List directories under a Host path, for the remote folder picker; bounded and owner-only. */
  "project/browse": defineOperation({
    role: "owner", idempotency: "none", params: Type.Object({ path: Type.Optional(Type.String()) }),
    result: Type.Object({
      path: Type.String(),
      parent: Type.Optional(Type.String()),
      entries: Type.Array(Type.Object({ name: Type.String(), path: Type.String() })),
    }),
  }),
  "workspace/list": defineOperation({
    role: "viewer", idempotency: "none", params: PathParams, result: typed<{ entries: FsEntry[] }>(),
  }),
  "workspace/read": defineOperation({
    role: "viewer", idempotency: "none", params: PathParams, result: typed<FsReadResult>(),
  }),
  "workspace/diff": defineOperation({
    role: "viewer", idempotency: "none", params: SessionIdParams, result: typed<WorkspaceDiff>(),
  }),
  /** Fenced per tool call by the Host's own replay guard (spec §6.2.1). */
  "workspace/toolExecute": defineOperation({
    role: "owner", idempotency: "natural", params: WorkspaceToolExecuteSchema, result: typed<WorkspaceToolResult>(),
  }),
  "workspace/toolAbort": defineOperation({
    role: "owner", idempotency: "natural", params: WorkspaceToolAbortSchema, result: OkResult,
  }),
  "workspace/toolShell": defineOperation({
    role: "owner", idempotency: "none", params: Type.Object({}, strict), result: typed<{ shell: CommandShellOption }>(),
  }),
  "workspace/files": defineOperation({
    role: "owner", idempotency: "none", params: WorkspaceFilesRequestSchema, result: typed<unknown>(),
  }),
  "workspace/pluginFiles": defineOperation({
    role: "owner", idempotency: "none", params: WorkspacePluginFilesRequestSchema, result: WorkspacePluginFilesResultSchema,
  }),
};

export const terminalOperations = {
  /** Not keyed: output is bound to the connection that opened it. */
  "terminal/open": defineOperation({
    role: "controller", idempotency: "none",
    params: Type.Object({
      sessionId: Id,
      cols: Type.Optional(size),
      rows: Type.Optional(size),
      /** Re-attach to a terminal this session already has open. */
      terminalId: Type.Optional(Id),
    }),
    /** `replay` is the bounded ring, base64. */
    result: Type.Object({ terminalId: Id, replay: Type.String(), cols: Type.Integer(), rows: Type.Integer() }),
  }),
  "terminal/input": defineOperation({
    role: "controller", idempotency: "none", params: Type.Object({ terminalId: Id, data: Type.String() }), result: OkResult,
  }),
  "terminal/resize": defineOperation({
    role: "controller", idempotency: "natural", params: Type.Object({ terminalId: Id, cols: size, rows: size }), result: OkResult,
  }),
  "terminal/close": defineOperation({
    role: "controller", idempotency: "natural", params: Type.Object({ terminalId: Id }), result: OkResult,
  }),
};
