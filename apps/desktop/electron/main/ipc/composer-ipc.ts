import { userMcpToolName } from "@pi-desktop/plugin-sdk";
import type { UserMcpRuntime, UserMcpWorkspaceOptions } from "../user-mcp";
import { IPC, composeMentionPrompt, findSkillMentions, type RemoteWorkspace, isActiveInProject, trustedExtensionCommandId, type ComposerCommand, type UserSkillRecord } from "@pi-desktop/shared";
import { builtinSkills } from "../builtin-skills";
import { builtinComposerCommands } from "../builtin-commands";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { PluginRuntime } from "../plugin-runtime";
import type { IpcRegistrar } from "./types";

type ComposerTemplateSource = "user" | "project";

type ComposerSession = { projectPath?: string; remoteWorkspace?: RemoteWorkspace; mode?: string };

export type ComposerIpcDependencies = {
  getComposerSession: (sessionId: string) => Promise<ComposerSession | undefined>;
  registrar: IpcRegistrar;
  plugins: PluginRuntime;
  userMcp?: Pick<UserMcpRuntime, "listRecords" | "listStatuses" | "toolsForProject">;
  refreshUserMcp?: (projectPath: string | null, options?: UserMcpWorkspaceOptions) => Promise<unknown>;
  agentExtensions: AgentExtensionBridge;
  optionalWorkspaceRoot: () => Promise<string | null>;
  activeUserSkills: (root?: string, binding?: RemoteWorkspace) => Promise<Array<{
    id: string;
    name: string;
    description?: string;
  }>>;
  disabledBuiltinSkills?: () => Promise<string[]>;
  /**
   * The current mode's private skills. Ids are mode-scoped (`mode:<mode>/<id>`),
   * so a same-named skill from another mode, a plugin or the global catalog is a
   * different entry and a disabled or moved one is simply absent.
   */
  modeSkills?: (mode: string, sessionId?: string) => Promise<Array<{
    id: string;
    name: string;
    description?: string;
  }>>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  loadComposerTemplatesCached: (root: string | null) => Promise<Array<{
    name: string;
    description?: string;
    argumentHint?: string;
    source?: ComposerTemplateSource;
  }>>;
};

export type ComposerCommandOptions = {
  /** Read skill metadata without assembling unrelated tools or connecting MCP. */
  skillsOnly?: boolean;
  /** The session runs on a remote host, so local-only builtin skills are left out. */
  remote?: boolean;
  /** From session.get, never from the renderer. */
  remoteWorkspace?: RemoteWorkspace;
  /**
   * Session mode whose private skills belong in the menu. Absent leaves the
   * list exactly as before: builtin, plugin and global user skills only.
   */
  mode?: string;
  /** A user Skill catalog the caller already holds, used instead of reading a fresh one. */
  userSkills?: ReadonlyArray<Pick<UserSkillRecord, "id" | "name" | "description">>;
  /** Session whose saved PTC resources scope the mode-private Skills. */
  sessionId?: string;
};

/** Where a running turn's user Skills come from (ADR remote-project-skills). */
export type TurnSkillSources = {
  /** The user Skills the admitted turn published; empty when it published none. */
  published: (sessionId: string, turnId: string) => UserSkillRecord[];
  /** The project's current catalog, read through the session's binding. */
  current: (projectPath: string, binding: RemoteWorkspace) => Promise<UserSkillRecord[]>;
};

export type ComposerCommandService = {
  buildComposerCommands: (
    root: string | null,
    options?: ComposerCommandOptions,
  ) => Promise<ComposerCommand[]>;
};

