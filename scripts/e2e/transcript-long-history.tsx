import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { AgentEventEnvelope, SessionSummary, UiMessage } from "@pi-desktop/shared";
import { Composer } from "../../apps/desktop/src/components/Composer";
import { SubagentTranscriptTab } from "../../apps/desktop/src/components/workpanel/SubagentTranscriptTab";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { api } from "../../apps/desktop/src/lib/api";
import { slotRegistry } from "../../apps/desktop/src/plugins/renderer-slots/registry";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const createdAt = "2026-09-01T00:00:00.000Z";
export function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(`Long history: ${label}`);
}
// A hidden CI window can starve rAF; race it with a timer so every bounded wait
// advances and a real stall reports its predicate instead of hanging until the
// harness phase cap.
const frame = () => new Promise<void>((resolve) => {
  let settled = false;
  const finish = () => { if (!settled) { settled = true; resolve(); } };
  requestAnimationFrame(finish);
  window.setTimeout(finish, 50);
});
export async function until(predicate: () => boolean, label: string, diagnostic?: () => unknown) {
  const deadline = performance.now() + 60_000;
  for (;;) {
    if (predicate()) return;
    if (performance.now() >= deadline) {
      throw new Error(`Long history did not settle: ${label}${diagnostic ? ` ${JSON.stringify(diagnostic())}` : ""}`);
    }
    await frame();
  }
}

type FixtureSession = { summary: SessionSummary; messages: UiMessage[]; reads: { count: number }; tail: string };
export const row = (id: string, role: UiMessage["role"], content: string, extra: Partial<UiMessage> = {}): UiMessage => ({
  id, role, content, createdAt, status: "complete", ...extra,
});
const tool = (id: string): UiMessage => row(id, "tool", "Synthetic result", {
  // A non-run tool so the fixture forms ordinary activity groups. A Bash row is
  // standalone and would not join a group.
  toolName: "Read", toolCallId: id, toolStatus: "success",
  toolArgs: { path: `${id}.ts` }, toolResult: { details: { content: "Synthetic result" } },
});
export function session(id: string, messages: UiMessage[]): FixtureSession {
  const reads = { count: 0 };
  // Count actual body access, including projection, Composer and mounted rows.
  // Keep each row immutable: this is observation, not a mocked render/projector.
  for (const message of messages.filter((message) => message.status !== "streaming")) {
    const content = message.content;
    Object.defineProperty(message, "content", { enumerable: true, get() { reads.count++; return content; } });
    Object.freeze(message);
  }
  return { messages, reads, tail: messages.at(-1)!.id, summary: {
    id, title: `Synthetic ${id}`, mode: "agent", permissionMode: "ask", thinkingLevel: "off",
    providerId: "fixture", modelId: "fixture", createdAt, updatedAt: createdAt, messageCount: messages.length,
  } };
}
function history(count: number): FixtureSession {
  const id = `long-history-${count}`;
  const messages = Array.from({ length: count - 4 }, (_, index) => row(
    `${id}-${index}`, index % 2 ? "assistant" : "user", `${id} row ${index}. ${"Synthetic history. ".repeat(16)}`,
  ));
  messages.push(row(`${id}-user`, "user", `Inspect ${count} loaded rows`), tool(`${id}-tool`),
    row(`${id}-progress`, "assistant", `${id} unchanged progress`),
    row(`${id}-tail`, "assistant", `${id} live`, { status: "streaming", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } }));
  return session(id, messages);
}
function giant(group: boolean): FixtureSession {
  const id = group ? "long-activity-group" : "long-single-turn";
  const messages = [row(`${id}-user`, "user", id)];
  for (let index = 0; index < 256; index++) {
    if (group || index % 8 === 0) messages.push(tool(`${id}-tool-${index}`));
    if (!group) messages.push(row(`${id}-fragment-${index}`, "assistant", `Fragment ${index}. ${"Synthetic body. ".repeat(96)}`));
  }
  if (group) {
    messages[129] = { ...messages[129], toolStatus: "running", status: "streaming" };
    messages.push(row(`${id}-thinking`, "assistant", "", { thinking: "Inspecting the final tool", status: "streaming" }));
  } else {
    messages[1] = { ...messages[1], toolName: "Task", toolArgs: { agent: "explorer", task: "Synthetic child" },
      toolResult: { details: { delegationId: `${id}-delegate`, status: "running", startedAt: Date.now() } } };
    messages.splice(2, 0, row(`${id}-child`, "assistant", "Child initial", {
      parentToolCallId: messages[1].toolCallId, agentName: "explorer", status: "streaming",
    }));
  }
  messages.push(row(`${id}-tail`, "assistant", `${id} live`, {
    status: "streaming", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
  }));
  return session(id, messages);
}

