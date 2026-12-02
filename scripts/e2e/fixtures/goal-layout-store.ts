import { create } from "zustand";
import type { SessionTodoSnapshot } from "@pi-desktop/shared";

/** Only unrelated application services are replaced; mode IPC/store wiring stays real. */
export const goalLayoutServices = { toasts: [] as string[], sessionRefreshes: 0 };

export const useAppStore = create((set: (update: (state: {
  sessionTodos: Record<string, SessionTodoSnapshot>;
}) => { sessionTodos: Record<string, SessionTodoSnapshot> }) => void) => ({
  sessionTodos: {} as Record<string, SessionTodoSnapshot>,
  runningSessions: {} as Record<string, boolean>,
  applyTodosChanged: (snapshot: SessionTodoSnapshot) => set((state) => ({
    sessionTodos: { ...state.sessionTodos, [snapshot.sessionId]: snapshot },
  })),
  showToast: (message: string) => { goalLayoutServices.toasts.push(message); },
  refreshSessions: async () => { goalLayoutServices.sessionRefreshes += 1; },
}));
