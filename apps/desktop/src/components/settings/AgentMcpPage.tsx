import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  GLOBAL_SCOPE,
  type AgentCapabilityLevel,
  type McpServerRecord,
  type McpServerStatus,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteClient } from "../../lib/client-surface";
import { useRemoteMcpLogin } from "./useRemoteMcpLogin";
import {
  capabilityQuery,
  deriveProjectOverrides,
  type CapabilityOverride,
} from "../../lib/capability-scope";
import { useAppStore } from "../../stores/app-store";
import { useHostCollection } from "../../hooks/use-host-collection";
import { useRowBusy } from "../../hooks/use-row-busy";
import { mcpOAuthErrorTranslationKey } from "../../lib/mcp-oauth-error";
import {
  AgentCapabilityPage,
  AgentProjectPicker,
  CapabilityButton,
  CapabilityEmpty,
  CapabilityGroupHeader,
  CapabilityPanel,
  CapabilityRow,
  CapabilityRowMenu,
  CapabilityToggle,
  CapabilityToolbar,
  matchesCapabilitySearch,
  projectDisplayName,
  useAgentProjects,
  useArmedDelete,
  type CapabilityFilter,
  type CapabilityMenuItem,
} from "./AgentCapabilityLayout";
import {
  draftFromRecord,
  draftToInput,
  emptyMcpDraft,
  McpEditorSheet,
  type McpDraft,
} from "../extensions/McpEditorSheet";
import { McpMarketPanel } from "./McpMarketPanel";
import { AgentMcpImportPanel } from "../../features/settings/imports/AgentMcpImportPanel";
import { ImportToggleButton } from "../../features/settings/import-workbench";
import {
  IconArrowUpDown,
  IconKey,
  IconPencil,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconServer,
  IconTerminal,
  IconTrash,
} from "../icons";
import { TooltipButton, cx } from "../ui";

const GLOBAL_MCP_PATH = "~/.agents/servers";

function projectMcpPath(projectPath: string | null): string {
  return projectPath ? `${projectPath}/.agents/servers` : "<project-root>/.agents/servers";
}

/**
 * Runtime status comes from the effective session list: when the viewed
 * project reuses a global id, host-side admission keeps only the project
 * definition, so every status under that id belongs to the project row and
 * the shadowed global row has no runtime state of its own (#2734).
 */
function statusFor(
  statuses: readonly McpServerStatus[],
  server: McpServerRecord,
  shadowedByProject: boolean,
): McpServerStatus | undefined {
  if (shadowedByProject) return undefined;
  return statuses.find((status) => status.serverId === server.id);
}

type McpEditorState = {
  draft: McpDraft;
  editing: McpServerRecord | null;
  level: AgentCapabilityLevel;
  projectPath?: string;
};

type McpCollection = {
  global: McpServerRecord[];
  project: McpServerRecord[];
  statuses: McpServerStatus[];
  /** Stored per-project overrides on global rows, from the accepted fetch. */
  globalOverrides: Record<string, CapabilityOverride>;
};

const EMPTY_MCP_COLLECTION: McpCollection = {
  global: [],
  project: [],
  statuses: [],
  globalOverrides: {},
};

