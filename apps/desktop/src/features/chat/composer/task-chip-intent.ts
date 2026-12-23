/**
 * Lightweight request channel allowing Command Palette (`builtin.task.plan` /
 * `builtin.task.goal`) to pin the fixed row-1 col-1 leading task chip in the
 * active Composer without ever mutating Base Mode (`agent` | `ptc`).
 */
import type { ComposerTaskKind } from "./task-chip";

type TaskChipRequestHandler = (taskKind: ComposerTaskKind) => void;

const handlers = new Set<TaskChipRequestHandler>();
let pendingTaskKind: ComposerTaskKind | null = null;

/** Request the active Composer to pin the leading `/plan` or `/goal` task chip. */
export function requestComposerTaskChip(taskKind: ComposerTaskKind): void {
  if (handlers.size > 0) {
    pendingTaskKind = null;
    for (const handler of handlers) {
      handler(taskKind);
    }
    return;
  }
  pendingTaskKind = taskKind;
}

/** Subscribe a mounted Composer instance and drain any pending task-chip request. */
export function subscribeComposerTaskChipRequest(
  handler: TaskChipRequestHandler,
): () => void {
  handlers.add(handler);
  if (pendingTaskKind !== null) {
    const queued = pendingTaskKind;
    pendingTaskKind = null;
    handler(queued);
  }
  return () => {
    handlers.delete(handler);
  };
}
