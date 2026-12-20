import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BackgroundTaskOutput, BackgroundTaskSummary } from "../lib/api";
import { requestSubagentStop, useStops } from "../lib/subagent-stops";
import { Button } from "./ui";
import { IconArrowDown, IconChevronDown, IconChevronUp } from "./icons";
import { SubagentsPanel } from "./TaskDockSubagentsPanel";
import { todoProgress } from "./TodoDock";
import { TodoTimeline } from "./TodoTimeline";
import { useAppStore } from "../stores/app-store";
import { useBackgroundTasks } from "../features/chat/background-tasks/useBackgroundTasks";
import { useLiveSubagents } from "../features/chat/subagents/live-subagents-store";
import { useSessionTodosRecovery } from "../features/chat/todos/useSessionTodosRecovery";
import { useModesStore } from "../features/modes/modes-store";
import { modeOverlayVisibility } from "../features/modes/mode-run-model";

const FOLLOW_THRESHOLD_PX = 24;

/**
 * The open modes select which progress surfaces share the dock.
 */
export function TaskDock({ sessionId }: { sessionId: string }) {
  const runs = useModesStore((state) => state.runs[sessionId]);
  const overlays = runs?.length ? runs.map(modeOverlayVisibility) : [modeOverlayVisibility(null)];
  const todo = overlays.some((row) => row.todo);
  const background = overlays.some((row) => row.background);
  if (!todo && !background) return null;
  return <TaskDockPanel key={sessionId} sessionId={sessionId} showTodo={todo} showBackground={background} />;
}

