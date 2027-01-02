import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { I18nextProvider } from "react-i18next";
import type { i18n } from "i18next";
import { AssistantTurnParts } from "../../apps/desktop/src/features/chat/transcript/AssistantTurnParts";

/** The Electron harness runs offscreen. Control focus and frames independently. */
export function streamFocusProbe(i18n: i18n) {
  const host = document.createElement("div");
  const root = createRoot(host);
  const focus = Object.getOwnPropertyDescriptor(document, "hasFocus");
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const request = window.requestAnimationFrame;
  const cancel = window.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  const render = (content: string, active = true) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      <AssistantTurnParts parts={[{ kind: "message", message: {
        role: "assistant", id: "focus", createdAt: "2026-01-01T00:00:00Z", content,
        status: active ? "streaming" : "complete",
      } }]} isActive={active} turnDelegationStatuses={new Map()} turnDelegationTimings={new Map()} />
    </I18nextProvider>,
  ));
  const foreground = (value: boolean, invisible = false) => flushSync(() => {
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => value });
    Object.defineProperty(document, "hidden", { configurable: true, value: invisible });
    window.dispatchEvent(new Event(value ? "focus" : "blur"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const cursor = () => !!host.querySelector(".smooth-cursor");
  try {
    window.requestAnimationFrame = callback => { frames.set(++next, callback); return next; };
    window.cancelAnimationFrame = id => { frames.delete(id); };
    foreground(true);
    render("Start");
    let source = "Start with a pending reply";
    render(source);
    if (!cursor() || host.textContent !== "Start" || !frames.size) throw new Error("Foreground must be progressive");
    foreground(false);
    const flushed = host.textContent === source && !cursor();
    const before = next;
    let current = 0;
    for (let i = 0; i < 20; i++) {
      source += ` batch${i}🚀`;
      render(source);
      if (host.textContent === source) current++;
    }
    const scheduled = next - before;
    foreground(true, true);
    const hidden = frames.size;
    foreground(true);
    const caughtUp = host.textContent === source;
    render(source + " next");
    const progressive = cursor() && host.textContent === source && frames.size > 0;
    render(source + " done", false);
    const settled = !cursor() && host.textContent === source + " done" && frames.size === 0;
    const result = { flushed, scheduled, current, hidden, caughtUp, progressive, settled };
    if (!flushed || scheduled || current !== 20 || hidden || !caughtUp || !progressive || !settled) {
      throw new Error(`Stream focus regression: ${JSON.stringify(result)}`);
    }
    return result;
  } finally {
    root.unmount();
    window.requestAnimationFrame = request;
    window.cancelAnimationFrame = cancel;
    if (focus) Object.defineProperty(document, "hasFocus", focus);
    else Reflect.deleteProperty(document, "hasFocus");
    if (hidden) Object.defineProperty(document, "hidden", hidden);
    else Reflect.deleteProperty(document, "hidden");
  }
}