function Surface({ sessions, errors }: { sessions: FixtureSession[]; errors: unknown[] }) {
  const id = useAppStore((state) => state.activeSessionId);
  const messages = useAppStore((state) => state.messages);
  const running = useAppStore((state) => state.isRunning);
  const tab = useAppStore((state) => state.activeWorkPanelTabId);
  return <>
    <nav aria-label="Synthetic session navigation">
      {sessions.map(({ summary }) => <button key={summary.id} data-session={summary.id} aria-current={id === summary.id ? "page" : undefined}
        onClick={() => void useAppStore.getState().selectSession(summary.id).catch((error) => errors.push(error))}>
        {summary.title}
      </button>)}
    </nav>
    <div style={{ position: "relative", display: "flex", flex: 1, minHeight: 0 }}>
      <ChatTranscript key={id} sessionId={id} messages={messages} isRunning={running} />
      {id === "long-single-turn" && tab === `subagent:${id}-delegate` ?
        <aside style={{ width: 300 }}><SubagentTranscriptTab delegationId={`${id}-delegate`} /></aside> : null}
    </div>
    <Composer />
  </>;
}

type HistoryScenario = {
  sessions: FixtureSession[];
  run(driver: {
    host: HTMLElement;
    select(item: FixtureSession): Promise<void>;
    stream(item: FixtureSession, text: string): Promise<void>;
    waitForTail(item: FixtureSession, text: string): Promise<void>;
    delta(item: FixtureSession, text: string): void;
    settled(): Promise<void>;
  }): Promise<unknown>;
};