function TaskDockPanel({ sessionId, showTodo, showBackground }: { sessionId: string; showTodo: boolean; showBackground: boolean }) {
  const { t } = useTranslation();
  const snapshot = useAppStore((state) => state.sessionTodos[sessionId]);
  const sessionRunning = useAppStore((state) => state.runningSessions[sessionId] ?? false);
  const openSubagentTab = useAppStore((state) => state.openSubagentTab);
  const activeWorkPanelTabId = useAppStore((state) =>
    state.workPanelOpen ? state.activeWorkPanelTabId : null,
  );
  const panelId = useId();
  const [hideCompleted, setHideCompleted] = useState(false);

  useSessionTodosRecovery(sessionId);

  const todos = showTodo ? snapshot?.todos ?? [] : [];
  const subagents = useLiveSubagents(showBackground ? sessionId : null);

  const hasTodo = todos.length > 0;
  const hasSubagents = subagents.length > 0;

  const progress = useMemo(
    () => (hasTodo ? todoProgress(todos, t) : null),
    [hasTodo, todos, t],
  );

  const {
    tasks: sessionTasks,
    activeTab,
    openTasksTab,
    openSubagentsTab,
    openTodoTab,
    collapsed,
    setCollapsed,
    badge,
    badgeText,
    subagentBadge,
    subagentBadgeText,
    expandedId,
    output,
    toggleOutput,
    stop,
    remove,
    error: taskError,
    stoppingIds,
  } = useBackgroundTasks(sessionId, todos, subagents);

  const tasks = showBackground ? sessionTasks : [];
  const error = showBackground ? taskError : undefined;
  const hasTasks = tasks.length > 0;
  const runningTasks = tasks.filter((task) => task.state === "running").length;
  const runningSubagents = subagents.filter((s) => s.status === "running").length;
  const totalRunning = runningTasks + runningSubagents;
  const visibleSides = Number(hasTodo) + Number(hasSubagents) + Number(hasTasks);
  const showTabs = visibleSides >= 2;

  const completedTodoCount = useMemo(
    () => todos.filter((item) => item.status === "completed").length,
    [todos],
  );

  const stopBusy = useStops((state) => (sessionId ? state.busy[sessionId] : undefined));
  const stopPending = useStops((state) => (sessionId ? state.pending[sessionId] : undefined));
  const stoppingSubagentIds = useMemo(() => {
    const ids = new Set<string>(stopPending ?? []);
    if (stopBusy?.ids) {
      for (const id of stopBusy.ids) ids.add(id);
    } else if (stopBusy) {
      for (const item of subagents) {
        if (item.status === "running") ids.add(item.delegationId);
      }
    }
    return ids;
  }, [stopBusy, stopPending, subagents]);

  useEffect(() => {
    if (!stopPending?.length) return;
    const live = new Set(
      subagents.filter((item) => item.status === "running").map((item) => item.delegationId),
    );
    const settled = stopPending.filter((id) => !live.has(id));
    if (settled.length === 0) return;
    useStops.setState((state) => ({
      pending: {
        ...state.pending,
        [sessionId]: (state.pending[sessionId] ?? []).filter((id) => !settled.includes(id)),
      },
    }));
  }, [stopPending, subagents, sessionId]);

  if (!hasTodo && !hasSubagents && !hasTasks && !error) return null;

  const tab =
    (activeTab === "todo" && hasTodo) ||
    (activeTab === "subagents" && hasSubagents) ||
    (activeTab === "tasks" && hasTasks)
      ? activeTab
      : hasTasks
        ? "tasks"
        : hasSubagents
          ? "subagents"
          : "todo";
  const headerText = progress
    ? progress.label
    : tab === "subagents" || (hasSubagents && !hasTasks)
      ? t("taskDock.subagentsCount", { count: subagents.length })
      : t("backgroundTasks.headerCount", { count: tasks.length });
  const visibleTabs = [
    ...(hasTodo ? (["todo"] as const) : []),
    ...(hasSubagents ? (["subagents"] as const) : []),
    ...(hasTasks ? (["tasks"] as const) : []),
  ];
  const activateTab = (next: "todo" | "subagents" | "tasks") => {
    if (next === "todo") openTodoTab();
    else if (next === "subagents") openSubagentsTab();
    else openTasksTab();
    document.getElementById(`${panelId}-${next}-tab`)?.focus();
  };
  const handleTablistKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleTabs.length < 2) return;
    const currentIndex = visibleTabs.indexOf(tab);
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % visibleTabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + visibleTabs.length) % visibleTabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = visibleTabs.length - 1;
    if (nextIndex >= 0) {
      event.preventDefault();
      activateTab(visibleTabs[nextIndex]);
    }
  };

  return (
    <div className={`dock${collapsed ? "" : " is-expanded"}`} data-testid="task-dock">
      <div className="dock-header">
        <button
          type="button"
          className="dock-header-main"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          aria-label={
            collapsed
              ? t("taskDock.expand", { label: headerText })
              : t("taskDock.collapse", { label: headerText })
          }
          onClick={() => setCollapsed(!collapsed)}
        >
          <span className="dock-header-symbol" aria-hidden>
            {progress ? progress.symbol : "\u25d0"}
          </span>
          <span className="dock-header-copy">
            <span className="dock-header-text">{headerText}</span>
            {progress?.current ? (
              <span
                className={`dock-header-current${collapsed && sessionRunning ? " todo-dock-shimmer" : ""}`}
                title={progress.current.content}
              >
                {progress.current.content}
              </span>
            ) : null}
          </span>
          {totalRunning > 0 ? (
            <span className="dock-live">
              <span className="dock-live-dot" aria-hidden />
              <span className="dock-live-label">
                {t("taskDock.runningCount", { count: totalRunning })}
              </span>
            </span>
          ) : null}
        </button>

        {showTabs ? (
          <div
            className="dock-tablist is-inline"
            role="tablist"
            aria-label={t("taskDock.title")}
            onKeyDown={handleTablistKeyDown}
          >
            {hasTodo ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-todo-tab`}
                aria-controls={`${panelId}-todo`}
                aria-selected={tab === "todo"}
                tabIndex={tab === "todo" ? 0 : -1}
                className={`dock-tab${tab === "todo" ? " is-active" : ""}`}
                onClick={openTodoTab}
              >
                {t("taskDock.tabTodo")}
              </button>
            ) : null}
            {hasSubagents ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-subagents-tab`}
                aria-controls={`${panelId}-subagents`}
                aria-selected={tab === "subagents"}
                tabIndex={tab === "subagents" ? 0 : -1}
                className={`dock-tab${tab === "subagents" ? " is-active" : ""}`}
                onClick={openSubagentsTab}
              >
                {t("taskDock.tabSubagents")}
                {subagentBadge > 0 ? (
                  <span
                    className="dock-tab-badge"
                    aria-label={t("taskDock.runningCount", { count: subagentBadge })}
                  >
                    {subagentBadgeText}
                  </span>
                ) : null}
              </button>
            ) : null}
            {hasTasks ? (
              <button
                type="button"
                role="tab"
                id={`${panelId}-tasks-tab`}
                aria-controls={`${panelId}-tasks`}
                aria-selected={tab === "tasks"}
                tabIndex={tab === "tasks" ? 0 : -1}
                className={`dock-tab${tab === "tasks" ? " is-active" : ""}`}
                onClick={openTasksTab}
              >
                {t("taskDock.tabTasks")}
                {badge > 0 ? (
                  <span
                    className="dock-tab-badge"
                    aria-label={t("taskDock.runningCount", { count: badge })}
                  >
                    {badgeText}
                  </span>
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          className="dock-toggle"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          aria-label={
            collapsed
              ? t("taskDock.expand", { label: headerText })
              : t("taskDock.collapse", { label: headerText })
          }
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? <IconChevronUp size={18} /> : <IconChevronDown size={18} />}
        </Button>
      </div>

      <div id={panelId} className="dock-content" aria-hidden={collapsed}>
        <div className="dock-clip">
          {error ? (
            <p className="background-task-error" role="alert">
              {t(`backgroundTasks.${error === "remove" ? "removeFailed" : `${error}Failed`}`)}
            </p>
          ) : null}

          {hasTodo && tab === "todo" ? (
            <div
              id={`${panelId}-todo`}
              className="dock-panel dock-todo-panel"
              role={showTabs ? "tabpanel" : "region"}
              aria-labelledby={showTabs ? `${panelId}-todo-tab` : undefined}
              aria-label={showTabs ? undefined : t("taskDock.tabTodo")}
              hidden={collapsed}
            >
              <TodoTimeline
                todos={todos}
                animate={sessionRunning}
                showProgressBar
                hideCompleted={hideCompleted}
                interactive={!collapsed && tab === "todo"}
              />
              {completedTodoCount > 0 ? (
                <div className="dock-todo-footer">
                  <button
                    type="button"
                    className="dock-filter-btn"
                    onClick={() => setHideCompleted((v) => !v)}
                  >
                    {hideCompleted
                      ? t("taskDock.showCompleted", { count: completedTodoCount })
                      : t("taskDock.hideCompleted")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {hasSubagents && tab === "subagents" ? (
            <SubagentsPanel
              listId={`${panelId}-subagents`}
              hidden={collapsed}
              subagents={subagents}
              activeWorkPanelTabId={activeWorkPanelTabId}
              stoppingIds={stoppingSubagentIds}
              onOpen={(item) => openSubagentTab(item.delegationId, item.agentName)}
              onStop={(id) => void requestSubagentStop(sessionId, [id])}
              tabbed={showTabs}
              label={t("taskDock.tabSubagents")}
              formatElapsed={formatElapsed}
            />
          ) : null}

          {hasTasks && tab === "tasks" ? (
            <TaskPanel
              listId={`${panelId}-tasks`}
              hidden={collapsed}
              tasks={tasks}
              expandedId={expandedId}
              output={output}
              stoppingIds={stoppingIds}
              onToggleOutput={toggleOutput}
              onStop={(id) => void stop(id)}
              onRemove={remove}
              tabbed={showTabs}
              label={t("taskDock.tabTasks")}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Auto-scrolling flush output viewport for an expanded background Bash task. */
function TaskOutputViewport({
  command,
  output,
  running,
}: {
  command: string;
  output: BackgroundTaskOutput | null;
  running: boolean;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const [following, setFollowing] = useState(true);
  const showFullCommand = command.includes("\n") || command.length > 80;

  const text = useMemo(() => {
    if (!output) return "";
    const parts = [output.stdout, output.stderr].filter(Boolean);
    return parts.join(output.stdout && output.stderr ? "\n" : "");
  }, [output]);

  useEffect(() => {
    if (!following) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [text, following]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFollowing(distanceFromBottom <= FOLLOW_THRESHOLD_PX);
  }, []);

  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  return (
    <div className="task-output-wrap">
      {showFullCommand ? <code className="task-command-detail">{command}</code> : null}
      <pre
        ref={scrollRef}
        className="task-output"
        role="log"
        aria-live={running ? "polite" : "off"}
        onScroll={handleScroll}
      >
        {output === null
          ? t("taskDock.loadingOutput")
          : text || (running ? t("taskDock.waitingForOutput") : t("taskDock.emptyOutput"))}
      </pre>
      {!following ? (
        <button
          type="button"
          className="task-output-follow"
          onClick={jumpToLatest}
          aria-label={t("taskDock.followLatest")}
        >
          <IconArrowDown size={12} aria-hidden />
          <span>{t("taskDock.followLatest")}</span>
        </button>
      ) : null}
    </div>
  );
}

/** Flat background Bash rows with inline flush auto-scrolling output. User has Stop/Dismiss only. */
function TaskPanel({
  listId,
  hidden,
  tasks,
  expandedId,
  output,
  stoppingIds,
  onToggleOutput,
  onStop,
  onRemove,
  tabbed = true,
  label,
}: {
  listId: string;
  hidden?: boolean;
  tasks: readonly BackgroundTaskSummary[];
  expandedId: string | null;
  output: BackgroundTaskOutput | null;
  stoppingIds: ReadonlySet<string>;
  onToggleOutput: (id: string) => void;
  onStop: (id: string) => void;
  onRemove: (id: string) => boolean;
  tabbed?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={listId}
      className="dock-panel"
      role={tabbed ? "tabpanel" : "region"}
      aria-labelledby={tabbed ? `${listId}-tab` : undefined}
      aria-label={tabbed ? undefined : label}
      hidden={hidden}
    >
      <div className="task-list">
        {tasks.map((task) => {
          const running = task.state === "running";
          const stopping = stoppingIds.has(task.id);
          const expanded = expandedId === task.id;
          const meta = [
            t(`backgroundTasks.${task.state}`),
            running ? formatElapsed(task.elapsedMs) : null,
            task.exitCode !== undefined ? t("taskDock.exitCode", { code: task.exitCode }) : null,
          ]
            .filter(Boolean)
            .join(" \u00b7 ");
          return (
            <div
              key={task.id}
              className="task-row"
              data-state={task.state}
              data-expanded={expanded ? "true" : undefined}
            >
              <div className="task-band">
                <div
                  className="task-main"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  onClick={() => onToggleOutput(task.id)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onToggleOutput(task.id);
                    }
                  }}
                >
                  <span className="task-state" aria-hidden />
                  <span className="task-command" title={task.command}>
                    {task.command}
                  </span>
                  <span className="task-meta">{meta}</span>
                </div>
                {running ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="task-action is-stop"
                    onClick={() => onStop(task.id)}
                    disabled={stopping}
                  >
                    {stopping ? t("backgroundTasks.stopping") : t("backgroundTasks.stop")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="task-action"
                    onClick={() => onRemove(task.id)}
                  >
                    {t("backgroundTasks.dismiss")}
                  </Button>
                )}
              </div>
              {expanded ? (
                <TaskOutputViewport command={task.command} output={output} running={running} />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
