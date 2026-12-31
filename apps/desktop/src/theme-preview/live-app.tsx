import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppState } from "../stores/app-store";
import { defaults, editFixtures, localProvider, message, projectPath, provider, record, summary, text, type Thread } from "./live-fixtures";
import { installLiveServices } from "./live-services";
import { PROTOCOL_VERSION } from "@pi-desktop/shared";

export async function mountLiveApp(container: HTMLElement) {
  let fixtures = defaults();
  let read: () => AppState;
  const services = installLiveServices(() => read(), () => fixtures);
  const [{ default: App }, { useAppStore: store }, { useStartupGuideRequest }, drafts, reading, panes,
    { normalizeSettings }, { SessionRenameDialog }, { ContextMenu }, { resolveSettingsTab }, { readEditorValue }] = await Promise.all([
    import("../App"), import("../stores/app-store"), import("../features/startup/startup-guide-request"),
    import("../lib/composer-draft-cache"), import("../lib/transcript-reading-position"), import("../lib/session-panes"),
    import("../lib/api"), import("../components/SessionRenameDialog"), import("../components/ContextMenu"), import("../lib/settings-search"),
    import("../features/chat/composer/editor"),
  ]).catch(error => { services.dispose(); throw error; });
  read = store.getState;
  const initial = store.getInitialState();
  const root = createRoot(container);
  useStartupGuideRequest.getState().suppress();
  let disposed = false;
  let overlay: "menu" | "dialog" | null = null;
  let dialogText = "";
  let sequence = 0;
  const timers = new Map<string, number>();
  const current = (id = read().activeSessionId) => fixtures.sessions.find(s => s.id === id);
  const sidebar = () => !!container.querySelector(".sidebar-surface:not(.is-exiting)");

  function publish(thread: Thread) {
    if (disposed || !fixtures.sessions.includes(thread)) return;
    const { id, messages } = thread;
    store.setState(state => ({
      sessions: state.sessions.map(s => s.id === id ? { ...s, title: thread.title, messageCount: messages.length } : s),
      retainedTranscripts: { ...state.retainedTranscripts, [id]: messages },
      runningSessions: { ...state.runningSessions, [id]: timers.has(id) },
      ...(state.activeSessionId === id ? { messages, isRunning: timers.has(id) } : {}),
    }));
  }
  function select(thread?: Thread) {
    const messages = thread?.messages ?? [];
    store.setState(state => ({ page: "chat", settingsOpen: false, activeSessionId: thread?.id, messages,
      isRunning: !!thread && timers.has(thread.id), error: null,
      ...(thread ? panes.retainSessionPane(state, thread.id, messages) : panes.clearSessionPanes()),
    }));
  }
  function stop(id?: string) {
    if (!id || !timers.has(id)) return;
    window.clearInterval(timers.get(id));
    timers.delete(id);
    const thread = current(id);
    if (!thread) return;
    thread.messages = thread.messages.map(row => row.status === "streaming"
      ? { ...row, status: "aborted", toolStatus: row.toolStatus === "running" ? "denied" : row.toolStatus } : row);
    publish(thread);
  }
  const send: AppState["sendPrompt"] = async (content, _draft, target, accepted) => {
    if (disposed || !content.trim()) return false;
    let thread = current(target);
    if (!thread) {
      thread = { id: `chat-${Date.now()}-${sequence++}`, title: content.slice(0, 48), messages: [] };
      fixtures.sessions.unshift(thread);
      store.setState({ sessions: fixtures.sessions.map(summary) });
      select(thread);
    }
    const session = thread;
    const id = session.id;
    if (timers.has(id)) return false;
    const turn = `turn-${Date.now()}-${sequence++}`;
    const base = [...session.messages, message({ role: "user", content }, `${turn}-user`)];
    const reasoning = "Checking the changed tokens and identifying the relevant tests.";
    const answer = "**All 24 tests passed.** The palette and keyboard focus styles are ready for review.";
    let tick = 0;
    const advance = () => {
      const done = tick >= 26;
      const rows = [...base];
      rows.push({ ...message({ thinking: reasoning.slice(0, (tick + 1) * 9), content: tick < 7 ? "" : "I’ll run the focused tests." }, `${turn}-plan`), status: tick < 7 ? "streaming" : "complete" });
      if (tick >= 8) rows.push({ ...message({ role: "tool", command: "npm test -- palette focus", toolStatus: tick < 15 ? "running" : "success",
        content: tick < 15 ? "Running tests…" : "24 passed, 0 failed" }, `${turn}-tool`), status: tick < 15 ? "streaming" : "complete" });
      if (tick >= 15) rows.push({ ...message({ content: answer.slice(0, (tick - 14) * 8) }, `${turn}-answer`), status: done ? "complete" : "streaming" });
      if (done) { window.clearInterval(timers.get(id)); timers.delete(id); }
      session.messages = rows;
      publish(session);
      tick++;
    };
    timers.set(id, window.setInterval(advance, 140));
    advance();
    accepted?.(id);
    return true;
  };

  function render(next: typeof overlay) {
    overlay = next;
    const thread = current() ?? fixtures.sessions[0];
    const close = () => render(null);
    root.render(<><App />
      {next === "dialog" && <SessionRenameDialog session={{ id: thread.id, title: dialogText }} onClose={close}
        onSave={async title => { await read().renameSession(thread.id, title); close(); }} onError={reason => read().showToast(String(reason), { sound: false })} />}
      {next === "menu" && <ContextMenu onClose={close} state={{ point: { x: 72, y: 110 }, selection: "", items: [
        { id: "rename", label: "Rename", onSelect: () => command("dialog", thread.title) },
        { id: "settings", label: "Settings", onSelect: () => command("settings") },
        { id: "new", label: "New task", separatorBefore: true, onSelect: () => command("home") },
      ] }} />}
    </>);
  }
  function clearMemory() {
    for (const timer of timers.values()) window.clearInterval(timer);
    timers.clear();
    drafts.resetComposerDraftCache();
    for (const s of fixtures.sessions) reading.forgetTranscriptReadingState(s.id);
  }
  // Completed processes normally start folded. Expose the example rows,
  // preserving user choices and leaving individual tool payloads closed.
  function seedProcesses() {
    for (const thread of fixtures.sessions) {
      const choices = reading.transcriptDisclosureChoices(thread.id);
      for (const row of thread.messages) {
        if (row.role === "user") continue;
        const turn = JSON.stringify(["turn", row.id]);
        const activity = JSON.stringify(["activity", row.id, row.role === "tool" ? "tool" : "thinking", ""]);
        if (!choices.has(turn)) choices.set(turn, { open: true });
        if (!choices.has(activity)) choices.set(activity, { open: true });
      }
    }
  }
  function install(payload?: unknown) {
    const saved = record(payload);
    flushSync(() => root.render(null));
    clearMemory();
    fixtures = editFixtures(defaults(), saved.fixtures);
    const workspace = { name: fixtures.project, path: projectPath, branch: "main" };
    const settings = normalizeSettings({ defaultMode: "agent", defaultProviderId: provider.id, defaultModelId: provider.models[0].id,
      theme: document.documentElement.dataset.theme === "light" ? "light" : "dark", enterToSend: true,
      onboardingDismissed: true, transcriptDisplayMode: "command-first" });
    store.setState({ ...initial, ready: true, healthOk: true, settings, providers: [provider, localProvider], workspace,
      version: { name: "PadDesk", platform: "win32", arch: "x64", version: "0.0.0", protocolVersion: PROTOCOL_VERSION },
      openProjectPaths: [projectPath], openProjects: [workspace], activeProjectPath: projectPath,
      sessions: fixtures.sessions.map(summary), bootstrap: async () => {}, prefetchSession: async () => {},
      showToast: (message, options) => initial.showToast(message, { ...options, sound: false }),
      selectSession: async id => { const target = current(id); if (target) select(target); },
      newSession: async () => select(), renameSession: async (id, title) => {
        const thread = current(id);
        if (thread) { thread.title = title; publish(thread); }
      },
      sendPrompt: send, abort: async () => stop(read().activeSessionId), abortSession: async id => stop(id),
      restoreTranscriptReading: async () => true,
    }, true);
    seedProcesses();
    for (const id of [drafts.HOME_DRAFT_KEY, ...fixtures.sessions.map(s => s.id)]) {
      const draft = text(record(saved.drafts)[id], "", 32768);
      if (draft) drafts.writeComposerDraft(id, { text: draft, fileReferences: [] }, projectPath);
      const choices = record(record(saved.disclosures)[id]);
      for (const [key, open] of Object.entries(choices).slice(0, 256)) {
        if (typeof open === "boolean" && key.length < 512) reading.transcriptDisclosureChoices(id).set(key, { open });
      }
      const position = record(record(saved.positions)[id]);
      if (typeof position.scrollTop === "number" && Number.isFinite(position.scrollTop)) {
        reading.sessionReadingState(id).position = { pinned: position.pinned === true, scrollTop: position.scrollTop,
          offset: typeof position.offset === "number" ? position.offset : 0, messageId: text(position.messageId), windowSize: 100 };
      }
    }
    select(saved.home ? undefined : current(text(saved.activeSessionId)) ?? fixtures.sessions[0]);
    if (saved.workspace) read().openWorkPanel();
    if (saved.settings) read().openSettings(resolveSettingsTab(text(saved.settings)));
    dialogText = text(saved.dialogText, fixtures.dialog);
    flushSync(() => render(saved.overlay === "dialog" || saved.overlay === "menu" ? saved.overlay : null));
    if (saved.sidebar === false && sidebar()) services.toggleSidebar();
  }
  function command(action: string, payload?: unknown) {
    if (disposed) return;
    const data = record(payload);
    const state = read();
    if (action === "notification") {
      const variant = data.variant;
      state.showToast(text(data.message ?? payload, fixtures.notification), { sound: false, duration: 4500,
        variant: variant === "warning" || variant === "info" || variant === "error" ? variant : "success" });
      return;
    }
    if (action === "restore" || action === "reset") { install(action === "restore" ? payload : undefined); return; }
    if (action === "fixtures") {
      for (const id of timers.keys()) stop(id);
      fixtures = editFixtures(fixtures, payload, state.activeSessionId);
      seedProcesses();
      const workspace = { name: fixtures.project, path: projectPath, branch: "main" };
      store.setState({ sessions: fixtures.sessions.map(summary), workspace, openProjects: [workspace], ...panes.clearSessionPanes() });
      select(current() ?? fixtures.sessions[0]);
      render(null);
      return;
    }
    if (overlay) render(null);
    state.closeSettings();
    if (action === "home" || action === "chat") {
      state.collapseWorkPanel();
      select(action === "home" ? undefined : current(text(data.id ?? payload)) ?? current() ?? fixtures.sessions[0]);
    } else if (action === "settings") state.openSettings(resolveSettingsTab(text(data.tab ?? payload, "appearance")));
    else if (action === "workspace") {
      if (!current()) select(fixtures.sessions[0]);
      if (payload === false) state.collapseWorkPanel(); else state.openWorkPanel();
    } else if (action === "sidebar") {
      const open = data.open ?? payload;
      if (typeof open !== "boolean" || open !== sidebar()) services.toggleSidebar();
    } else if (action === "dialog") {
      dialogText = text(data.title ?? payload, fixtures.dialog);
      render("dialog");
    } else if (action === "menu") render("menu");
  }
  function snapshot(): unknown {
    const state = read();
    const ids = fixtures.sessions.map(s => s.id);
    const positions = Object.fromEntries(ids.map(id => [id, reading.getTranscriptReadingPosition(id)]));
    for (const pane of container.querySelectorAll<HTMLElement>("[data-session-pane]")) {
      const scroll = pane.querySelector<HTMLElement>(".thread-scroll");
      if (!scroll) continue;
      const pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 2;
      const position = reading.captureTranscriptReadingPosition(scroll, scroll, pinned, 100);
      if (position) positions[pane.dataset.sessionPane!] = position;
    }
    // The composer caches the active editor on session switch/unmount, not
    // every keystroke. Read its plain text with the same parser as Submit.
    const editor = container.querySelector<HTMLElement>(".composer-input");
    const draftTexts = Object.fromEntries([...ids, drafts.HOME_DRAFT_KEY].map(id => [id, drafts.readComposerDraft(id)?.text ?? ""]));
    if (editor) draftTexts[drafts.draftKeyForSession(state.activeSessionId)] = readEditorValue(editor);
    return structuredClone({ fixtures, activeSessionId: state.activeSessionId, home: !state.activeSessionId,
      workspace: state.workPanelOpen, settings: state.settingsOpen && state.settingsTab, sidebar: sidebar(), overlay, dialogText,
      drafts: draftTexts,
      disclosures: Object.fromEntries(ids.map(id => [id, Object.fromEntries([...reading.transcriptDisclosureChoices(id)].map(([key, choice]) => [key, choice.open]))])), positions });
  }
  install();
  return { command, snapshot, dispose() {
    if (disposed) return;
    disposed = true;
    root.unmount();
    clearMemory();
    store.setState(initial, true);
    services.dispose();
  } };
}
