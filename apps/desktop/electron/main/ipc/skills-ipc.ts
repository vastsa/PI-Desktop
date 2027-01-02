import { app, dialog, shell } from "electron";
import { importSkillFolders, readLastSkillImportDirectory, writeLastSkillImportDirectory } from "../skill-folder-import";
import { isAgentLikeMode, ErrorCodes, IPC, type ActivationScope, type AgentCapabilityMove, type AgentCapabilityQuery, type BuiltinSkillRecord, type UserSkillRecord, type UserSubagentInput, type UserSubagentRecord } from "@pi-desktop/shared";
import { requireHostUpload } from "@pi-desktop/host-runtime";
import { loadSubagentDefinitions, type UserSubagentDocument } from "@pi-desktop/agent-runtime";
import { listRemoteProjectSkills } from "../remote/remote-workspace-skills";
import { builtinSkillCatalog } from "../builtin-skills";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type {
  SkillMarketDocument,
  SkillMarketSearchResult,
} from "../skill-market-catalog";
import {
  skillMarketFailureDetail,
  type SkillMarketFailureDetail,
  type SkillMarketFailureKind,
} from "../skill-market-scan";
import type { IpcRegistrar } from "./types";
import { isModeRunOpen, modePermissionFor, type ModeRunResult } from "@pi-desktop/shared";
import { currentModeBundle, sessionSubagents } from "../runtime/mode-subagents";
import { legacyPtcResources } from "../runtime/legacy-ptc";
import type { ModeCatalogService } from "../runtime/mode-catalog";

function requireLocalSkillFiles(projectPath: unknown) {
  if (typeof projectPath === "string" && projectPath.trim().startsWith("remote-project:")) {
    throw new Error("Remote project skills are read-only");
  }
}

export type SkillsIpcDependencies = {
  modeCatalog?: ModeCatalogService;
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  optionalWorkspaceRoot: () => Promise<string | null>;
  activeUserSubagentDocuments: (projectPath: string | undefined) => Promise<UserSubagentDocument[]>;
  /** Handles whose shipped definition the user turned off (builtin activation). */
  disabledBuiltinSubagents: () => Promise<string[]>;
  /** User-disabled bundled skill IDs, read from host-owned activation state. */
  disabledBuiltinSkills: () => Promise<string[]>;
  stripWinLongPrefix: (path: string) => string;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  searchSkillMarket: (query: string, sources: { id: string; name: string; url: string }[]) => Promise<SkillMarketSearchResult>;
  fetchSkillMarketDocument: (entry: { id: string; name: string; url: string }) => Promise<SkillMarketDocument>;
  logger: Pick<Logger, "app">;
};

