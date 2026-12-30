import Type from "typebox";

import type { ActivationScope } from "../../activation.js";
import type { McpCatalogEntry } from "../../mcp-catalog.js";
import type { MarketSource } from "../../mcp-registry.js";
import type { SkillCatalogEntry } from "../../skill-catalog.js";
import type { SubagentDefinition } from "../../subagent-definition.js";
import type {
  BuiltinSkillRecord, McpOAuthLoginEvent, McpServerInput, McpServerRecord, McpServerStatus, UserSkillInput, UserSkillRecord,
  UserSubagentInput, UserSubagentRecord,
} from "../../types/capabilities.js";
import type { AgentInstructionFile } from "../../types/filesystem.js";
import type { ProjectGroupRecord } from "../../types/workspace.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** An object whose shape host-core validates; the wire only bounds what it is. */
const record = <T>() => Type.Unsafe<T>({ type: "object" });
const Text = Type.String({ maxLength: 8192 });
const Level = Type.Union([Type.Literal("global"), Type.Literal("project")]);
/** Which list a record is in; `projectPath` comes from `projectGroup/list`. */
const place = { level: Type.Optional(Level), projectPath: Type.Optional(Text) };
const Place = Type.Object(place, strict);
const Named = Type.Object({ id: Id, ...place }, strict);
const Switch = Type.Object({ id: Id, enabled: Type.Boolean(), ...place }, strict);
const Scope = Type.Object({ id: Id, scope: record<ActivationScope>() }, strict);
const Target = Type.Object({ level: Level, projectPath: Type.Optional(Text) }, strict);
const Move = Type.Object({ id: Id, from: Target, to: Target }, strict);

const read = { role: "owner", idempotency: "none" } as const;
const write = { role: "owner", idempotency: "natural" } as const;
const create = { role: "owner", idempotency: "key" } as const;

/** One importable MCP server or skill found on the Host. */
export type RacpImportCandidate = { sourcePath: string } & Record<string, unknown>;
export type RacpImportScan = { candidates: RacpImportCandidate[]; sources: Array<Record<string, unknown>> };
export type RacpImportResult = {
  imported: Array<Record<string, unknown>>; skipped: Array<Record<string, unknown>>; failed: Array<Record<string, unknown>>;
};
const ImportRun = Type.Object({
  level: Type.Optional(Level), projectPath: Type.Optional(Text), mode: Type.Optional(Type.Union([Type.Literal("copy"), Type.Literal("link")])),
  items: Type.Array(record<RacpImportCandidate>(), { maxItems: 500 }),
}, strict);

/**
 * MCP servers, skills, subagents and instructions, for the owner. Saved
 * environment and header values arrive as `REDACTED_VALUE`.
 */