export function createComposerCommandService({
  plugins,
  userMcp,
  refreshUserMcp,
  agentExtensions,
  activeUserSkills,
  disabledBuiltinSkills = async () => [],
  modeSkills,
  pluginActiveInProject,
  loadComposerTemplatesCached,
}: Omit<ComposerIpcDependencies, "registrar" | "optionalWorkspaceRoot" | "getComposerSession">): ComposerCommandService {
  /**
   * Mode-private entries. A mode whose catalog cannot be read contributes
   * nothing: the menu is a convenience here, and the send-time resolver refuses
   * the stale id on its own (`loadModeSkillDocument`), so hiding is enough.
   */
  const loadModeSkillCommands = async (mode: string | undefined, sessionId?: string): Promise<ComposerCommand[]> => {
    if (!mode) return [];
    const skills = await modeSkills?.(mode, sessionId).catch(() => []);
    return (skills ?? []).flatMap((skill) => skill.id
      ? [{
          name: `skill:${skill.id}`,
          kind: "skill" as const,
          title: skill.name,
          ...(skill.description ? { description: skill.description } : {}),
          skillId: skill.id,
        }]
      : []);
  };
  const loadComposerSkillCommands = async (
    root: string | null,
    remoteProjectPath: string | undefined,
    { remote = false, remoteWorkspace, mode, sessionId, userSkills: snapshot }: ComposerCommandOptions,
  ): Promise<ComposerCommand[]> => {
    const builtins = builtinSkills({
      workspacePath: root,
      remote,
      pluginPaths: plugins.listLoaded().map((loaded) => loaded.path),
      disabledIds: await disabledBuiltinSkills(),
    });
    const pluginSkills = plugins
      .getSkills()
      .filter((skill) => pluginActiveInProject(skill.pluginId, root))
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      }));
    const userSkills = (snapshot ?? await activeUserSkills(remoteProjectPath ?? root ?? undefined, remoteWorkspace)).map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
    }));
    const seen = new Set<string>();
    const entries = [...builtins, ...pluginSkills, ...userSkills].flatMap((skill) => {
      if (!skill.id || seen.has(skill.id)) return [];
      seen.add(skill.id);
      return [
        {
          name: `skill:${skill.id}`,
          kind: "skill" as const,
          title: skill.name,
          ...(skill.description ? { description: skill.description } : {}),
          skillId: skill.id,
        },
      ];
    });
    // Mode-private entries come last and carry a mode-scoped id, so they never
    // collide with a builtin, plugin or global skill of the same local name.
    return [...entries, ...(await loadModeSkillCommands(mode, sessionId))];
  };

  const buildComposerCommands = async (
    project: string | null,
    options: ComposerCommandOptions = {},
  ): Promise<ComposerCommand[]> => {
    const remoteProjectPath = project?.startsWith("remote-project:") ? project : undefined;
    const remote = Boolean(remoteProjectPath || options.remoteWorkspace || options.remote);
    const root = remote ? null : project;
    if (options.skillsOnly) return loadComposerSkillCommands(root, remoteProjectPath, { ...options, remote });
    // #3351: MCP scope follows the session's project identity, including a
    // remote project or a legacy session's remote directory; only the stdio
    // process cwd resolves to home inside the user MCP runtime.
    const mcpProject = project ?? null;
    await refreshUserMcp?.(mcpProject, remote ? { remote: true } : undefined);
    await userMcp?.toolsForProject(mcpProject);
    const templates = await loadComposerTemplatesCached(root).catch(() => []);
    const templateCommands = templates.map((template) => ({
      name: template.name,
      kind: "template" as const,
      title: template.name,
      ...(template.description ? { description: template.description } : {}),
      ...(template.argumentHint ? { argumentHint: template.argumentHint } : {}),
      source: template.source,
    }));
    const pluginCommands = plugins
      .getCommands()
      .filter((command) => pluginActiveInProject(command.pluginId, root))
      .map((command) => ({
        name: command.id,
        kind: "plugin" as const,
        title: command.title,
        ...(command.category ? { description: command.category } : {}),
        id: command.id,
      }));
    const extensionCommands = agentExtensions.allCommands().map((command) => ({
      name: command.name,
      kind: "extension" as const,
      title: `/${command.name}`,
      description: command.description ?? command.extensionLabel,
      id: trustedExtensionCommandId(command.name),
    }));
    const skillCommands = await loadComposerSkillCommands(
      root,
      remoteProjectPath,
      { ...options, remote },
    ).catch(() => []);
    const statuses = userMcp?.listStatuses(mcpProject) ?? [];
    const ready = new Set(statuses
      .filter((status) => status.state === "ready" && status.toolCount > 0)
      .map((status) => status.serverId));
    const mcpCommands: ComposerCommand[] = (userMcp?.listRecords(mcpProject) ?? [])
      .filter((record) => ready.has(record.id) && isActiveInProject(record, mcpProject))
      .flatMap((record) => {
        const server: ComposerCommand = {
          name: `mcp:${encodeURIComponent(record.id)}`,
          kind: "mcp",
          title: record.label,
          mcpServerId: record.id,
        };
        const names = statuses.find(status => status.serverId === record.id)?.toolNames ?? [];
        return [server, ...[...new Set(names)].map(toolName => ({
          ...server,
          name: `${server.name}:${encodeURIComponent(toolName)}`,
          mcpToolName: userMcpToolName(record.id, toolName),
        }))];
      });
    const merged = new Map<string, ComposerCommand>();
    for (const command of [
      ...builtinComposerCommands(),
      ...templateCommands,
      ...pluginCommands,
      ...extensionCommands,
      ...mcpCommands,
      ...skillCommands,
    ]) {
      if (!merged.has(command.name)) merged.set(command.name, command);
    }
    return [...merged.values()];
  };

  return { buildComposerCommands };
}

/**
 * A prompt in a remote project resolves its Skill mentions against what its
 * own turn published, the catalog that turn's `Skill` tool reads, never one
 * refreshed after the launch took its snapshot.
 */