/** Register user-owned skill and subagent definition channels. */
export function registerSkillsIpc({
  registrar,
  getHost,
  optionalWorkspaceRoot,
  modeCatalog,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  disabledBuiltinSkills,
  stripWinLongPrefix,
  sendToRenderer,
  searchSkillMarket,
  fetchSkillMarketDocument,
  logger,
}: SkillsIpcDependencies): void {
  /*
    The market's two channels are the only place that knows why a source went
    quiet, and they previously reported nothing outside the panel. A refusal
    from the public-network guard (issue #419: a proxy that answers DNS itself
    resolves a public host to a non-public address, so the local pre-check
    refuses a URL the browser reaches) was therefore impossible to diagnose
    from a user's logs. `diagnostics` is the category spec 09 gives to blocked
    requests; the payload is host + source + kind only, never the full URL.

    `reason` and `addressKind` were added for the same issue: "the resolver
    answered nothing" and "the resolved address is not public" need different
    fixes, and a single `kind` could not tell them apart in a report.
  */
  /**
   * The code a refusal is logged under. Two codes, because the guard refuses
   * for two different reasons: a judged address is a policy decision
   * (`NETWORK_POLICY_BLOCKED`), while a resolver that answered nothing is an
   * environment condition (`NETWORK_RESOLVE_FAILED`). A plain transport failure
   * carries no code, as before.
   */
  const refusalCode = (kind: SkillMarketFailureKind): string | undefined => {
    // Both are refusals the guard decided, so both carry the policy code; the
    // `kind` beside it is what says which address was judged — the proxy's own
    // fake-IP placeholder, or the target's actual address.
    if (kind === "policy" || kind === "fake-ip") return ErrorCodes.NETWORK_POLICY_BLOCKED;
    if (kind === "unresolved") return ErrorCodes.NETWORK_RESOLVE_FAILED;
    return undefined;
  };
  const logSourceFailure = (name: string, detail: SkillMarketFailureDetail) => {
    const code = refusalCode(detail.kind);
    logger.app("diagnostics", "warn", "skill market source produced no entries", {
      ...(code ? { code } : {}),
      event: "skillMarket.sourceFailed",
      data: {
        ...(name ? { source: name } : {}),
        ...(detail.host ? { host: detail.host } : {}),
        kind: detail.kind,
        ...(detail.reason ? { reason: detail.reason } : {}),
        ...(detail.address ? { address: detail.address } : {}),
        ...(detail.addressKind ? { addressKind: detail.addressKind } : {}),
        ...(detail.route ? { route: detail.route } : {}),
      },
    });
  };
  /**
   * What one failed source reports. `failureDetails` carries the host and the
   * guard's own reason; `failureKinds` is the earlier name-only view, kept so a
   * result that predates the details still logs a kind rather than nothing.
   */
  const marketFailure = (result: SkillMarketSearchResult, name: string): SkillMarketFailureDetail => {
    const detail = result.failureDetails?.[name];
    if (detail) return detail;
    const kind = result.failureKinds?.[name];
    return {
      kind: kind === "policy" || kind === "fake-ip" || kind === "unresolved" ? kind : "network",
    };
  };
  let host: HostProcess | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      return fn(...args);
    });
  };
// --- Skill market: catalog sources and document fetch -----------------------

  // The market's catalog aggregator never touches the host process, so it
  // registers outside the host-bound wrapper.
  registrar.handle(
    IPC.invoke.skillMarketSearch,
    async ({ query, sources }: { query?: string; sources?: { id: string; name: string; url: string }[] } = {}) => {
      const requested = Array.isArray(sources) ? sources : [];
      const result = await searchSkillMarket(query ?? "", requested);
      // One record per source that produced nothing. The panel shows the names,
      // so without this the reason and the host exist nowhere a user can reach.
      for (const name of result.failedSources ?? []) {
        logSourceFailure(name, marketFailure(result, name));
      }
      return result;
    },
  );
  registrar.handle(
    IPC.invoke.skillMarketFetch,
    async ({ entry }: { entry: { id: string; name: string; url: string } }) => {
      try {
        return await fetchSkillMarketDocument(entry);
      } catch (error) {
        // The install sheet shows this refusal; the log is what makes it
        // diagnosable after the fact, and it survives the sheet closing.
        const detail = skillMarketFailureDetail(entry, error);
        const code = refusalCode(detail.kind);
        logger.app("diagnostics", "warn", "skill market document fetch failed", {
          ...(code ? { code } : {}),
          event: "skillMarket.documentFailed",
          data: detail,
        });
        throw error;
      }
    },
  );