export const capabilityOperations = {
  "projectGroup/list": defineOperation({ ...read, params: EmptyParams, result: typed<{ groups: ProjectGroupRecord[] }>() }),

  "mcp/list": defineOperation({
    ...read, params: Type.Object({ ...place, catalogOnly: Type.Optional(Type.Boolean()) }, strict),
    result: typed<{ servers: McpServerRecord[]; statuses: McpServerStatus[] }>(),
  }),
  "mcp/upsert": defineOperation({
    ...write, params: Type.Object({ server: record<McpServerInput>() }, strict), result: typed<{ server: McpServerRecord }>(),
  }),
  "mcp/remove": defineOperation({ ...write, params: Named, result: OkResult }),
  "mcp/setEnabled": defineOperation({ ...write, params: Switch, result: OkResult }),
  "mcp/setScope": defineOperation({ ...write, params: Scope, result: OkResult }),
  "mcp/transfer": defineOperation({ ...create, params: Move, result: typed<{ server: McpServerRecord }>() }),
  "mcp/test": defineOperation({ ...read, params: Named, result: typed<{ status: McpServerStatus }>() }),
  "mcp/marketSearch": defineOperation({
    ...read, params: Type.Object({ query: Text, sources: Type.Array(record<MarketSource>(), { maxItems: 32 }), more: Type.Optional(Type.Boolean()) }, strict),
    result: typed<{ entries: McpCatalogEntry[]; failedSources?: string[]; exhausted?: boolean }>(),
  }),
  "mcp/importScan": defineOperation({ ...read, params: Place, result: typed<RacpImportScan>() }),
  "mcp/importRun": defineOperation({ ...create, params: ImportRun, result: typed<RacpImportResult>() }),

  /** The Host opens no browser: the device shows the sign-in page itself. */
  "mcp/oauthStart": defineOperation({ ...create, params: Named, result: Type.Object({ loginId: Type.String() }) }),
  /** Progress after the first `after` events, for the device that started the sign-in. */
  "mcp/oauthEvents": defineOperation({
    ...read, params: Type.Object({ loginId: Id, after: Type.Integer({ minimum: 0 }) }, strict), result: typed<{ events: McpOAuthLoginEvent[] }>(),
  }),
  /** The address the browser was sent to in the end; `false` when it does not belong to this sign-in. */
  "mcp/oauthRespond": defineOperation({
    ...write, params: Type.Object({ loginId: Id, url: Type.String({ maxLength: 16_384 }) }, strict), result: OkResult,
  }),
  "mcp/oauthCancel": defineOperation({ ...write, params: Type.Object({ loginId: Id }, strict), result: OkResult }),

  "skill/list": defineOperation({ ...read, params: Place, result: typed<{ skills: UserSkillRecord[] }>() }),
  "skill/builtinList": defineOperation({ ...read, params: EmptyParams, result: typed<{ builtins: BuiltinSkillRecord[] }>() }),
  "skill/builtinSetEnabled": defineOperation({
    ...write, params: Type.Object({ id: Id, enabled: Type.Boolean() }, strict), result: typed<{ id: string; enabled: boolean }>(),
  }),
  "skill/read": defineOperation({ ...read, params: Named, result: typed<{ skill: UserSkillRecord | null; body?: string }>() }),
  "skill/create": defineOperation({
    ...create, params: Type.Object({ skill: record<UserSkillInput>() }, strict), result: typed<{ skill: UserSkillRecord }>(),
  }),
  "skill/update": defineOperation({
    ...write, params: Type.Object({ id: Id, skill: record<Omit<UserSkillInput, "id">>() }, strict), result: typed<{ skill: UserSkillRecord }>(),
  }),
  "skill/remove": defineOperation({ ...write, params: Named, result: OkResult }),
  "skill/setEnabled": defineOperation({ ...write, params: Switch, result: OkResult }),
  "skill/setScope": defineOperation({ ...write, params: Scope, result: OkResult }),
  "skill/transfer": defineOperation({ ...create, params: Move, result: typed<{ skill: UserSkillRecord }>() }),
  "skill/marketSearch": defineOperation({
    ...read, params: Type.Object({ query: Text, sources: Type.Array(record<{ id: string; name: string; url: string }>(), { maxItems: 32 }) }, strict),
    result: typed<{ entries: SkillCatalogEntry[]; failedSources?: string[] } & Record<string, unknown>>(),
  }),
  "skill/marketFetch": defineOperation({
    ...read, params: Type.Object({ entry: record<SkillCatalogEntry>() }, strict),
    result: typed<{ name?: string; description?: string; body: string; resources?: Array<{ path: string; body: string }> }>(),
  }),
  /** One Markdown document, uploaded without a session. */
  "skill/import": defineOperation({
    ...create, params: Type.Object({ attachmentId: Id, ...place }, strict), result: typed<{ skill: UserSkillRecord }>(),
  }),
  "skill/importScan": defineOperation({ ...read, params: Place, result: typed<RacpImportScan>() }),
  "skill/importRun": defineOperation({ ...create, params: ImportRun, result: typed<RacpImportResult>() }),

  "subagent/list": defineOperation({ ...read, params: EmptyParams, result: typed<{ subagents: UserSubagentRecord[] }>() }),
  "subagent/catalog": defineOperation({
    ...read, params: Type.Object({ sessionId: Type.Optional(Id), mode: Type.Optional(Text) }, strict),
    result: typed<{ subagents: SubagentDefinition[]; builtins: Array<SubagentDefinition & { enabled: boolean }>; diagnostics: unknown[]; projectPath: string | null }>(),
  }),
  "subagent/read": defineOperation({
    ...read, params: Type.Object({ id: Id }, strict), result: typed<{ subagent: UserSubagentRecord | null; body?: string }>(),
  }),
  "subagent/create": defineOperation({
    ...create, params: Type.Object({ subagent: record<UserSubagentInput>() }, strict), result: typed<{ subagent: UserSubagentRecord }>(),
  }),
  "subagent/update": defineOperation({
    ...write, params: Type.Object({ id: Id, subagent: record<Omit<UserSubagentInput, "id">>() }, strict), result: typed<{ subagent: UserSubagentRecord }>(),
  }),
  "subagent/remove": defineOperation({ ...write, params: Type.Object({ id: Id }, strict), result: OkResult }),
  "subagent/setEnabled": defineOperation({ ...write, params: Type.Object({ id: Id, enabled: Type.Boolean() }, strict), result: OkResult }),
  "subagent/setBuiltinEnabled": defineOperation({
    ...write, params: Type.Object({ id: Id, enabled: Type.Boolean() }, strict), result: typed<{ id: string; enabled: boolean }>(),
  }),
  "subagent/setScope": defineOperation({ ...write, params: Scope, result: OkResult }),

  "agent/instructionsGet": defineOperation({
    ...read, params: Type.Object({ projectPath: Type.Optional(Text) }, strict),
    result: typed<{ global: AgentInstructionFile; project?: AgentInstructionFile }>(),
  }),
  "agent/instructionsSave": defineOperation({
    ...write, params: Type.Object({ scope: Level, content: Type.String({ maxLength: 1_000_000 }), projectPath: Type.Optional(Text) }, strict),
    result: typed<{ file: AgentInstructionFile }>(),
  }),
};
