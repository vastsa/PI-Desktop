import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { I18nextProvider } from "react-i18next";
import type { i18n } from "i18next";
import { RunActivityIndicator, WorkingIndicator } from "../../apps/desktop/src/features/chat/transcript/ActivityGroup";

/** Exercise real elapsed labels, but advance time without sleeping or relying on OS throttling. */
export function transcriptClockProbe(i18n: i18n) {
  const host = document.createElement("div");
  const root = createRoot(host);
  const original = { now: Date.now, set: window.setInterval, clear: window.clearInterval };
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const start = Date.now();
  let time = start;
  let id = 0;
  const clocks = new Map<number, () => void>();
  const visibility = (value: boolean) => flushSync(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const show = (count: number) => flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      {Array.from({ length: count }, (_, i) => i % 2
        ? <WorkingIndicator key={i} startedAt={start} />
        : <RunActivityIndicator key={i} activity={{ phase: "waiting-model", since: start }} />)}
      <RunActivityIndicator activity={{ phase: "steering-pending", since: start }} />
    </I18nextProvider>,
  ));
  const labels = () => [...host.querySelectorAll(".working-elapsed")].map(el => el.textContent);
  try {
    Date.now = () => time;
    window.setInterval = (handler, delay) => {
      if (typeof handler !== "function" || delay !== 1000) throw new Error("Unexpected interval in elapsed fixture");
      clocks.set(--id, () => handler());
      return id;
    };
    window.clearInterval = (key) => {
      if (key === undefined || !clocks.delete(key)) original.clear.call(window, key);
    };
    visibility(false);
    show(8);
    const timers = clocks.size;
    let callbacks = 0;
    for (let second = 0; second < 10; second++) {
      time += 1000;
      for (const tick of [...clocks.values()]) {
        callbacks++;
        flushSync(tick);
      }
    }
    const visible = labels();
    visibility(true);
    const background = clocks.size;
    time += 20_000;
    visibility(false);
    const resumed = labels();
    show(1);
    const remaining = clocks.size;
    show(0);
    const result = { timers, callbacks, visible, background, resumed, remaining, settled: clocks.size };
    if (timers !== 1 || callbacks !== 10 || background !== 0 || remaining !== 1 || clocks.size !== 0 ||
        visible.length !== 8 || visible.some(value => value !== "10s") ||
        resumed.length !== 8 || resumed.some(value => value !== "30s")) {
      throw new Error(`Elapsed clock regression: ${JSON.stringify(result)}`);
    }
    return result;
  } finally {
    root.unmount();
    Date.now = original.now;
    window.setInterval = original.set;
    window.clearInterval = original.clear;
    if (hidden) Object.defineProperty(document, "hidden", hidden);
    else Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  }
}
