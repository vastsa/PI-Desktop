/**
 * MCP servers, skills, subagents and instructions for the owner's devices.
 * Environment and header values usually hold keys, so they stay on this
 * computer: a client sees that a value exists and can replace it.
 */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import {
  IPC, redactServer, restoreServer, type CredentialedServer, type McpServerInput, type McpServerRecord, type McpServerStatus,
} from "@pi-desktop/shared";
import type { RacpImportCandidate, RacpImportResult, RacpImportScan } from "@pi-desktop/shared/racp";
import type { HostUploads } from "./admin";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;
type Scrub = <T>(value: T, secrets: readonly string[]) => T;
type Listed = { servers: McpServerRecord[]; statuses?: McpServerStatus[] };

/** Shorter values are flags such as `1` or `true`, which would blank ordinary words. */
const MIN_SECRET = 8;
const secretsOf = (servers: ReadonlyArray<CredentialedServer | undefined>): string[] =>
  servers.flatMap((server) => [server?.env, server?.headers].flatMap((values) => Object.values(values ?? {})))
    .filter((value) => value.length >= MIN_SECRET);

const importKey = ({ sourcePath, rawKey, source }: RacpImportCandidate) => JSON.stringify([source, sourcePath, rawKey]);

export function createCapabilityOperations({ invoke, scrub, uploads }: { invoke: Invoke; scrub: Scrub; uploads: HostUploads }): RacpAdminAccess {
  /** Candidates of recent scans with their real values, for the import that follows. */
  let scanned = new Map<string, RacpImportCandidate & CredentialedServer>();

  const ok = async (work: Promise<unknown>) => { await work; return { ok: true }; };
  const saved = async ({ id, level, projectPath }: Pick<McpServerInput, "id" | "level" | "projectPath">) => {
    const { servers } = await invoke<Listed>(IPC.invoke.mcpList, {
      catalogOnly: true, ...(level ? { level } : {}), ...(projectPath ? { projectPath } : {}),
    });
    return servers.find((server) => server.id === id);
  };
  const reenter = () => new RacpError("INVALID_ARGUMENT", "enter the saved values again after changing what they are sent to");
  /** A failing server may quote its own configuration. */
  const quiet = async <T>(secrets: readonly string[], run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const { code, message } = error as RacpError;
      throw new RacpError(code ?? "INTERNAL", scrub(message ?? "the request failed", secrets));
    }
  };

  return {
    "projectGroup/list": () => invoke(IPC.invoke.projectGroupList),

    "mcp/list": async (input) => {
      const { servers, statuses = [] } = await invoke<Listed>(IPC.invoke.mcpList, input);
      return { servers: servers.map(redactServer), statuses: scrub(statuses, secretsOf(servers)) };
    },
    "mcp/upsert": async ({ server }) => {
      const before = typeof server.id === "string" ? await saved(server) : undefined;
      const next = restoreServer(server, before);
      if (!next) throw reenter();
      return quiet(secretsOf([next, before]), async () =>
        ({ server: redactServer((await invoke<{ server: McpServerRecord }>(IPC.invoke.mcpUpsert, next)).server) }));
    },
    "mcp/remove": (input) => ok(invoke(IPC.invoke.mcpRemove, input)),
    "mcp/setEnabled": (input) => ok(invoke(IPC.invoke.mcpSetEnabled, input)),
    "mcp/setScope": (input) => ok(invoke(IPC.invoke.mcpSetScope, input)),
    "mcp/transfer": async (input) => ({ server: redactServer((await invoke<{ server: McpServerRecord }>(IPC.invoke.mcpTransfer, input)).server) }),
    "mcp/test": async (input) => {
      const secrets = secretsOf([await saved(input)]);
      return quiet(secrets, async () => scrub(await invoke<{ status: McpServerStatus }>(IPC.invoke.mcpTest, input), secrets));
    },
    "mcp/marketSearch": (input) => invoke(IPC.invoke.mcpMarketSearch, input),
    "mcp/importScan": async ({ projectPath }) => {
      const result = await invoke<RacpImportScan>(IPC.invoke.mcpImportScan, projectPath ? { projectPath } : {});
      scanned = new Map(result.candidates.map((candidate) => [importKey(candidate), candidate]));
      return { ...result, candidates: result.candidates.map((candidate) => redactServer<RacpImportCandidate & CredentialedServer>(candidate)) };
    },
    "mcp/importRun": async (input) => {
      const items = input.items.map((item) => {
        const restored = restoreServer(item as RacpImportCandidate & CredentialedServer, scanned.get(importKey(item)));
        if (!restored) throw new RacpError("INVALID_ARGUMENT", "scan again before importing");
        return restored;
      });
      const clean = (row: Record<string, unknown>) => ({
        ...row,
        ...(row.item ? { item: redactServer(row.item as CredentialedServer) } : {}),
        ...(row.server ? { server: redactServer(row.server as CredentialedServer) } : {}),
      });
      const secrets = secretsOf(items);
      const result = await quiet(secrets, () => invoke<RacpImportResult>(IPC.invoke.mcpImportRun, { ...input, items }));
      return {
        imported: result.imported.map(clean), skipped: result.skipped.map(clean),
        failed: result.failed.map((row) => ({ ...clean(row), error: scrub(row.error, secrets) })),
      };
    },

    "skill/list": (input) => invoke(IPC.invoke.skillList, input),
    "skill/builtinList": () => invoke(IPC.invoke.skillBuiltinList),
    "skill/builtinSetEnabled": (input) => invoke(IPC.invoke.skillBuiltinSetEnabled, input),
    "skill/read": (input) => invoke(IPC.invoke.skillRead, input),
    "skill/create": ({ skill }) => invoke(IPC.invoke.skillCreate, skill),
    "skill/update": ({ id, skill }) => invoke(IPC.invoke.skillUpdate, { ...skill, id }),
    "skill/remove": (input) => ok(invoke(IPC.invoke.skillRemove, input)),
    "skill/setEnabled": (input) => ok(invoke(IPC.invoke.skillSetEnabled, input)),
    "skill/setScope": (input) => ok(invoke(IPC.invoke.skillSetScope, input)),
    "skill/transfer": (input) => invoke(IPC.invoke.skillTransfer, input),
    "skill/marketSearch": (input) => invoke(IPC.invoke.skillMarketSearch, input),
    "skill/marketFetch": (input) => invoke(IPC.invoke.skillMarketFetch, input),
    "skill/import": ({ attachmentId, ...target }, { subject }) =>
      uploads.consume(attachmentId, subject, (uploadPath) => invoke(IPC.invoke.skillImport, { ...target, sourceKind: "file", mode: "copy", uploadPath })),
    "skill/importScan": ({ projectPath }) => invoke(IPC.invoke.skillImportScan, projectPath ? { projectPath } : {}),
    "skill/importRun": (input) => invoke(IPC.invoke.skillImportRun, input),

    "subagent/list": () => invoke(IPC.invoke.subagentList),
    "subagent/catalog": (input) => invoke(IPC.invoke.subagentCatalog, input),
    "subagent/read": ({ id }) => invoke(IPC.invoke.subagentRead, id),
    "subagent/create": ({ subagent }) => invoke(IPC.invoke.subagentCreate, subagent),
    "subagent/update": ({ id, subagent }) => invoke(IPC.invoke.subagentUpdate, { ...subagent, id }),
    "subagent/remove": ({ id }) => ok(invoke(IPC.invoke.subagentRemove, id)),
    "subagent/setEnabled": (input) => ok(invoke(IPC.invoke.subagentSetEnabled, input)),
    "subagent/setBuiltinEnabled": (input) => invoke(IPC.invoke.subagentSetBuiltinEnabled, input),
    "subagent/setScope": (input) => ok(invoke(IPC.invoke.subagentSetScope, input)),

    "agent/instructionsGet": (input) => invoke(IPC.invoke.agentInstructionsGet, input),
    "agent/instructionsSave": (input) => invoke(IPC.invoke.agentInstructionsSave, input),
  };
}