export function AgentMcpPage() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const { selectedProjectPath, setSelectedProjectPath, options } = useAgentProjects();
  const fetchServers = useCallback(async (): Promise<McpCollection> => {
    // The global list omits the selected project on purpose: its rows read the
    // global default, the same scope the switch writes, so the two can never
    // disagree (#1957). The project-scoped global query runs beside it only to
    // surface stored overrides: the runtime gives them precedence, so a stale
    // one written by the old UI must stay visible and resettable, not hidden.
    const [global, project, globalEffective] = await Promise.all([
      api.listMcpServers({ level: "global" }),
      selectedProjectPath
        ? api.listMcpServers({ level: "project", projectPath: selectedProjectPath })
        : Promise.resolve({
            servers: [] as McpServerRecord[],
            statuses: [] as McpServerStatus[],
          }),
      selectedProjectPath
        ? api.listMcpServers({ level: "global", projectPath: selectedProjectPath })
        : Promise.resolve({
            servers: [] as McpServerRecord[],
            statuses: [] as McpServerStatus[],
          }),
    ]);
    // The derived map rides inside the collection: useHostCollection only
    // accepts the newest request, so a late stale fetch can never repaint the
    // override badges of the project the reader has since switched to.
    return {
      global: global.servers ?? [],
      project: project.servers ?? [],
      // The open workspace can differ from the project being viewed here, and
      // over-cap admission is per workspace (#2734): global-row statuses must
      // come from the project-scoped fetch, which names the viewed project.
      statuses: [
        ...((selectedProjectPath ? globalEffective : global).statuses ?? []),
        ...(project.statuses ?? []),
      ],
      globalOverrides: selectedProjectPath
        ? Object.fromEntries(
            deriveProjectOverrides(global.servers ?? [], globalEffective.servers ?? []),
          )
        : {},
    };
  }, [selectedProjectPath]);
  const {
    data: { global: globalServers, project: projectServers, statuses, globalOverrides },
    setData: setServers,
    loading,
    refreshing,
    reload: load,
  } = useHostCollection(fetchServers, EMPTY_MCP_COLLECTION, (error) =>
    showToast(error instanceof Error ? error.message : String(error), { variant: "error" }),
  );
  const setStatuses = (update: (current: McpServerStatus[]) => McpServerStatus[]) =>
    setServers((current) => ({ ...current, statuses: update(current.statuses) }));
  const [filter, setFilter] = useState<CapabilityFilter>("all");
  const [importOpen, setImportOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rowBusy = useRowBusy();
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editor, setEditor] = useState<McpEditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [authorizingId, setAuthorizingId] = useState<string | null>(null);
  const pendingOAuthRef = useRef<{ unsubscribe: () => void } | null>(null);

  useEffect(() => {
    return () => {
      pendingOAuthRef.current?.unsubscribe();
      pendingOAuthRef.current = null;
    };
  }, []);
  const [view, setView] = useState<"servers" | "market">("servers");
  const { armed, setArmed } = useArmedDelete();

  const rowKey = (level: AgentCapabilityLevel, id: string) => `${level}:${id}`;
  const levelQuery = (level: AgentCapabilityLevel) =>
    capabilityQuery(level, selectedProjectPath);

  const patchRow = (
    level: AgentCapabilityLevel,
    id: string,
    patch: Partial<McpServerRecord>,
  ) => {
    setServers((current) => ({
      ...current,
      [level]: current[level].map((row) => (row.id === id ? { ...row, ...patch } : row)),
    }));
  };

  /** All is a visibility filter; a selected project owns new definitions. */
  const targetLevel: AgentCapabilityLevel = filter === "project" || (filter === "all" && selectedProjectPath)
    ? "project"
    : "global";

  const openCreate = () => {
    if (targetLevel === "project" && !selectedProjectPath) {
      showToast(t("settings.selectProjectFirst"), { variant: "error" });
      return;
    }
    setEditor({
      draft: {
        ...emptyMcpDraft(),
        scope:
          targetLevel === "global"
            ? GLOBAL_SCOPE
            : { mode: "projects", projects: [selectedProjectPath!] },
      },
      editing: null,
      level: targetLevel,
      ...(targetLevel === "project" && selectedProjectPath ? { projectPath: selectedProjectPath } : {}),
    });
  };

  const openEdit = (server: McpServerRecord, level: AgentCapabilityLevel) => {
    setMenuFor(null);
    setEditor({ draft: draftFromRecord(server), editing: server, level, projectPath: server.projectPath });
  };

  const save = async () => {
    if (!editor) return;
    const projectPath = editor.level === "project" ? editor.projectPath : undefined;
    if (editor.level === "project" && !projectPath) {
      showToast(t("settings.selectProjectFirst"), { variant: "error" });
      return;
    }
    const candidateId = editor.draft.id.trim();
    const candidateLabel = editor.draft.label.trim().toLocaleLowerCase();
    setSaving(true);
    try {
      // 保存校验跟随编辑器的归属，并读取最新列表，避免页面切换后的记录误拦截。
      const { servers } = await api.listMcpServers({ level: editor.level, projectPath });
      const sameLevel = servers.some(
        (server) =>
          server.id !== editor.editing?.id &&
          (server.id === candidateId ||
            (!!candidateLabel && server.label.trim().toLocaleLowerCase() === candidateLabel)),
      );
      if (sameLevel) {
        showToast(t("settings.mcpDuplicate"), { variant: "error" });
        return;
      }
      await api.upsertMcpServer(draftToInput(editor.draft, { level: editor.level, projectPath }));
      await load();
      showToast(
        t(editor.editing ? "settings.mcpSaved" : "settings.mcpAdded", {
          name: editor.draft.label || editor.draft.id,
        }),
        { variant: "success" },
      );
      setEditor(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (server: McpServerRecord, level: AgentCapabilityLevel) => {
    const key = rowKey(level, server.id);
    if (!rowBusy.begin(key)) return;
    const next = !server.enabled;
    // Flip locally first: the host is the authority, but a round-trip of latency
    // on a switch reads as a broken control.
    patchRow(level, server.id, { enabled: next });
    try {
      // The switch writes the row's own level scope: a global server records
      // the global default, a project row records that project's override.
      await api.setMcpServerEnabled(server.id, next, levelQuery(level));
      showToast(
        t(next ? "settings.capabilityEnabled" : "settings.capabilityDisabled", {
          name: server.label || server.id,
        }),
        { variant: "success" },
      );
    } catch (error) {
      patchRow(level, server.id, { enabled: server.enabled });
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      rowBusy.end(key);
    }
  };

  // A stored per-project override keeps runtime precedence over the global
  // default, so it has to be visible and clearable, never just hidden. Writing
  // the current default under the project's scope removes the key: the host
  // drops a per-project entry whose value matches the default.
  const resetProjectOverride = async (server: McpServerRecord) => {
    if (!selectedProjectPath) return;
    const key = rowKey("global", server.id);
    if (!rowBusy.begin(key)) return;
    try {
      await api.setMcpServerEnabled(server.id, server.enabled, {
        level: "global",
        projectPath: selectedProjectPath,
      });
      showToast(
        t("settings.capabilityOverrideReset", { name: server.label || server.id }),
        { variant: "success" },
      );
      await load();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      rowBusy.end(key);
    }
  };

  const testConnection = async (server: McpServerRecord, level: AgentCapabilityLevel) => {
    if (testingId) return;
    setTestingId(server.id);
    try {
      const result = await api.testMcpServer(server.id, {
        level,
        ...(level === "project" && selectedProjectPath
          ? { projectPath: selectedProjectPath }
          : {}),
      });
      // Test and OAuth results carry probe state only; keep the over-cap flag
      // from the last session assembly so the badge cannot flicker away (#2734).
      setStatuses((current) => [
        ...current.filter((status) => status.serverId !== server.id),
        {
          ...result.status,
          skippedOverCap:
            current.find((status) => status.serverId === server.id)?.skippedOverCap,
        },
      ]);
      if (result.status.state === "ready") {
        showToast(t("extensions.mcp.testReady", { count: result.status.toolCount }), {
          variant: "success",
        });
      } else if (result.status.authRequired) {
        showToast(t("extensions.mcp.authRequired"), { variant: "error" });
      } else if (result.status.state === "failed") {
        showToast(result.status.message || t("extensions.mcp.testFailed"), { variant: "error" });
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setTestingId(null);
    }
  };

  const remoteLogin = useRemoteMcpLogin(() => {
    showToast(t("extensions.mcp.oauthBadge"), { variant: "success" });
    void load();
  });
  const authorizeServer = async (server: McpServerRecord, level: AgentCapabilityLevel) => {
    if (authorizingId || pendingOAuthRef.current) return;
    if (isRemoteClient()) return remoteLogin.start(server, levelQuery(level));
    setAuthorizingId(server.id);
    let activeLoginId: string | null = null;
    let unsubscribed = false;
    let unsubscribe = () => {};

    const finish = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      unsubscribe();
      if (pendingOAuthRef.current?.unsubscribe === unsubscribe) {
        pendingOAuthRef.current = null;
      }
    };

    const cleanup = () => {
      finish();
      setAuthorizingId(null);
    };

    unsubscribe = api.onMcpOAuth((event) => {
      if (activeLoginId && event.loginId !== activeLoginId) return;
      if (event.serverId !== server.id) return;

      if (event.kind === "done") {
        // Keep the over-cap flag from the last session assembly (#2734).
        setStatuses((current) => [
          ...current.filter((status) => status.serverId !== server.id),
          {
            ...event.status,
            skippedOverCap:
              current.find((status) => status.serverId === server.id)?.skippedOverCap,
          },
        ]);
        showToast(t("extensions.mcp.authReady", { count: event.status.toolCount }), {
          variant: "success",
        });
        cleanup();
      } else if (event.kind === "error") {
        const errorKey = mcpOAuthErrorTranslationKey(event.errorCode);
        showToast(
          (errorKey && t(errorKey)) || event.message || t("extensions.mcp.authFailed"),
          { variant: "error" },
        );
        cleanup();
      } else if (event.kind === "cancelled") {
        cleanup();
      }
    });
    pendingOAuthRef.current = { unsubscribe };

    try {
      showToast(t("extensions.mcp.authorizing"), { variant: "info" });
      const result = await api.startMcpOAuth(server.id, {
        level,
        ...(level === "project" && selectedProjectPath
          ? { projectPath: selectedProjectPath }
          : {}),
      });
      activeLoginId = result.loginId;
      if (!result.ok) {
        showToast(t("extensions.mcp.authFailed"), { variant: "error" });
        cleanup();
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
      cleanup();
    }
  };

  const remove = async (server: McpServerRecord, level: AgentCapabilityLevel) => {
    const key = rowKey(level, server.id);
    if (!rowBusy.begin(key)) return;
    try {
      await api.removeMcpServer(server.id, levelQuery(level));
      await load();
      showToast(t("settings.capabilityDeleted", { name: server.label || server.id }), {
        variant: "success",
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      rowBusy.end(key);
      setArmed(null);
    }
  };

  const visible = useMemo(() => {
    const match = (server: McpServerRecord) =>
      matchesCapabilitySearch(
        search,
        server.label,
        server.id,
        server.description,
        server.transport === "http" ? server.url : server.command,
      );
    return {
      global: globalServers.filter(match),
      project: projectServers.filter(match),
    };
  }, [globalServers, projectServers, search]);

  const counts = {
    all: visible.global.length + visible.project.length,
    global: visible.global.length,
    project: visible.project.length,
  };

  const projectName = useMemo(
    () =>
      options.find((project) => project.path === selectedProjectPath)?.name ??
      (selectedProjectPath ? projectDisplayName(selectedProjectPath) : undefined),
    [options, selectedProjectPath],
  );

  /** Where a move sends a row, named the way the toast should say it. */
  const moveTarget: Partial<Record<AgentCapabilityLevel, string>> = {
    global: t("settings.globalLevel"),
    project: selectedProjectPath
      ? `${t("settings.projectLevel")} · ${projectName ?? projectDisplayName(selectedProjectPath)}`
      : undefined,
  };

  /**
   * Move one row to the other level. The project picker owns the destination,
   * so the same action reads "Move into <project>" on a global row and "Move to
   * Global" on a project one.
   *
   * The host moves the document rather than copying it, and a destination that
   * already holds the id or name renames the arriving server, so the toast
   * reports the new name instead of pretending the id survived.
   */
  const move = async (server: McpServerRecord, level: AgentCapabilityLevel) => {
    const to: AgentCapabilityLevel = level === "global" ? "project" : "global";
    const target = moveTarget[to];
    if (!target) {
      showToast(t("settings.selectProjectFirst"), { variant: "error" });
      return;
    }
    const key = rowKey(level, server.id);
    if (!rowBusy.begin(key)) return;
    try {
      const result = await api.transferMcpServer({
        id: server.id,
        from: levelQuery(level),
        to: levelQuery(to),
      });
      await load();
      const name = server.label || server.id;
      const arrived = result.server;
      showToast(
        arrived && arrived.id !== server.id
          ? t("settings.capabilityMovedRenamed", {
              name,
              target,
              newName: arrived.label || arrived.id,
            })
          : t("settings.capabilityMoved", { name, target }),
        { variant: "success" },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      rowBusy.end(key);
    }
  };

  const renderRow = (server: McpServerRecord, level: AgentCapabilityLevel) => {
    const key = rowKey(level, server.id);
    const name = server.label || server.id;
    const shadowed =
      level === "global" && projectServers.some((item) => item.id === server.id);
    const status = statusFor(statuses, server, shadowed);
    const busy = rowBusy.isBusy(key);
    const testing = testingId === server.id;
    const authorizing = authorizingId === server.id;
    const isArmed = armed === key;
    const isHttp = server.transport === "http";
    const hasAuthHeader = Boolean(
      server.headers &&
      Object.keys(server.headers).some((k) => k.toLowerCase() === "authorization"),
    );
    const isOAuth = isHttp && (Boolean(status?.hasOauth) || !hasAuthHeader);
    const needsAuth =
      isHttp &&
      !hasAuthHeader &&
      Boolean(status?.authRequired);
    const items: CapabilityMenuItem[] = [
      {
        key: "test",
        label: t("extensions.mcp.test"),
        icon: <IconPlay size={14} />,
        disabled: testing || authorizing,
        onSelect: () => {
          setMenuFor(null);
          void testConnection(server, level);
        },
      },
      ...(isOAuth
        ? [
            {
              key: "authorize",
              label: status?.hasOauth
                ? t("extensions.mcp.reauthorize")
                : t("extensions.mcp.authorize"),
              icon: <IconKey size={14} />,
              disabled: testing || authorizing,
              onSelect: () => {
                setMenuFor(null);
                void authorizeServer(server, level);
              },
            } satisfies CapabilityMenuItem,
          ]
        : []),
      ...(level === "global" && selectedProjectPath && globalOverrides[server.id]
        ? [
            {
              key: "reset-override",
              label: t("settings.capabilityOverrideResetItem"),
              icon: <IconRefresh size={14} />,
              disabled: busy,
              onSelect: () => {
                setMenuFor(null);
                void resetProjectOverride(server);
              },
            } satisfies CapabilityMenuItem,
          ]
        : []),
      /**
       * A move needs a destination, so a global row offers it only while the
       * picker names a project; a project row always has Global to go back to.
       */
      ...(moveTarget[level === "global" ? "project" : "global"]
        ? [
            {
              key: "move",
              label:
                level === "global"
                  ? t("settings.capabilityMoveToProject", {
                      project:
                        projectName ?? projectDisplayName(selectedProjectPath ?? ""),
                    })
                  : t("settings.capabilityMoveToGlobal"),
              icon: <IconArrowUpDown size={14} />,
              onSelect: () => {
                setMenuFor(null);
                void move(server, level);
              },
            } satisfies CapabilityMenuItem,
          ]
        : []),
      {
        key: "remove",
        label: isArmed ? t("settings.capabilityRemoveConfirm") : t("extensions.mcp.remove"),
        icon: <IconTrash size={14} />,
        danger: true,
        onSelect: () => {
          if (isArmed) {
            setMenuFor(null);
            void remove(server, level);
          } else {
            setArmed(key);
          }
        },
      },
    ];
    return (
      <CapabilityRow
        key={key}
        glyph={server.transport === "http" ? <IconServer size={16} /> : <IconTerminal size={16} />}
        glyphState={status?.state}
        name={name}
        off={!server.enabled}
        menuOpen={menuFor === key}
        command={server.transport === "http" ? server.url : server.command}
        badges={
          <>
            <span className="agent-capability-badge is-level">
              {level === "global"
                ? t("settings.capabilityFilterGlobal")
                : t("settings.capabilityFilterProject")}
            </span>
            {level === "global" && selectedProjectPath && globalOverrides[server.id] ? (
              <span className="agent-capability-badge is-override">
                {globalOverrides[server.id] === "off"
                  ? t("settings.capabilityOverrideOff")
                  : t("settings.capabilityOverrideOn")}
              </span>
            ) : null}
            <span className="agent-capability-badge">
              {server.transport === "http"
                ? t("settings.transportHttp")
                : t("settings.transportStdio")}
            </span>
            {status && status.state !== "idle" ? (
              <span className={cx("agent-capability-badge", "is-status", `is-${status.state}`)}>
                <span className="agent-capability-status-dot" aria-hidden="true" />
                {status.state === "ready"
                  ? t("extensions.mcp.toolCount", { count: status.toolCount })
                  : t(`extensions.mcp.state.${status.state}`)}
              </span>
            ) : null}
            {status?.skippedOverCap ? (
              // Not a transport failure: the server may even be connected for
              // another workspace. What failed is this project's admission.
              <span className="agent-capability-badge is-status is-over-cap">
                {t("settings.mcpSkippedOverCap")}
              </span>
            ) : null}
            {needsAuth ? (
              <span className="agent-capability-badge is-status is-failed">
                {t("extensions.mcp.authRequired")}
              </span>
            ) : status?.hasOauth ? (
              <span className="agent-capability-badge is-status is-ready">
                {t("extensions.mcp.oauthBadge")}
              </span>
            ) : null}
          </>
        }
        description={server.description || t("settings.noCapabilityDescription")}
        actions={
          <>
            {needsAuth ? (
              <TooltipButton
                type="button"
                className="settings-icon-button is-action-highlight"
                ariaLabel={t("extensions.mcp.authorize")}
                tooltip={authorizing ? t("extensions.mcp.authorizing") : t("extensions.mcp.authorize")}
                disabled={busy || authorizing}
                onClick={() => void authorizeServer(server, level)}
              >
                <IconKey size={15} />
              </TooltipButton>
            ) : null}
            <TooltipButton
              type="button"
              className="settings-icon-button"
              ariaLabel={t("settings.editMcpOf", { name })}
              tooltip={t("settings.editMcp")}
              disabled={busy}
              onClick={() => openEdit(server, level)}
            >
              <IconPencil size={15} />
            </TooltipButton>
            <CapabilityRowMenu
              label={t("extensions.mcp.rowActions", { name })}
              items={items}
              disabled={busy}
              open={menuFor === key}
              onOpenChange={(open) => {
                setMenuFor(open ? key : null);
                if (!open) setArmed(null);
              }}
            />
            <CapabilityToggle
              checked={server.enabled}
              busy={busy || testing}
              label={t("settings.toggleCapability", { name })}
              onChange={() => void toggle(server, level)}
            />
          </>
        }
      />
    );
  };

  const showGlobal = filter !== "project";
  const showProject = filter !== "global";
  const addButton = (
    <CapabilityButton
      variant="primary"
      title={
        targetLevel === "project"
          ? t("settings.capabilityCreateInProject")
          : t("settings.capabilityCreateInGlobal")
      }
      onClick={openCreate}
    >
      <IconPlus size={14} />
      {t("settings.addMcp")}
    </CapabilityButton>
  );

  const marketButton = (
    <CapabilityButton
      disabled={targetLevel === "project" && !selectedProjectPath}
      onClick={() => setView("market")}
    >
      <IconServer size={14} />
      {t("settings.mcpMarket.browse")}
    </CapabilityButton>
  );

  if (view === "market") {
    return (
      <McpMarketPanel
        level={targetLevel}
        projectPath={targetLevel === "project" ? selectedProjectPath ?? undefined : undefined}
        installedIds={(targetLevel === "project" ? projectServers : globalServers).map((server) => server.id)}
        onBack={() => {
          setView("servers");
          void load();
        }}
        onInstalled={() => {
          setView("servers");
          void load();
        }}
      />
    );
  }

  const editing = editor?.editing ?? null;
  const editingShadowed =
    !!editing &&
    editor?.level === "global" &&
    projectServers.some((item) => item.id === editing.id);

  return (
    <AgentCapabilityPage
      toolbar={
        <CapabilityToolbar
          filter={filter}
          onFilterChange={setFilter}
          counts={counts}
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder={t("extensions.mcp.searchPlaceholder")}
          projectPicker={
            <AgentProjectPicker
              value={selectedProjectPath}
              options={options}
              label={t("settings.selectProject")}
              onChange={setSelectedProjectPath}
            />
          }
          actions={
            <>
              <ImportToggleButton
                open={importOpen}
                controls="agent-mcp-import-panel"
                label={t("settings.importMcpFromTools")}
                disabled={targetLevel === "project" && !selectedProjectPath}
                onClick={() => setImportOpen((current) => !current)}
              />
              {addButton}
              {marketButton}
            </>
          }
        />
      }
    >
      <section
        id="agent-mcp-import-panel"
        className="settings-card-block import-inline-section"
        hidden={!importOpen}
      >
        <div className="settings-card-heading-line">
          <h3 className="settings-card-heading">
            {t("settings.importAgentMcpTitle")}
          </h3>
        </div>
        <div className="import-inline-workbench">
          <AgentMcpImportPanel
            key={`${targetLevel}:${targetLevel === "project" ? selectedProjectPath ?? "" : ""}`}
            level={targetLevel}
            projectPath={targetLevel === "project" ? selectedProjectPath ?? undefined : undefined}
            onImported={load}
          />
        </div>
      </section>

      <CapabilityPanel
        loading={loading}
        refreshing={refreshing}
        loadingLabel={t("settings.loadingCapabilities")}
      >
        {counts.all === 0 && search.trim() ? (
          <CapabilityEmpty
            message={t("settings.capabilityNoMatches")}
            icon={<IconServer size={18} />}
          />
        ) : (
          <>
            {showGlobal ? (
              <>
                <CapabilityGroupHeader
                  label={t("settings.globalLevel")}
                  path={GLOBAL_MCP_PATH}
                  count={visible.global.length}
                />
                {visible.global.length === 0 ? (
                  <CapabilityEmpty
                    message={t("settings.mcpEmpty")}
                    icon={<IconServer size={18} />}
                    action={addButton}
                  />
                ) : (
                  visible.global.map((server) => renderRow(server, "global"))
                )}
              </>
            ) : null}
            {showProject ? (
              <>
                <CapabilityGroupHeader
                  label={t("settings.projectLevel")}
                  path={projectMcpPath(selectedProjectPath)}
                  count={visible.project.length}
                />
                {!selectedProjectPath ? (
                  <CapabilityEmpty message={t("settings.selectProjectFirst")} />
                ) : visible.project.length === 0 ? (
                  <CapabilityEmpty
                    message={t("settings.mcpEmpty")}
                    icon={<IconServer size={18} />}
                  />
                ) : (
                  visible.project.map((server) => renderRow(server, "project"))
                )}
              </>
            ) : null}
          </>
        )}
      </CapabilityPanel>

      {editor ? (
        <McpEditorSheet
          draft={editor.draft}
          setDraft={(draft) => setEditor((current) => (current ? { ...current, draft } : current))}
          editing={editor.editing}
          saving={saving}
          status={editor.editing ? statusFor(statuses, editor.editing, editingShadowed) : undefined}
          testing={testingId === editor.editing?.id}
          projects={[]}
          currentProjectPath={editor.projectPath ?? selectedProjectPath}
          managementLevel={editor.level}
          managementProjectName={projectName}
          onClose={() => {
            if (!saving && !testingId) setEditor(null);
          }}
          onSave={() => void save()}
          onTest={() => {
            if (editor.editing) void testConnection(editor.editing, editor.level);
          }}
        />
      ) : null}
      {remoteLogin.dialog}
    </AgentCapabilityPage>
  );
}