// --- Skills the user owns -------------------------------------------------

  handle(IPC.invoke.skillList, async (query: Partial<AgentCapabilityQuery> = {}) => {
    if (!host) throw new Error("host unavailable");
    if (query.level === "project" && query.projectPath?.trim().startsWith("remote-project:")) {
      return { skills: await listRemoteProjectSkills(host, query.projectPath.trim()) };
    }
    return host.call("skills.list", query);
  });

  handle(IPC.invoke.skillBuiltinList, async () => {
    if (!host) throw new Error("host unavailable");
    const disabled = await disabledBuiltinSkills();
    const off = new Set(disabled);
    const builtins: BuiltinSkillRecord[] = builtinSkillCatalog().map((skill) => ({
      id: skill.id,
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      enabled: !off.has(skill.id),
    }));
    return { builtins };
  });

  handle(
    IPC.invoke.skillBuiltinSetEnabled,
    async (payload: { id?: unknown; enabled?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      if (typeof payload.id !== "string" || typeof payload.enabled !== "boolean") {
        throw new Error("invalid builtin skill activation request");
      }
      if (!builtinSkillCatalog().some((skill) => skill.id === payload.id)) {
        throw new Error("unknown builtin skill");
      }
      const result = await host.call("skills.setBuiltinEnabled", {
        id: payload.id,
        enabled: payload.enabled,
      });
      sendToRenderer(IPC.event.pluginChanged, { reason: "skill" });
      return result;
    },
  );

  handle(IPC.invoke.skillCreate, async (skill: Record<string, unknown>) => {
    if (!host) throw new Error("host unavailable");
    requireLocalSkillFiles(skill.projectPath);
    const res = await host.call("skills.create", { skill });
    sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
    return res;
  });

  /**
   * File import stays single-select. Folder import selects multiple
   * `<name>/SKILL.md` packages, then delegates validation and copying to
   * host-core one folder at a time.
   */
  handle(
    IPC.invoke.skillImport,
    async (
      query: Partial<AgentCapabilityQuery> & {
        sourceKind?: "file" | "dir";
        mode?: "copy" | "link";
        /** A file a paired device uploaded, in place of the dialog. */
        uploadPath?: string;
      } = {},
    ) => {
      const currentHost = host;
      if (!currentHost) throw new Error("host unavailable");
      requireLocalSkillFiles(query.projectPath);
      const { sourceKind, mode, uploadPath, ...rest } = query;
      if (sourceKind === "dir") {
        const dataDir = process.env.PI_DESKTOP_DATA_DIR ?? app.getPath("userData");
        const lastDirectory = readLastSkillImportDirectory(dataDir);
        const picked = await dialog.showOpenDialog({
          title: "Import skill",
          properties: ["openDirectory", "multiSelections"],
          ...(lastDirectory ? { defaultPath: lastDirectory } : {}),
        });
        if (picked.canceled || !picked.filePaths.length) return { canceled: true };
        const { lastImportedPath, ...result } = await importSkillFolders<UserSkillRecord>(
          picked.filePaths,
          { ...(mode ? { mode } : {}), ...rest },
          (params) => currentHost.call<{ skill: UserSkillRecord }>("skills.import", params),
        );
        if (lastImportedPath) {
          try {
            writeLastSkillImportDirectory(dataDir, lastImportedPath);
          } catch {
            logger.app("diagnostics", "warn", "last skill import directory could not be saved", {
              event: "skillImport.preferenceFailed",
              data: { kind: "storage" },
            });
          }
          sendToRenderer(IPC.event.pluginChanged, { reason: "skill" });
        }
        return result;
      }
      const picked = uploadPath
        ? { canceled: false, filePaths: [await requireHostUpload(process.env.PI_DESKTOP_DATA_DIR ?? app.getPath("userData"), uploadPath)] }
        : await dialog.showOpenDialog({
            title: "Import skill",
            properties: ["openFile"],
            filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
          });
      if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
      const res = await currentHost.call("skills.import", {
        path: picked.filePaths[0],
        ...(mode ? { mode } : {}),
        ...rest,
      });
      sendToRenderer(IPC.event.pluginChanged, { reason: "skill" });
      return res;
    },
  );

  handle(
    IPC.invoke.skillUpdate,
    async (payload: { id: string } & Record<string, unknown>) => {
      if (!host) throw new Error("host unavailable");
      const { id, ...skill } = payload;
      requireLocalSkillFiles(skill.projectPath);
      const res = await host.call("skills.update", { id, skill });
      sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
      return res;
    },
  );

  handle(
    IPC.invoke.skillRead,
    async (payload: string | ({ id: string } & Partial<AgentCapabilityQuery>)) => {
      if (!host) throw new Error("host unavailable");
      const request = typeof payload === "string" ? { id: payload } : payload;
      requireLocalSkillFiles(request.projectPath);
      return host.call("skills.read", request);
    },
  );

  handle(
    IPC.invoke.skillRemove,
    async (payload: string | ({ id: string } & Partial<AgentCapabilityQuery>)) => {
      if (!host) throw new Error("host unavailable");
      const request = typeof payload === "string" ? { id: payload } : payload;
      requireLocalSkillFiles(request.projectPath);
      const res = await host.call("skills.remove", request);
      sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
      return res;
    },
  );

  handle(
    IPC.invoke.skillSetEnabled,
    async (payload: { id: string; enabled: boolean } & Partial<AgentCapabilityQuery>) => {
      if (!host) throw new Error("host unavailable");
      if (payload.level === "project") requireLocalSkillFiles(payload.projectPath);
      const res = await host.call("skills.setEnabled", payload);
      sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
      return res;
    },
  );

  handle(
    IPC.invoke.skillSetScope,
    async (payload: { id: string; scope: ActivationScope }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("skills.setScope", payload);
      sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
      return res;
    },
  );

  /**
   * Move a skill between the global and a project's `.agents/skills`.
   *
   * Ownership changes, so both levels change; the response carries the id the
   * skill ended up under, because a move into an occupied destination renames it.
   */
  handle(IPC.invoke.skillTransfer, async (payload: AgentCapabilityMove) => {
    if (!host) throw new Error("host unavailable");
    requireLocalSkillFiles(payload.from.projectPath);
    requireLocalSkillFiles(payload.to.projectPath);
    const res = await host.call<{ skill: UserSkillRecord }>("skills.transfer", payload);
    sendToRenderer(IPC.event.pluginChanged,{ reason: "skill" });
    return res;
  });

  /**
   * Show a skill document in the OS file manager. The level and project travel
   * with the id because `skills.read` falls back to the global directory when
   * they are absent, which never resolves a project-only document.
   */
  handle(
    IPC.invoke.skillReveal,
    async (payload: string | ({ id: string } & Partial<AgentCapabilityQuery>)) => {
      if (!host) throw new Error("host unavailable");
      const request = typeof payload === "string" ? { id: payload } : payload;
      requireLocalSkillFiles(request.projectPath);
      const res = await host.call<{ skill: UserSkillRecord | null }>("skills.read", request);
      const path = res.skill?.path;
      if (!path) throw new Error("skill not found");
      shell.showItemInFolder(stripWinLongPrefix(path));
      return { ok: true };
    },
  );

  // --- Subagents the user owns ----------------------------------------------

  handle(IPC.invoke.subagentSkillPreview, async ({ sourceKind }: { sourceKind: "file" | "dir" }) => {
    const currentHost = getHost();
    if (!currentHost) throw new Error("host unavailable");
    if (sourceKind !== "file" && sourceKind !== "dir") throw new Error("Invalid skill source kind");
    const picked = await dialog.showOpenDialog(sourceKind === "dir"
      ? { properties: ["openDirectory"] }
      : { properties: ["openFile"], filters: [{ name: "Markdown", extensions: ["md", "markdown"] }] });
    if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
    // Only the native picker supplies a path. The editor saves a one-use ID.
    if (getHost() !== currentHost) throw new Error("host changed during skill selection");
    return currentHost.call("agents.previewPrivateSkill", { path: picked.filePaths[0], sourceKind });
  });

  handle(IPC.invoke.subagentList, async () => {
    if (!host) throw new Error("host unavailable");
    return host.call("agents.list");
  });

  /**
   * The effective catalog: what `Task` would actually offer right now, merged
   * across builtin and registry documents. The renderer needs this to list the
   * shipped defaults and to name the definition that wins each handle.
   *
   * `builtins` carries a switched-off builtin too, with `enabled: false`, so the
   * page can keep its row and let the user turn it back on; `subagents` is the
   * delegation catalog and never lists one.
   */
  handle(IPC.invoke.subagentCatalog, async (query?: { sessionId?: string; mode: string }) => {
    let projectPath = (await optionalWorkspaceRoot()) ?? undefined;
    let mode = query?.mode;
    if (query?.sessionId) {
      const detail = await host?.call<{ session?: { mode?: string; projectPath?: string } }>("session.get", { id: query.sessionId, messageLimit: 1 });
      if (!detail?.session) throw new Error("Session is unavailable");
      mode = detail.session.mode ?? "agent";
      projectPath = detail.session.projectPath;
    }
    const legacy = mode && query?.sessionId ? await legacyPtcResources(host, modeCatalog, mode, query.sessionId) : undefined;
    const bundle = legacy ? legacy.bundle : mode && modeCatalog ? await currentModeBundle(modeCatalog, mode) : undefined;
    if (mode && (legacy || !isAgentLikeMode(mode))) {
      const definition = legacy ? legacy.state.ptcSnapshot : bundle && await modeCatalog?.definition(mode);
      const result = legacy?.state ?? (definition?.stages.length && query?.sessionId
        ? await host?.call<ModeRunResult>("modes.get", { sessionId: query.sessionId }) : undefined);
      const stageId = result?.run && result.run.modeId === mode && isModeRunOpen(result.run.state)
        ? result.run.stageId : definition?.stages[0]?.id;
      if (!definition || modePermissionFor(definition, stageId) !== "agent") {
        return { subagents: [], builtins: [], diagnostics: [], projectPath: projectPath ?? null };
      }
    }
    const disabled = await disabledBuiltinSubagents();
    const { definitions, builtins, diagnostics } = await sessionSubagents(bundle, async () => loadSubagentDefinitions(
      projectPath,
      {
        userDocuments: await activeUserSubagentDocuments(projectPath),
        disabledBuiltins: disabled,
      },
    ), mode ?? "agent");
    const off = new Set(disabled);
    return {
      subagents: definitions,
      builtins: builtins.map((definition) => ({
        ...definition,
        enabled: !off.has(definition.name),
      })),
      diagnostics,
      projectPath: projectPath ?? null,
    };
  });

  handle(IPC.invoke.subagentCreate, async (subagent: UserSubagentInput) => {
    if (!host) throw new Error("host unavailable");
    const res = await host.call("agents.create", { subagent });
    sendToRenderer(IPC.event.pluginChanged,{ reason: "subagent" });
    return res;
  });

  handle(
    IPC.invoke.subagentUpdate,
    async (payload: UserSubagentInput & { id: string }) => {
      if (!host) throw new Error("host unavailable");
      const { id, ...subagent } = payload;
      const res = await host.call("agents.update", { id, subagent });
      sendToRenderer(IPC.event.pluginChanged,{ reason: "subagent" });
      return res;
    },
  );

  handle(IPC.invoke.subagentRead, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    return host.call("agents.read", { id });
  });

  handle(IPC.invoke.subagentRemove, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    const res = await host.call("agents.remove", { id });
    sendToRenderer(IPC.event.pluginChanged,{ reason: "subagent" });
    return res;
  });

  handle(
    IPC.invoke.subagentSetEnabled,
    async (payload: { id: string; enabled: boolean }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("agents.setEnabled", payload);
      sendToRenderer(IPC.event.pluginChanged,{ reason: "subagent" });
      return res;
    },
  );

  /**
   * Turn one shipped default off, or back on. The row owns no document:
   * host-core keeps the handle in app-local state, and the exclusion lands on
   * the next catalog load — this prompt's catalog if it has not launched yet.
   */
  handle(
    IPC.invoke.subagentSetBuiltinEnabled,
    async (payload: { id: string; enabled: boolean }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("agents.setBuiltinEnabled", payload);
      sendToRenderer(IPC.event.pluginChanged, { reason: "subagent" });
      return res;
    },
  );

  handle(
    IPC.invoke.subagentSetScope,
    async (payload: { id: string; scope: ActivationScope }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("agents.setScope", payload);
      sendToRenderer(IPC.event.pluginChanged,{ reason: "subagent" });
      return res;
    },
  );

  /**
   * Show a definition document in the OS file manager. The path always comes
   * from the host registry: a renderer-supplied path is never handed to the
   * shell, so this channel cannot be used to reveal arbitrary locations.
   */
  handle(IPC.invoke.subagentReveal, async (payload: { id?: string; path?: string }) => {
    if (!host) throw new Error("host unavailable");
    if (!payload.id) throw new Error("subagent id required");
    const res = await host.call<{ subagent: UserSubagentRecord | null }>(
      "agents.read",
      { id: payload.id },
    );
    const path = res.subagent?.path;
    if (!path) throw new Error("subagent not found");
    shell.showItemInFolder(stripWinLongPrefix(path));
    return { ok: true };
  });

}
