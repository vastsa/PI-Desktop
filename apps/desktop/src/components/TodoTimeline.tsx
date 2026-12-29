import { useTranslation } from "react-i18next";
import type { SessionTodo } from "@pi-desktop/shared";
import { IconCheck } from "./icons";

/**
 * Flat monochrome vertical timeline rail for session Todos.
 *
 * Shared between `TaskDock` (Todo tab) and the top-right `SessionContextCard`
 * (Todo group) so both surfaces stay visually identical and live-synced
 * without nested cards or noisy color badges.
 */
export function TodoTimeline({
  todos,
  animate,
  compact = false,
  hideCompleted = false,
  showProgressBar = false,
  interactive = true,
}: {
  todos: readonly SessionTodo[];
  animate: boolean;
  compact?: boolean;
  hideCompleted?: boolean;
  showProgressBar?: boolean;
  interactive?: boolean;
}) {
  const { t } = useTranslation();
  const completed = todos.filter((item) => item.status === "completed").length;
  const cancelled = todos.filter((item) => item.status === "cancelled").length;
  const total = Math.max(0, todos.length - cancelled);
  const ratio = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;

  const visibleTodos = hideCompleted
    ? todos.filter((item) => item.status !== "completed" && item.status !== "cancelled")
    : todos;

  return (
    <div className={`todo-timeline${compact ? " is-compact" : ""}`}>
      {showProgressBar ? (
        <div
          className="todo-timeline-progress"
          role="progressbar"
          aria-valuenow={completed}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-label={t("chat.todo.progress", { completed, total })}
        >
          <span className="todo-timeline-progress-fill" style={{ width: `${ratio}%` }} />
        </div>
      ) : null}
      <div
        className="todo-timeline-list"
        role="list"
        tabIndex={interactive && !compact ? 0 : -1}
      >
        {visibleTodos.length === 0 ? (
          <div className="todo-timeline-empty" role="status">
            {t("chat.todo.completed", { completed, total })}
          </div>
        ) : (
          visibleTodos.map((todo, index) => {
            const label = t(`chat.todo.status.${todo.status}`);
            const working = interactive && animate && todo.status === "in_progress";
            const isLast = index === visibleTodos.length - 1;
            return (
              <div
                key={`${index}:${todo.content}`}
                className={`todo-timeline-row todo-timeline-row-${todo.status}${isLast ? " is-last" : ""}`}
                role="listitem"
              >
                <span className="todo-timeline-rail">
                  <span
                    className={`todo-timeline-node todo-timeline-node-${todo.status}`}
                    role="img"
                    aria-label={label}
                    title={label}
                  >
                    {todo.status === "completed" ? (
                      <IconCheck size={9} aria-hidden />
                    ) : todo.status === "cancelled" ? (
                      <span className="todo-timeline-cancel-mark" aria-hidden="true">{"\u2212"}</span>
                    ) : null}
                  </span>
                  {!isLast ? <span className="todo-timeline-connector" aria-hidden="true" /> : null}
                </span>
                <span
                  className={`todo-timeline-content${working ? " todo-dock-shimmer" : ""}`}
                  title={todo.content}
                >
                  {todo.content}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