/** Credential-free production React/store integration; no direct projection calls. */
export async function transcriptLongHistoryProbe(scenario?: HistoryScenario) {
  // Store actions use the default i18next instance, not just React's provider.
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  const originalDateNow = Date.now;
  const wallTime = Date.now();
  const originals = { getSession: api.getSession, listSessions: api.listSessions,
    pendingPlans: api.pendingPlans, listQueuedPrompts: api.listQueuedPrompts, composerCommands: api.composerCommands };
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const sessions = scenario?.sessions ?? [history(100), history(1000), history(10784)];
  const records = new Map(sessions.map((item) => [item.summary.id, item]));
  const copied: string[] = [];
  const reads: { id: string; limit?: number }[] = [];
  const errors: unknown[] = [];
  const latencies: number[] = [];
  const longTasks: number[] = [];
  const observer = PerformanceObserver.supportedEntryTypes.includes("longtask")
    ? new PerformanceObserver((list) => longTasks.push(...list.getEntries().map((entry) => entry.duration))) : undefined;
  observer?.observe({ type: "longtask" });
  const heap = () => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null;
  const heapBefore = heap();
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host, { onUncaughtError: (error) => errors.push(error) });
  const element = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const result = host.querySelector<T>(selector);
    assert(result, `missing ${selector}; render errors: ${errors.map(String)}`);
    return result;
  };
  const send = (sessionId: string, event: AgentEventEnvelope["event"]) => {
    useAppStore.getState().handleAgentEvent({ sessionId, turnId: `turn-${sessionId}`, ts: Date.now(), event });
  };
  const delta = (item: FixtureSession, text: string, id = item.tail) => send(item.summary.id, {
    type: "message_update", stream: "delta", deltaText: text,
    message: { id, role: "assistant", content: "", createdAt, status: "streaming" },
  });
  const settled = async () => {
    await frame(); await frame();
    await until(() => !host.querySelector('[data-transcript-settling="true"]'), "transcript veil");
    assert(errors.length === 0, `render/navigation errors: ${errors.map(String)}`);
  };
  const select = async (item: FixtureSession) => {
    flushSync(() => element<HTMLButtonElement>(`[data-session="${item.summary.id}"]`).click());
    await until(() => useAppStore.getState().activeSessionId === item.summary.id &&
      !useAppStore.getState().selectingSessionId, `select ${item.summary.id}`);
    await settled();
    assert(useAppStore.getState().messages.length === item.messages.length,
      `${item.summary.id}: bounded revalidation discarded loaded canonical history`);
  };
  const waitForTail = (item: FixtureSession, text: string) => until(
    () => host.querySelector(`[data-message-id="${item.tail}"]`)?.textContent?.includes(text) === true,
    `${item.summary.id}: reveal ${text}`,
  );
  const stream = async (item: FixtureSession, text: string) => {
    const start = performance.now();
    delta(item, text);
    await waitForTail(item, text);
    await settled();
    latencies.push(performance.now() - start);
  };
  const listenerCount = () => {
    const { listeners, demandListeners } = slotRegistry.stats();
    return listeners + demandListeners;
  };
  const beforeMount = scenario ? 0 : listenerCount();
  const workCounts: { session: string; loaded: number; oldBodyReads: number; unchangedGroupRenders: number; mountedRows: number; slotListeners: number }[] = [];
  try {
    // Keep elapsed-label intervals deterministic without replacing rAF,
    // performance.now(), event batching, or React scheduling.
    Date.now = () => wallTime;
    // Only Host read/queue and clipboard boundaries are fixtures. No bootstrap,
    // provider invocation, filesystem service, or running Desktop is used.
    api.getSession = async (id, options) => {
      const item = records.get(id);
      assert(item, `unexpected session read ${id}`);
      reads.push({ id, limit: options?.messageLimit });
      const messages = options?.messageLimit ? item.messages.slice(-options.messageLimit) : item.messages;
      return { session: { ...item.summary, messages,
        messageStart: item.messages.length - messages.length, hasMoreBefore: messages.length < item.messages.length } };
    };
    api.listSessions = async () => ({ sessions: [...records.values()].map((item) => item.summary) });
    api.pendingPlans = async () => ({ plans: [], state: "inactive" });
    api.listQueuedPrompts = async () => ({ entries: [] });
    api.composerCommands = async () => ({ commands: [] });
    Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async (text: string) => { copied.push(text); } } });
    useAppStore.setState({
      sessions: sessions.map((item) => item.summary), providers: [], providerModels: {},
      retainedTranscripts: {}, retainedSessionIds: [], sessionHistory: {}, sessionCompactions: {},
      pendingPlans: {}, pendingAsks: {}, pendingPermissions: {}, planningStates: {}, agentStatuses: {},
      latestTurnResults: {}, queuedPrompts: {}, notifications: [], workspace: undefined,
      runningSessions: Object.fromEntries(sessions.map((item) => [item.summary.id, true])),
      isRunning: true, page: "chat", selectingSessionId: undefined,
      settings: { defaultMode: "agent", theme: "dark", enterToSend: true, onboardingDismissed: true,
        ...initial.settings, showThinking: true },
    });
    // Seed canonical loaded snapshots through the real store subscription/cache
    // writer, rather than bypassing it with a projection builder or custom store.
    for (const item of sessions) useAppStore.setState({ activeSessionId: item.summary.id, messages: item.messages });
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><Surface sessions={sessions} errors={errors} /></I18nextProvider>));
    await settled();
    if (scenario) return await scenario.run({ host, select, stream, waitForTail, delta, settled });

    for (const item of sessions) {
      await select(item);
      await stream(item, " warm");
      item.reads.count = 0;
      globalThis.__activityGroupRenders = [];
      for (let index = 0; index < 3; index++) await stream(item, ` delta-${index}`);
      const sample = { session: item.summary.id, loaded: item.messages.length, oldBodyReads: item.reads.count,
        slotListeners: listenerCount() - beforeMount,
        unchangedGroupRenders: globalThis.__activityGroupRenders.length,
        mountedRows: host.querySelectorAll(".message-row").length };
      workCounts.push(sample);
      assert(sample.slotListeners <= 10 && sample.slotListeners === workCounts[0].slotListeners,
        `${item.summary.id}: empty UI slot listeners grew with history (${sample.slotListeners})`);
      assert(sample.oldBodyReads === 0, `${item.summary.id}: warmed deltas reread ${sample.oldBodyReads} unchanged bodies`);
      assert(sample.unchangedGroupRenders === 0, `${item.summary.id}: unchanged groups rendered ${sample.unchangedGroupRenders} times`);
      assert(sample.mountedRows < 150, `${item.summary.id}: mounted unbounded history (${sample.mountedRows})`);
      const scroller = element(".thread-scroll");
      await until(() => Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) < 2, "pinned follow");
      const editor = element(".composer-input");
      editor.focus();
      assert(document.activeElement === editor, "Composer lost keyboard focus during streaming");
    }

    // Both background caches receive deltas while the foreground stays exact.
    const foreground = useAppStore.getState().messages;
    const background = sessions.slice(0, 2);
    for (const item of background) { item.reads.count = 0; delta(item, " background-fresh"); }
    await new Promise(requestAnimationFrame);
    await settled();
    assert(useAppStore.getState().messages === foreground, "background deltas replaced foreground messages");
    for (const item of background) {
      assert(item.reads.count === 0, `${item.summary.id}: background delta reread old bodies`);
      await select(item);
      const tail = useAppStore.getState().messages.at(-1);
      assert(tail?.id === item.tail && tail.content.includes("background-fresh"), "switch lost cached background delta");
      await waitForTail(item, "background-fresh");
    }
    const largest = sessions[2];
    await select(largest);
    // A mounted older row must invalidate its own projection and minimap preview.
    // The outline only marks user messages, so correct a mounted older user row.
    const older = largest.messages.slice(0, -6).findLast((item) => item.role === "user")!;
    send(largest.summary.id, { type: "message_end", message: { ...older, content: "Older row corrected", status: "complete" } });
    await until(() => host.textContent?.includes("Older row corrected") === true, "older row correction");
    await settled();
    const markers = [...host.querySelectorAll<HTMLButtonElement>(".minimap-marker.user")];
    assert(markers.length > 0, "minimap markers missing");
    let freshPreview = false;
    const previews: string[] = [];
    for (const marker of markers) {
      // show:false Electron updates activeElement without delivering focusin.
      // Deliver that DOM event explicitly; the production focus handler and
      // preview component still consume the real, corrected marker model.
      flushSync(() => {
        marker.focus();
        marker.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      const preview = host.querySelector(".minimap-popover")?.textContent ?? "<none>";
      previews.push(preview.slice(0, 64));
      if (preview.includes("Older row corrected")) {
        freshPreview = true; flushSync(() => marker.click()); break;
      }
    }
    assert(freshPreview, `minimap kept a stale older-row preview: ${JSON.stringify({ older: older.id, previews })}`);
    // Actual disclosure toggling hands scroll ownership to the reader.
    const disclosure = element<HTMLButtonElement>(".tool-activity-header");
    flushSync(() => disclosure.click());
    const expanded = disclosure.getAttribute("aria-expanded");
    await stream(largest, " while-reading");
    assert(disclosure.getAttribute("aria-expanded") === expanded, "stream reset explicit disclosure state");
    const scroller = element(".thread-scroll");
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -200 }));
    scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 240);
    scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settled();
    const afterLayout = () => new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => { observer.disconnect(); resolve(); });
      observer.observe(element(".thread-content"));
    });
    await afterLayout();
    const viewport = scroller.getBoundingClientRect();
    const proseSelector = ".prose-chat p, .message-user-text";
    const readingPoint = [...scroller.querySelectorAll<HTMLElement>(proseSelector)].find((node) => {
      const rect = node.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const readingMessageId = readingPoint?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    const readingText = readingPoint?.textContent?.slice(0, 80);
    assert(readingPoint && readingMessageId && readingText, "visible reading content missing");
    const readingOffset = readingPoint.getBoundingClientRect().top - viewport.top;
    const readingTop = scroller.scrollTop;
    const readingHeight = scroller.scrollHeight;
    await stream(largest, " reader-stays");
    // Layout compensation may move scrollTop; the same readable text must stay put.
    await afterLayout();
    const readingRow = scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(readingMessageId)}"]`);
    const currentPoint = [...(readingRow?.querySelectorAll<HTMLElement>(proseSelector) ?? [])]
      .find((node) => node.textContent?.startsWith(readingText));
    assert(currentPoint, "stream removed the visible reading content");
    const currentOffset = currentPoint.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    assert(Math.abs(currentOffset - readingOffset) < 2,
      `stream stole the reader's scroll position: ${JSON.stringify({
        before: { top: readingTop, height: readingHeight, offset: readingOffset },
        after: { top: scroller.scrollTop, height: scroller.scrollHeight, offset: currentOffset },
        viewport: scroller.clientHeight,
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      })}`);

    // Terminal re-key must replace exactly the provisional row, survive cache
    // reselection and expose fresh copy text through the real turn toolbar.
    const completed = { ...useAppStore.getState().messages.at(-1)!, id: `${largest.tail}-durable`,
      content: "Final canonical reply", status: "complete" as const };
    send(largest.summary.id, { type: "message_end", replacesMessageId: largest.tail, message: completed });
    send(largest.summary.id, { type: "agent_end", messageIds: [completed.id] });
    await until(() => host.textContent?.includes("Final canonical reply") === true && !useAppStore.getState().isRunning, "completion");
    await settled();
    assert(!useAppStore.getState().messages.some((message) => message.id === largest.tail), "provisional id survived terminal re-key");
    const final = element(`[data-message-id="${completed.id}"]`);
    const copy = final.closest(".message-row")?.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t("chat.copy")}"]`);
    assert(copy, "completed assistant Copy action missing");
    flushSync(() => copy.click());
    await until(() => copied.length > 0, "copy reply");
    assert(copied.at(-1)?.includes("Final canonical reply") && copied.at(-1)?.includes("unchanged progress"), "copy lost full fresh turn text");
    // Advance the synthetic durable fixture, as persistence does after completion.
    largest.messages = useAppStore.getState().messages;
    await select(sessions[0]); await select(largest);
    assert(host.textContent?.includes("Final canonical reply"), "switch resurrected a pre-completion reply");
    assert(!host.querySelector(".transcript-runtime-status"), "finished session returned as running");

    for (const item of [giant(false), giant(true)]) {
      records.set(item.summary.id, item);
      flushSync(() => useAppStore.setState((state) => ({
        sessions: [...state.sessions, item.summary], activeSessionId: item.summary.id, messages: item.messages,
        isRunning: true, runningSessions: { ...state.runningSessions, [item.summary.id]: true },
      })));
      await settled(); await stream(item, " warm");
      item.reads.count = 0; globalThis.__activityGroupRenders = [];
      await stream(item, " giant-tail-fresh");
      const sample = { session: item.summary.id, loaded: item.messages.length, oldBodyReads: item.reads.count,
        slotListeners: listenerCount() - beforeMount,
        unchangedGroupRenders: globalThis.__activityGroupRenders.length,
        mountedRows: host.querySelectorAll(".message-row").length };
      workCounts.push(sample);
      assert(sample.oldBodyReads === 0, `${item.summary.id}: reread ${sample.oldBodyReads} old bodies`);
      assert(sample.unchangedGroupRenders === 0, `${item.summary.id}: unchanged groups rerendered`);
      if (item.summary.id === "long-activity-group") {
        // The streamed answer is the actual turn tail, so the preceding process
        // chunk starts collapsed. Open each ancestor through its disclosure
        // before testing the nested live tool update.
        const processHeader = element<HTMLButtonElement>(".turn-process > .tool-activity-header");
        if (processHeader.getAttribute("aria-expanded") !== "true") flushSync(() => processHeader.click());
        await settled();
        const groupHeader = element<HTMLButtonElement>(".process-activity-group > .tool-activity-header");
        if (groupHeader.getAttribute("aria-expanded") !== "true") flushSync(() => groupHeader.click());
        await settled();
        const updateThinking = (text: string) => send(item.summary.id, {
          type: "message_update", stream: "delta", deltaThinking: text,
          message: { id: `${item.summary.id}-thinking`, role: "assistant", content: "", createdAt, status: "streaming" },
        });
        const thinking = element<HTMLButtonElement>(".tool-row.thinking .tool-row-header");
        if (thinking.getAttribute("aria-expanded") !== "true") flushSync(() => thinking.click());
        updateThinking(" warm-thinking");
        await until(() => host.textContent?.includes("warm-thinking") === true, "warm giant thinking");
        await settled();
        item.reads.count = 0; globalThis.__activityGroupRenders = [];
        updateThinking(" giant-thinking-fresh");
        await until(() => host.textContent?.includes("giant-thinking-fresh") === true, "live giant group item");
        await settled();
        assert(item.reads.count === 0, `live giant group reread ${item.reads.count} completed tool bodies`);
        assert(globalThis.__activityGroupRenders.length === 1, "live giant group must render exactly its changed group");
        // A real tool_update targets a middle row, not the assistant tail. Warm
        // its output shape before counting unrelated completed body accesses.
        const liveToolId = `${item.summary.id}-tool-128`;
        const liveTool = element<HTMLButtonElement>(`[data-message-id="${liveToolId}"] .tool-row-header`);
        if (liveTool.getAttribute("aria-expanded") !== "true") flushSync(() => liveTool.click());
        send(item.summary.id, { type: "tool_update", toolCallId: liveToolId, partialResult: { details: { content: "warm Read content" } } });
        await until(() => host.querySelector(`[data-message-id="${liveToolId}"]`)?.textContent?.includes("warm Read content") === true,
          "warm Read tool_update content", () => ({
            message: useAppStore.getState().messages.find((message) => message.id === liveToolId),
            groupExpanded: groupHeader.getAttribute("aria-expanded"),
            toolExpanded: liveTool.getAttribute("aria-expanded"),
            toolDom: host.querySelector(`[data-message-id="${liveToolId}"]`)?.outerHTML.slice(-3000),
          }));
        await settled();
        item.reads.count = 0; globalThis.__activityGroupRenders = [];
        send(item.summary.id, { type: "tool_update", toolCallId: liveToolId, partialResult: { details: { content: "fresh non-tail Read content" } } });
        await until(() => host.querySelector(`[data-message-id="${liveToolId}"]`)?.textContent?.includes("fresh non-tail Read content") === true,
          "fresh non-tail Read tool_update content");
        await settled();
        assert(item.reads.count === 0, `tool_update reread ${item.reads.count} completed bodies`);
        assert(globalThis.__activityGroupRenders.length === 1, "tool_update must render exactly its changed group");
        const changed = item.messages[1];
        send(item.summary.id, { type: "message_end", message: { ...changed,
          toolArgs: { command: "printf changed-giant-tool" } } });
        await until(() => host.textContent?.includes("changed-giant-tool") === true, "giant group changed tool");
      } else {
        flushSync(() => element<HTMLButtonElement>(".subagent-topology-node-header").click());
        await until(() => host.querySelector('[data-testid="subagent-transcript-tab"]') !== null, "child transcript dock");
        const parent = useAppStore.getState().messages[1];
        send(item.summary.id, { type: "message_update", stream: "delta", deltaText: " child-fresh",
          message: { id: `${item.summary.id}-child`, role: "assistant", content: "", createdAt, status: "streaming",
            parentToolCallId: parent.toolCallId, agentName: "explorer" } });
        await until(() => host.querySelector('[data-testid="subagent-transcript-tab"]')?.textContent?.includes("child-fresh") === true,
          "nested child update");
        assert(useAppStore.getState().messages[1] === parent, "child update replaced its stable parent Task");
      }
    }
    // Structural growth must reuse completed text too, not just same-row deltas.
    await select(largest);
    // A collapsed disclosure mounts no rows, so a reader opens the process the
    // way the product does: click its header, then any folded group on the way
    // to the row. The settled process starts folded.
    const reveal = async (id: string) => {
      for (let level = 0; level < 6; level++) {
        await settled();
        if (host.querySelector(`[data-message-id="${id}"]`) !== null) return;
        const folded = [...host.querySelectorAll<HTMLButtonElement>(
          ".turn-process > .tool-activity-header[aria-expanded='false'], .process-activity-group.grouped > .tool-activity-header[aria-expanded='false']",
        )];
        if (folded.length === 0) return;
        flushSync(() => folded.at(-1)!.click());
      }
    };
    assert(host.querySelector<HTMLButtonElement>(".turn-process > .tool-activity-header")
      ?.getAttribute("aria-expanded") === "false", "a settled turn process starts folded");
    // Opening the process renders its rows once; measure only what appending
    // new rows costs after that.
    await reveal("appended-long-history-tool-does-not-exist-yet");
    largest.reads.count = 0;
    for (let index = 0; index < 3; index++) {
      const id = `appended-long-history-tool-${index}`;
      send(largest.summary.id, { type: "tool_start", toolCallId: id, toolName: "Read",
        args: { path: `append-probe-${index}.txt` } });
      await reveal(id);
      await until(() => host.querySelector(`[data-message-id="${id}"]`) !== null, "appended tool row");
      await settled();
    }
    assert(largest.reads.count === 0, `tool appends reread ${largest.reads.count} completed bodies`);
    largest.messages = useAppStore.getState().messages;
    await select(sessions[0]); await select(largest);
    await reveal("appended-long-history-tool-2");
    assert(host.querySelector('[data-message-id="appended-long-history-tool-2"]'), "switch lost appended tool");
    assert(reads.every((read) => read.limit === 100), "ordinary selection requested unbounded Host history");
    assert(errors.length === 0, `render errors: ${errors.map(String)}`);
    flushSync(() => root.render(null));
    assert(listenerCount() === beforeMount, "unmount retained UI slot listeners");
    return { ok: true, workCounts, hostPageSize: 100, simultaneousRunningSessions: 3,
      diagnostics: { eventToSettledDomMs: latencies, longTasksMs: observer ? longTasks : null,
        heapBefore, heapAfter: heap() } };
  } finally {
    flushSync(() => root.unmount());
    Date.now = originalDateNow;
    observer?.disconnect(); host.remove();
    Object.assign(api, originals);
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
    useAppStore.setState(initial, true);
  }
}