export function turnSkillCatalog(
  session: ComposerSession, sources: TurnSkillSources, turn: { sessionId: string; turnId: string },
): Pick<ComposerCommandOptions, "userSkills"> {
  return session.remoteWorkspace && session.projectPath?.startsWith("remote-project:")
    ? { userSkills: sources.published(turn.sessionId, turn.turnId) }
    : {};
}

/**
 * The session's project identity, kept even for a legacy remote directory.
 * Callers pass remote-ness alongside it, and the composer uses the identity for
 * MCP scope while every local filesystem lookup stays on `root`.
 */
export function composerProject(session: ComposerSession): string | null {
  return session.projectPath?.trim() || null;
}

function isRemoteProjectSession(session: ComposerSession | undefined): session is ComposerSession {
  return Boolean(session?.remoteWorkspace || session?.projectPath?.trim().startsWith("remote-project:"));
}

export function commandMentions(content: string, commands: ComposerCommand[]) {
  const first = content.match(/^\/(\S+)/)?.[1];
  if (first && commands.some(item => item.name === first && item.kind !== "skill")) return null;
  return findSkillMentions(content, new Map(commands.flatMap(item =>
    item.kind === "skill" && item.skillId ? [[item.name, item.skillId] as const] : [],
  )));
}

/**
 * Steering offers what the menu shows, the project's current catalog, but the
 * running turn's `Skill` tool reads only what that turn published. A selected
 * user Skill whose source differs (added, moved, now shadowed, removed or
 * disabled) is refused instead of loading a different document from the one
 * the user picked or degrading to plain text.
 */
export async function expandSteeringSkills(
  content: string, service: ComposerCommandService, session: ComposerSession | undefined,
  workspace: RemoteWorkspace | undefined, sources: TurnSkillSources, turn: { sessionId: string; turnId: string },
) {
  const projectPath = session?.projectPath;
  if (!workspace || !projectPath?.startsWith("remote-project:") || !/(^|\s)\/skill:\S/.test(content)) return null;
  if (workspace.hostKey !== session?.remoteWorkspace?.hostKey || workspace.path !== session.remoteWorkspace?.path) {
    return null;
  }
  const current = await sources.current(projectPath, workspace);
  const published = new Map(sources.published(turn.sessionId, turn.turnId).map((item) => [item.id, item]));
  // A Skill the turn published but the current catalog lost (removed or
  // disabled) must still be recognized as a mention, so it is refused below
  // instead of reaching the running turn as plain text.
  const withdrawn = [...published.values()].filter((item) => !current.some((entry) => entry.id === item.id));
  const commands = await service.buildComposerCommands(composerProject(session), {
    remoteWorkspace: workspace, mode: session.mode, userSkills: [...current, ...withdrawn],
  });
  const skillMentions = commandMentions(content, commands);
  if (!skillMentions?.length) return null;
  for (const mention of skillMentions) {
    const selected = current.find((item) => item.id === mention.id);
    const source = published.get(mention.id);
    if (selected ? !source || source.level !== selected.level || source.path !== selected.path || source.name !== selected.name : source !== undefined) {
      throw Object.assign(
        new Error(`Skill "${mention.id}" changed after this turn started. Send it again once the turn ends.`),
        { errorCode: "SKILL_SOURCE_CHANGED" },
      );
    }
  }
  return { command: content, skillMentions, expanded: composeMentionPrompt(content, skillMentions, []) };
}

export function registerComposerIpc({
  registrar,
  getComposerSession,
  optionalWorkspaceRoot,
  ...serviceDependencies
}: ComposerIpcDependencies): ComposerCommandService {
  const service = createComposerCommandService(serviceDependencies);
  registrar.handle(IPC.invoke.composerCommands, async (query?: { mode?: string; sessionId?: string; skillsOnly?: boolean }) => {
    const id = query?.sessionId;
    if (id !== undefined && (typeof id !== "string" || !id.trim())) throw new Error("Invalid session id");
    const session = id ? await getComposerSession(id) : undefined;
    if (id && !session) throw new Error("Session not found");
    // Only a remote project reads through its session; a local session keeps
    // the window workspace the send path also expands templates against.
    const root = isRemoteProjectSession(session) ? composerProject(session) : await optionalWorkspaceRoot();
    const mode = typeof query?.mode === "string" && query.mode ? query.mode : undefined;
    const sessionId = mode === "ptc" && typeof query?.sessionId === "string" ? query.sessionId : undefined;
    return {
      commands: await service.buildComposerCommands(root, { mode, sessionId, remoteWorkspace: session?.remoteWorkspace, skillsOnly: query?.skillsOnly === true }),
    };
  });
  return service;
}
