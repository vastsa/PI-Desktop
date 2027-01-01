// Bundled from the desktop source directory by bench-desktop-motion.mjs.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { ProjectRunBadge, ProjectRunCount } from "./components/ProjectRunIndicator";
import { TextShimmer } from "./features/chat/transcript/TextShimmer";
import { installStatusMotion } from "./lib/status-motion";

installStatusMotion(window);

i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: {} } } });
const root = createRoot(document.getElementById("root"));
function Scene({ count, tools }) {
  return <div className="app-shell" style={{ display: "flex", height: "100vh" }}>
    <aside className="sidebar-surface" style={{ width: 260, padding: "64px 20px" }}>
      {Array.from({ length: 8 }, (_, i) => {
        const Indicator = i % 2 ? ProjectRunBadge : ProjectRunCount;
        return <div key={i} style={{ display: "flex", gap: 12, height: 48 }}>
          Project {i + 1}<Indicator summary={{ running: i < count ? 1 : 0, waiting: 0 }} />
        </div>;
      })}
    </aside>
    <main style={{ flex: 1, background: "var(--ds-bg-primary)", padding: 64 }}>
      <h1>PI Desktop · Motion benchmark</h1>
      <p>Isolated test window · {count} running · {tools ? "tools" : "idle transcript"}</p>
      {tools && <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        <span className="subagent-avatar" data-status="running" />
        <span className="activity-marker" /><TextShimmer text="Thinking" />
        <span className="working-indicator-mark"><span /><span /><span /></span>
        <span className="todo-dock-shimmer">Run tests</span>
        <span className="dock-live-dot" /><span className="tool-spinner" />
      </div>}
    </main>
  </div>;
}
window.scene = (count, tools) => flushSync(() => root.render(<Scene count={count} tools={tools} />));
window.scene(0, false);
