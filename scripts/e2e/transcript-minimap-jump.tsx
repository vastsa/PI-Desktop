/**
 * Real React/Chromium regression for the conversation outline's turn jump.
 *
 * Clicking a dash scrolls the transcript to that turn. While the transcript is
 * still in follow mode, the jump's own upward scroll event carries no input
 * gesture, so the scroller reads it as a layout clamp, re-pins and re-bottoms
 * one frame later — the click looks ignored. The jump must leave follow mode.
 *
 * Scenario: E2E-CONVERSATION-minimap-jump-leaves-follow.
 */
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { SessionSummary, UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SessionPane } from "../../apps/desktop/src/components/SessionPane";
import { IPC } from "@pi-desktop/shared";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const createdAt = "2026-09-01T00:00:00.000Z";
const SESSION_ID = "minimap-jump";
const TURNS = 12;

declare global {
  var transcriptMinimapJumpProbe: () => Promise<unknown>;
}

function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(`Minimap jump: ${label}`);
}

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function until(
  predicate: () => boolean,
  label: string,
  diagnostic?: () => unknown,
): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(
    `Minimap jump never settled: ${label} ${JSON.stringify(diagnostic?.() ?? {})}`,
  );
}

function row(id: string, role: UiMessage["role"], content: string): UiMessage {
  return { id, role, content, createdAt, status: "complete" };
}

/** Alternating turns, long enough that the transcript overflows one viewport. */
function transcriptMessages(turns = TURNS): UiMessage[] {
  const messages: UiMessage[] = [];
  for (let turn = 0; turn < turns; turn++) {
    messages.push(
      row(`u${turn}`, "user", `Question ${turn}. ${"Synthetic question body. ".repeat(6)}`),
    );
    messages.push(
      row(`a${turn}`, "assistant", `Answer ${turn}. ${"Synthetic answer body. ".repeat(24)}`),
    );
  }
  return messages;
}

function sessionSummary(messageCount: number): SessionSummary {
  return {
    id: SESSION_ID,
    title: "Minimap jump",
    mode: "agent",
    permissionMode: "ask",
    thinkingLevel: "off",
    providerId: "fixture",
    modelId: "fixture",
    createdAt,
    updatedAt: createdAt,
    messageCount,
  };
}

/** Exercise the same scroller with a fully loaded, expandable session (#2903). */
async function checkFollowedHistory(
  host: HTMLElement, messages: UiMessage[], setVisible: (visible: boolean) => void,
) {
  const el = host.querySelector<HTMLElement>(".thread-scroll")!;
  const rows = () => el.querySelectorAll("[data-message-id]").length;
  const bottom = () => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2;
  const jump = () => host.querySelector<HTMLButtonElement>(".jump-latest-btn");
  const move = (up: boolean) => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: up ? -400 : 400 }));
    el.scrollTo({ top: up ? 40 : el.scrollHeight, behavior: "instant" });
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
  };
  await until(() => bottom() && !host.querySelector('[data-transcript-settling="true"]'), "cold follow");
  const initial = rows();
  const tail = el.querySelector('[data-message-id="a149"]');
  assert(initial === 61 && tail, "expected a bounded tail");
  const expand = async () => {
    while (rows() < messages.length) {
      const before = rows();
      move(true);
      await until(() => rows() > before, "history did not grow");
      for (let n = 0; n < 8; n++) await frame();
    }
    assert(jump() && !bottom(), "manual history reading should survive window growth");
  };
  await expand();
  const first = el.querySelector('[data-message-id="u0"]')!;
  const draft = document.createElement("textarea");
  draft.value = "keep this draft";
  const slot = document.createElement("div");
  slot.dataset.piSlot = "entryExtra";
  for (const child of [draft, slot, document.createElement("video")]) {
    first.append(child);
    move(false);
    await until(() => bottom() && !jump(), "manual return to latest");
    for (let n = 0; n < 8; n++) await frame();
    assert(child.isConnected && rows() === messages.length, "discarded stateful history");
    child.remove();
    move(true);
    await until(() => !!jump(), "manual reading did not resume");
  }
  const selection = document.getSelection()!;
  selection.setBaseAndExtent(first, 0, tail, 0);
  move(false);
  await until(() => bottom() && !jump(), "return with selected text");
  for (let n = 0; n < 8; n++) await frame();
  assert(!selection.isCollapsed && first.isConnected, "removed selected history");
  selection.removeAllRanges();
  const card = document.createElement("div");
  card.dataset.genUiUrl = "fixture";
  el.querySelector('[data-message-id="u120"]')!.append(card);
  move(true);
  await until(() => !!jump(), "return control missing");
  jump()!.click();
  await until(() => {
    if (!bottom()) assert(first.isConnected, "released history during native navigation");
    return bottom() && rows() === initial;
  }, "latest did not release the expanded window", () => ({ rows: rows() }));
  assert(card.isConnected && tail.isConnected && !first.isConnected, "a retained card should survive without pinning history");
  assert(useAppStore.getState().messages === messages, "trim changed canonical messages");
  await expand();
  assert(el.querySelector('[data-message-id="u0"]'), "earliest cached message was lost");
  move(false);
  await until(() => bottom() && rows() === initial && !jump(), "manual follow did not release the window");
  // A pane hidden while the reader was away keeps its grown window so the
  // reveal restores the same rows around the reading position.
  await expand();
  setVisible(false);
  for (let n = 0; n < 8; n++) await frame();
  assert(rows() === messages.length, "hidden reader lost its mounted history");
  setVisible(true);
  await until(() => !!jump(), "revealed reader did not keep its reading position");
  move(false);
  await until(() => bottom() && rows() === initial && !jump(), "manual follow after reveal did not release");
  // A pane hidden while pinned to the newest row has no geometry to measure,
  // so its grown window must still release without waiting for a reveal.
  await expand();
  move(false);
  setVisible(false);
  await until(() => rows() === initial, "hidden pinned pane did not release the expanded window",
    () => ({ rows: rows() }));
  setVisible(true);
  await until(() => bottom() && rows() === initial && !jump(), "revealed pane did not stay at the live tail");
  return { initial, loaded: messages.length, latest: rows() };
}

