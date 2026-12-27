import { type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button, TooltipButton } from "../../components/ui";
import {
  IconBranch,
  IconChat,
  IconFileText,
  IconFolder,
  IconPencil,
  IconPlus,
  IconSparkles,
} from "../../components/icons";
import {
  formatUpdated,
  sessionTimestamp,
  shortenPath,
  type ProjectIndexItem,
  type SessionIndexRecord,
} from "../../lib/project-archive";

/*
  The detail half of the selected project card. The selected row above already
  carries the name, the status tag, and the primary path, so this panel opens
  with a single utility bar (branch/folder on the left, direct actions on the
  right), shows extra roots only for multi-root projects, and groups sessions
  inside a recessed tonal container. Actions arrive as a node because the
  anchored menu is owned by the page that holds the project state.
*/
export function ProjectDetailPanel({
  project,
  sessions,
  displayedCount,
  hiddenCount,
  initialCount,
  locale,
  actions,
  onOpenFolder,
  onEditInstructions,
  onEditMemory,
  onOpenSession,
  onNewTask,
  onRenameSession,
  onShowMore,
  onShowLess,
}: {
  project: ProjectIndexItem;
  /** Already sliced to the visible batch. */
  sessions: readonly SessionIndexRecord[];
  /** Rows the session list is allowed to render (matches the section label). */
  displayedCount: number;
  hiddenCount: number;
  initialCount: number;
  locale?: string;
  actions?: ReactNode;
  onOpenFolder?: () => void;
  onEditInstructions: () => void;
  onEditMemory: () => void;
  onOpenSession: (sessionId: string) => void;
  onNewTask: () => void;
  onRenameSession: (session: SessionIndexRecord) => void;
  onShowMore: () => void;
  onShowLess: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="projects-detail-bar">
        <div className="projects-detail-context">
          {project.branch ? (
            <span className="projects-detail-chip is-branch" title={project.branch}>
              <IconBranch size={12} aria-hidden />
              <span>{project.branch}</span>
            </span>
          ) : null}
          {!project.remote && onOpenFolder ? (
            <Button
              size="sm"
              variant="ghost"
              className="projects-detail-action"
              onClick={onOpenFolder}
            >
              <IconFolder size={13} aria-hidden />
              {t("project.openFolder")}
            </Button>
          ) : null}
        </div>
        <div className="projects-detail-actions">
          <Button
            size="sm"
            variant="ghost"
            className="projects-detail-action"
            onClick={onEditInstructions}
          >
            <IconFileText size={13} aria-hidden />
            {t("project.editInstructions")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="projects-detail-action"
            onClick={onEditMemory}
          >
            <IconSparkles size={13} aria-hidden />
            {t("project.editMemory")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="projects-detail-new"
            onClick={onNewTask}
          >
            <IconPlus size={13} />
            {t("project.newTask")}
          </Button>
          {actions}
        </div>
      </div>

      {project.roots.length > 1 ? (
        <div
          className="projects-detail-roots"
          role="group"
          aria-label={t("project.foldersLabel")}
        >
          {project.roots.map((root) => (
            <span
              className="projects-detail-root"
              key={root.path}
              title={project.remote?.path ?? root.path}
            >
              <IconFolder size={12} aria-hidden />
              <span>{shortenPath(project.remote?.path ?? root.path)}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div className="projects-detail-sessions">
        <div className="projects-detail-header">
          <div className="projects-detail-label">
            {t("project.sessionsCount", { count: displayedCount })}
          </div>
        </div>

        {displayedCount === 0 ? (
          <div className="projects-detail-empty">{t("project.noSessions")}</div>
        ) : (
          <div className="projects-detail-tasks">
            {sessions.map((session) => {
              const title = session.title || session.id;
              return (
                <div
                  key={session.id}
                  className="projects-detail-task-row"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onRenameSession(session);
                  }}
                >
                  <button
                    type="button"
                    className="projects-detail-task"
                    onClick={() => onOpenSession(session.id)}
                    title={title}
                  >
                    <IconChat size={13} className="projects-detail-task-icon" />
                    <span className="projects-detail-task-title">{title}</span>
                    <span className="projects-detail-task-updated">
                      {formatUpdated(
                        sessionTimestamp(session.updatedAt),
                        locale,
                        t("project.updatedNever"),
                      )}
                    </span>
                  </button>
                  <TooltipButton
                    type="button"
                    className="projects-detail-task-rename"
                    tooltip={t("session.renameAction", { title })}
                    ariaLabel={t("session.renameAction", { title })}
                    onClick={() => onRenameSession(session)}
                  >
                    <IconPencil size={13} aria-hidden />
                  </TooltipButton>
                </div>
              );
            })}
          </div>
        )}

        {hiddenCount > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            className="projects-detail-more"
            onClick={onShowMore}
          >
            {t("project.showMoreSessions", { count: hiddenCount })}
          </Button>
        ) : displayedCount > initialCount ? (
          <Button
            size="sm"
            variant="ghost"
            className="projects-detail-more"
            onClick={onShowLess}
          >
            {t("project.showFewerSessions")}
          </Button>
        ) : null}
      </div>
    </>
  );
}
