import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { UiMessage } from "@pi-desktop/shared";
import { useTranscriptScroll } from "../../apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll";
import { useFollowScroll } from "../../apps/desktop/src/hooks/use-follow-scroll";

type State = { top: number; bottom: number; showJump: boolean; trusted: number };

declare global {
  var delayedWheel: {
    mount: (kind: "transcript" | "follow", delayMs: number) => Promise<State>;
    settle: () => Promise<State>;
    grow: () => Promise<State>;
    shrinkThenGrow: () => Promise<State>;
    jump: () => Promise<State>;
  };
}

const messages: UiMessage[] = [
  { id: "u1", role: "user", content: "hello", createdAt: "2026-12-24T00:00:00.000Z" },
];
const rows = Array.from({ length: 200 }, (_value, index) => (
  <p key={index} style={{ height: 24, margin: 0 }}>row {index}</p>
));

function Transcript() {
  const scroll = useTranscriptScroll({
    sessionId: "fixture", messages, hasMoreBefore: false, isRunning: false,
    askPending: false, approvalPending: false, paneVisible: true,
    searchTarget: null, readingWindow: false,
  });
  return (
    <div ref={scroll.wrapRef} style={{ height: 500 }}>
      <div ref={scroll.scrollRef} id="scroller" data-scroll-owner="transcript" data-jump={scroll.showJump}
        onScroll={scroll.handleScroll} style={{ height: 500, overflowY: "auto", overflowAnchor: "none" }}>
        <div ref={scroll.contentRef} id="content">{rows}</div>
      </div>
      <button type="button" id="jump" onClick={() => scroll.jumpToLatest()}>latest</button>
    </div>
  );
}

function Follow() {
  const scroll = useFollowScroll();
  return (
    <div>
      <div ref={scroll.scrollRef} id="scroller" data-scroll-owner="follow" data-jump={scroll.showJump}
        onScroll={scroll.handleScroll} style={{ height: 500, overflowY: "auto", overflowAnchor: "none" }}>
        <div ref={scroll.contentRef} id="content">{rows}</div>
      </div>
      <button type="button" id="jump" onClick={scroll.jumpToLatest}>latest</button>
    </div>
  );
}

let trusted = 0;
let delay = 0;
// Bubbles to window after the hook's own listener: a stalled main thread
// between the wheel and its scroll event, without touching the position.
window.addEventListener("wheel", (event) => {
  if (event.isTrusted) trusted += 1;
  const end = performance.now() + delay;
  while (performance.now() < end) { /* stall */ }
}, { passive: true });

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const state = (): State => {
  const el = byId("scroller");
  return {
    top: el.scrollTop, bottom: el.scrollHeight - el.clientHeight,
    showJump: el.dataset.jump === "true", trusted,
  };
};
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 700));
  for (let i = 0; i < 5; i += 1) await new Promise(requestAnimationFrame);
  return state();
};

let root: ReturnType<typeof createRoot> | null = null;
globalThis.delayedWheel = {
  async mount(kind, delayMs) {
    root?.unmount();
    document.body.style.margin = "0";
    document.body.innerHTML = '<div id="root" style="width:600px"></div>';
    root = createRoot(byId("root"));
    const mounted = root;
    trusted = 0;
    delay = delayMs;
    flushSync(() => mounted.render(kind === "transcript" ? <Transcript /> : <Follow />));
    return settle();
  },
  settle,
  async grow() {
    byId("content").style.paddingBottom = "240px";
    return settle();
  },
  async shrinkThenGrow() {
    // A layout clamp whose scroll event lands above a bottom that moved on.
    const el = byId("scroller");
    byId("content").style.paddingBottom = "0px";
    void el.scrollTop;
    byId("content").style.paddingBottom = "120px";
    return settle();
  },
  async jump() {
    byId("jump").click();
    return settle();
  },
};