/** Credential-free production React/store integration for the outline's jump. */
export async function transcriptMinimapJumpProbe() {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  const originals = {
    getSessionOutline: api.getSessionOutline,
    getSession: api.getSession,
    listSessions: api.listSessions,
    pendingPlans: api.pendingPlans,
    listQueuedPrompts: api.listQueuedPrompts,
    composerCommands: api.composerCommands,
  };
  let messages = transcriptMessages();
  const errors: unknown[] = [];
  const bridge = window.piDesktop;
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host, {
    onUncaughtError: (error) => errors.push(error),
  });
  const element = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const found = host.querySelector<T>(selector);
    assert(found, `missing ${selector}; render errors: ${errors.map(String)}`);
    return found;
  };
  try {
    // Only Host reads are fixtures; no running Desktop, native host or provider.
    api.getSession = async (id) => {
      assert(id === SESSION_ID, `unexpected session read ${id}`);
      return {
        session: {
          ...sessionSummary(messages.length),
          messages,
          messageStart: 0,
          hasMoreBefore: false,
        },
      };
    };
    api.listSessions = async () => ({ sessions: [sessionSummary(messages.length)] });
    api.pendingPlans = async () => ({ plans: [], state: "inactive" });
    api.listQueuedPrompts = async () => ({ entries: [] });
    api.composerCommands = async () => ({ commands: [] });
    useAppStore.setState({
      sessions: [sessionSummary(messages.length)],
      providers: [],
      providerModels: {},
      retainedTranscripts: {},
      retainedSessionIds: [],
      sessionHistory: {},
      sessionCompactions: {},
      pendingPlans: {},
      pendingAsks: {},
      pendingPermissions: {},
      planningStates: {},
      agentStatuses: {},
      latestTurnResults: {},
      queuedPrompts: {},
      notifications: [],
      workspace: undefined,
      runningSessions: {},
      isRunning: false,
      page: "chat",
      selectingSessionId: undefined,
      settings: {
        ...initial.settings,
        theme: "dark",
        enterToSend: true,
        onboardingDismissed: true,
      },
      activeSessionId: SESSION_ID,
      messages,
    });
    const render = (paneVisible = true) => flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <div
            style={{
              position: "relative", display: "flex", flex: 1, minHeight: 0,
              contentVisibility: paneVisible ? "visible" : "hidden",
            }}
          >
            <ChatTranscript
              key={messages.length}
              sessionId={SESSION_ID}
              messages={messages}
              isRunning={false}
              paneVisible={paneVisible}
            />
          </div>
        </I18nextProvider>,
      ),
    );
    render();
    await frame();
    await until(
      () => !host.querySelector('[data-transcript-settling="true"]'),
      "transcript settles",
    );
    await until(
      () => host.querySelector(".minimap-rail") !== null,
      "outline mounts",
    );
    const scroller = element(".thread-scroll");
    // Compare native movement against fixed, measured turn offsets rather than
    // content-visibility estimates; dynamic-height arrival has its own journey.
    for (const node of scroller.querySelectorAll<HTMLElement>(".message-row")) {
      node.style.contentVisibility = "visible";
      node.getBoundingClientRect();
    }
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    // The transcript mounts pinned to the bottom: that is the state the reported
    // click happens in.
    await until(() => Math.abs(distanceFromBottom()) < 2, "follow is pinned");
    const rail = element(".minimap-rail");
    const dashes = [
      ...rail.querySelectorAll<HTMLButtonElement>(".minimap-marker.user"),
    ];
    assert(dashes.length >= 2, `outline needs user dashes, saw ${dashes.length}`);
    const firstTurn = element<HTMLElement>(".message-row.user[data-minimap-id]");
    const turnTop = () =>
      firstTurn.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    assert(
      turnTop() < -100,
      `the first turn has to start above the viewport, saw ${turnTop()}`,
    );
    const readout = () => ({
      distanceFromBottom: distanceFromBottom(),
      turnTop: turnTop(),
      scrollTop: scroller.scrollTop,
    });
    flushSync(() => dashes[0]!.click());
    await until(
      () => distanceFromBottom() > 100,
      "the jump scrolled away from the bottom",
      readout,
    );
    // The jump lands first; follow mode answers it on the following frames.
    // Settle that exchange before asserting, or a re-bottom passes as success.
    // Smooth scrolling finishes on its own schedule and a hidden Electron
    // window drops frames, so wait for a stable offset instead of a fixed
    // frame count.
    let settledTop = Number.NaN;
    let stableFrames = 0;
    for (let index = 0; index < 400 && stableFrames < 3; index++) {
      await frame();
      const top = scroller.scrollTop;
      stableFrames = Math.abs(top - settledTop) < 0.5 ? stableFrames + 1 : 0;
      settledTop = top;
    }
    for (let index = 0; index < 3; index++) await frame();
    assert(
      distanceFromBottom() > 100,
      `the jump was undone by follow: ${JSON.stringify(readout())}`,
    );
    assert(
      turnTop() > -8 && turnTop() < 96,
      `the clicked turn is not on screen: ${JSON.stringify(readout())}`,
    );
    const nativeMove = scroller.scrollTo.bind(scroller);
    const calls: { top: number; behavior: ScrollBehavior; displacement: number }[] = [];
    let ended = false;
    const onEnd = (event: Event) => { if (event.target === scroller) ended = true; };
    scroller.addEventListener("scrollend", onEnd);
    scroller.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      const before = scroller.scrollTop;
      if (typeof options === "number") nativeMove(options, y ?? 0);
      else nativeMove(options);
      calls.push({ top: typeof options === "number" ? y ?? 0 : options?.top ?? before,
        behavior: typeof options === "number" ? "auto" : options?.behavior ?? "auto",
        displacement: scroller.scrollTop - before });
    };
    let intermediateFrames = 0;
    const start = scroller.scrollTop;
    try {
      element<HTMLButtonElement>(".jump-latest-btn").click();
      for (let index = 0; index < 400; index++) {
        await frame();
        if (scroller.scrollTop > start + 2 && distanceFromBottom() > 2) intermediateFrames++;
        if (ended && Math.abs(distanceFromBottom()) <= 2) break;
      }
      assert(ended && Math.abs(distanceFromBottom()) <= 2, "native return did not finish at bottom");
      assert(calls.filter(call => call.behavior === "smooth").length === 1,
        `fixed-layout latest must use one browser animation: ${JSON.stringify(calls)}`);
      assert(calls.every(call => call.behavior === "smooth" || Math.abs(call.displacement) <= 2),
        `latest still writes instantaneous animation positions: ${JSON.stringify(calls)}`);
      assert(intermediateFrames >= 3, `native latest snapped instead of travelling: ${JSON.stringify({ start, intermediateFrames, calls, ...readout() })}`);
      for (let index = 0; index < 12; index++) {
        await frame();
        assert(Math.abs(distanceFromBottom()) <= 2, "native latest bounced after arrival");
      }
    } finally {
      scroller.scrollTo = nativeMove;
      scroller.removeEventListener("scrollend", onEnd);
    }
    const nativeResult = readout();
    messages = transcriptMessages(150);
    useAppStore.setState({ messages, sessions: [sessionSummary(messages.length)] });
    render();
    const history = await checkFollowedHistory(host, messages, (visible) => render(visible));
    const all = transcriptMessages(100);
    const live = all.slice(-8);
    const reads: string[] = [];
    api.getSessionOutline = async () => ({ messages: all.map(message => ({ ...message, content: message.content.slice(0, 280) })) });
    Object.defineProperty(window, "piDesktop", { configurable: true, value: {
      invoke: async (channel: string, options: { messageAround?: string; messageLimit?: number }) => {
        assert(channel === IPC.invoke.sessionGet && options.messageAround && options.messageLimit === 60, `unexpected read ${channel} ${JSON.stringify(options)}`);
        reads.push(options.messageAround);
        const position = all.findIndex(row => row.id === options.messageAround);
        const start = Math.max(0, position - 30);
        return { ok: true, data: { session: { ...sessionSummary(all.length), messages: all.slice(start, start + 60),
          messageStart: start, messageEnd: start + 60, hasMoreBefore: start > 0, hasMoreAfter: true } } };
      },
    } });
    useAppStore.setState({ messages: live, retainedSessionIds: [SESSION_ID], sessions: [sessionSummary(all.length)],
      sessionHistory: { [SESSION_ID]: { messageStart: all.length - live.length, hasMoreBefore: true } }, transcriptViews: {} });
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><SessionPane sessionId={SESSION_ID} visible /></I18nextProvider>));
    const marker = (id: string) => host.querySelector<HTMLButtonElement>(`[data-outline-id="${id}"]`);
    const bubble = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    await until(() => !!marker("a99") && (host.querySelector(".minimap-list")?.scrollTop ?? 0) > 0, "outline follows the newest message");
    const list = element(".minimap-list");
    assert(list.scrollHeight > list.clientHeight && !host.querySelector(".minimap-marker.history"), "missing independent rail or unexpected history placeholder");
    const railHeight = list.scrollHeight;
    list.scrollTop = 0;
    await until(() => !!marker("a2"), "unloaded reply is reachable from the rail");
    assert(!bubble("a2") && !reads.length, "browsing the rail must not fetch body pages");
    const width = (id: string) => parseFloat(getComputedStyle(marker(id)!, "::before").width);
    assert(width("u2") > width("a2"), "request and reply dashes should have different widths");
    const answer = marker("a2")!;
    const bounds = answer.getBoundingClientRect();
    answer.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientY: bounds.top + bounds.height / 2 }));
    await until(() => host.querySelector(".minimap-popover-text")?.textContent?.startsWith("Answer 2.") === true, "answer preview",
      () => ({ focused: document.activeElement?.outerHTML.slice(0, 200), top: list.scrollTop, preview: host.querySelector(".minimap-popover-text")?.textContent }));
    answer.click();
    const aligned = () => (bubble("a2")?.getBoundingClientRect().top ?? Infinity) - element(".thread-scroll").getBoundingClientRect().top;
    await until(() => Math.abs(aligned() - 24) < 3, "answer starts near top", () => ({ reads, top: aligned(), errors: errors.map(String) }));
    assert(reads.join() === "a2" && list.scrollHeight === railHeight, "the jump changed the outline or paged sequentially");
    assert(useAppStore.getState().messages === live, "the navigation replaced live messages");
    marker("u4")!.click();
    await until(() => Math.abs((bubble("u4")?.getBoundingClientRect().top ?? Infinity) -
      element(".thread-scroll").getBoundingClientRect().top - 24) < 3, "second jump targets the user message");
    assert(reads.length === 1, "a second jump inside this page should not reread it");
    element<HTMLButtonElement>(".jump-latest-btn").click();
    await until(() => !!bubble("a99") && !bubble("a2"), "return to the live tail");
    assert(errors.length === 0, `render errors: ${errors.map(String)}`);
    return { ok: true, dashes: dashes.length, nativeLatest: { calls, intermediateFrames }, ...nativeResult, history };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    Object.assign(api, originals);
    Object.defineProperty(window, "piDesktop", { configurable: true, value: bridge });
    useAppStore.setState({
      sessions: initial.sessions,
      activeSessionId: initial.activeSessionId,
      messages: initial.messages,
      settings: initial.settings,
    });
  }
}

globalThis.transcriptMinimapJumpProbe = transcriptMinimapJumpProbe;
