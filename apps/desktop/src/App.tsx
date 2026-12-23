import { ErrorBoundary } from "./features/app/chrome";
import { AppShell } from "./features/app/AppShell";
import { useLiveSubagentsBootstrap } from "./features/chat/subagents/live-subagents-store";
import { useAppStore } from "./stores/app-store";

export default function App() {
  // App-level subscription/initial snapshot: Composer Stop all, context cards,
  // and Goal views need live background state even when TaskDock is not mounted.
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  useLiveSubagentsBootstrap(activeSessionId);
  return (
    <ErrorBoundary>
      <AppShell />
    </ErrorBoundary>
  );
}
