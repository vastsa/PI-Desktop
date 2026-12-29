import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { contextCompactionMark, formatCompactTokenCount, IPC } from "@pi-desktop/shared";
import type { ContextCompactionRecord, Result, SessionSummary, UiMessage } from "@pi-desktop/shared";
import { SessionPane } from "../../src/components/SessionPane";
import { slotRegistry } from "../../src/plugins/renderer-slots/registry";
import { useAppStore } from "../../src/stores/app-store";
import "../../src/styles/globals.css";

// Demo data only. The fixture replaces the preload boundary, not the store,
// transcript projection, memoized history/tail, scroll owner, or Markdown.
const createdAt = "2026-11-28T14:32:00Z";
const messages: UiMessage[] = Array.from({ length: 24 }, (_, i) => ({
  id: `turn-${i}`, role: "user", content: `Demo conversation · ${i + 1}`, createdAt, status: "complete",
}));
const sessions: SessionSummary[] = ["demo-a", "demo-b"].map((id) => ({
  id, title: id, mode: "agent", permissionMode: "ask", thinkingLevel: "off", createdAt, updatedAt: createdAt,
  providerId: "current-provider", modelId: "current-model", messageCount: messages.length,
}));
function record(n: number, summary: string, extra: Partial<ContextCompactionRecord> = {}): ContextCompactionRecord {
  return { id: `cp-${n}`, summary, throughMessageId: n < 4 ? messages[n].id : messages.at(-1)!.id,
    createdAt, tokensBefore: 8000, details: { generation: n }, ...extra };
}
const records = [
  record(1, "NOT A SUMMARY", { details: { generation: 1, strategy: "fresh_window" } }),
  record(2, "RECOVERY NOTICE", { details: { generation: 2, fallback: "retained_tail" } }),
  record(3, " \n \t "),
  record(4, "## First checkpoint\n\n- Completed the first task.", { createdAt: "", modelId: "first-model" }),
  record(5, ["## Second checkpoint", "- Preserve the task list.", "```mermaid\ngraph LR\nA --> B\n```",
    "```demo.fixture:sample\nexample\n```", "![Demo image](./demo-image.png)",
    '<video src="demo.mp4"></video>', '<iframe title="demo"></iframe>', '<script type="application/json">{}</script>',
    "<changes>\n<video.mp4> video tail <audio#file> audio tail <img.jpg> image tail <source.wav> source tail\n</changes>",
    ...Array.from({ length: 36 }, (_, i) => `Checkpoint detail ${i + 1}.`)].join("\n\n"),
    { providerId: "checkpoint-provider", modelId: "checkpoint-model" }),
];
let history = records.slice(0, 3);
const calls: string[] = [];
window.piDesktop = {
  channels: IPC, platform: "win32", on: () => () => {},
  invoke: async <T,>(channel: string, ...args: unknown[]): Promise<Result<T>> => {
    calls.push(channel);
    let data: unknown;
    if (channel === IPC.invoke.sessionGet) {
      const input = args[0];
      check(input && typeof input === "object" && "id" in input, "Invalid session read");
      const session = sessions.find(s => s.id === input.id);
      check(session, "Unexpected session");
      data = { session: { ...session, messages, compactions: session.id === "demo-a" ? history : [records[4]] } };
    } else if (channel === IPC.invoke.sessionList) data = { sessions };
    else if (channel === IPC.invoke.plansPending) data = { plans: [], state: "inactive" };
    else if (channel === IPC.invoke.pendingInteractive) data = { permissions: [], asks: [] };
    else if (channel === IPC.invoke.agentQueueList) data = { entries: [] };
    else if (channel === IPC.invoke.notificationMarkRead || channel === IPC.invoke.notificationSetViewingSession) data = { ok: true };
    else throw new Error(`Unexpected IPC in checkpoint fixture: ${channel}`);
    return { ok: true, data: data as T };
  },
};
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
async function until(condition: () => boolean, label: string) {
  const end = performance.now() + 5000;
  while (!condition()) { check(performance.now() < end, label); await frame(); }
  await frame();
}
function Panes({ visible }: { visible: boolean }) {
  const active = useAppStore(s => s.activeSessionId);
  const retained = useAppStore(s => s.retainedSessionIds);
  return <div className="session-panes">{retained.map(id =>
    <SessionPane key={id} sessionId={id} visible={visible && id === active} />)}</div>;
}
const root = createRoot(document.getElementById("root")!);
const render = (visible = true) => flushSync(() => root.render(<I18nextProvider i18n={i18n}><Panes visible={visible} /></I18nextProvider>));
const select = (id: string) => useAppStore.getState().selectSession(id);
const pane = (id = "demo-a") => document.querySelector<HTMLElement>(`[data-session-pane="${id}"]`)!;
const rows = () => pane().querySelectorAll<HTMLElement>(".transcript-compaction-row");
const row = (n: number) => rows()[n - 1];
const button = (n: number) => row(n).querySelector<HTMLButtonElement>("button[aria-expanded]")!;
const panel = (n: number) => document.getElementById(button(n).getAttribute("aria-controls")!)!;
const scroller = () => pane().querySelector<HTMLElement>(".thread-scroll")!;
const gap = () => scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop;
const near = (a: number, b: number) => Math.abs(a - b) < 2;
function expanded(n: number, expected: boolean) {
  const title = button(n);
  check(title.type === "button" && title.getAttribute("aria-expanded") === String(expected), `Checkpoint ${n}: aria-expanded`);
  check(title.textContent === (expected ? "Collapse" : "View summary"), `Checkpoint ${n}: button label`);
  check(panel(n).hidden !== expected && Boolean(panel(n).getClientRects().length) === expected, `Checkpoint ${n}: visibility`);
}
function deliver(index: number) {
  useAppStore.getState().handleAgentEvent({ sessionId: "demo-a", ts: 1, event: { type: "compaction_end",
    ok: true, reason: "manual", willRetry: false, mark: contextCompactionMark(records[index]) } });
}
let callsBeforeDisclosure: number;
const probe = {
  async start() {
    await i18n.init({ lng: "en", resources: Object.fromEntries(Object.entries(catalogs).map(([id, translation]) => [id, { translation }])) });
    slotRegistry.register("demo.fixture", { slot: "blockRenderer", language: "demo.fixture:sample", component: () => <output>Plugin embed</output> }, []);
    useAppStore.setState({ sessions });
    render(); await select("demo-a");
    deliver(3); deliver(4);
    await until(() => rows().length === 5 && !pane().querySelector('[data-transcript-settling="true"]'), "All five marks are visible");
    check(!pane().querySelector(".transcript-compaction-row button, .transcript-compaction-row [title]"), "Live, blank, fallback and fresh-window marks must stay inert");
    check(row(1).textContent?.includes("no summary generated") && row(2).textContent?.includes("summary generation failed"), "Fallback copy changed");
    const previousPane = pane();
    history = records;
    await select("demo-a"); // Same mounted pane, same token counts: only the summary backfills.
    await until(() => !!button(4) && !!button(5), "Text-only backfill did not reach both history and tail");
    check(pane() === previousPane && !Array.from(rows()).slice(0, 3).some(r => r.querySelector("button")), "History revalidation replaced the pane or enabled non-summaries");
    deliver(4); await frame();
    expanded(4, false); expanded(5, false);
    check(!row(5).querySelector("[title]") && !panel(5).hasChildNodes(), "Collapsed summary is mounted or exposed by tooltip");
    check(near(row(3).offsetHeight, row(5).offsetHeight) && !row(5).closest('[role="separator"]'), "Disclosure must remain a single line with an accessible button");
    await until(() => gap() < 2 && scroller().scrollTop > 200, "Fixture must start pinned in an overflowing transcript");
    callsBeforeDisclosure = calls.length;
  },
  point(n: number, body = false) {
    const el = body ? panel(n) : button(n);
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    check(el.contains(document.elementFromPoint(x, y)), `Checkpoint ${n}: pointer target not visible at ${x}, ${y}`);
    return { x, y };
  },
  async pinnedOpen() {
    await until(() => !panel(5).hidden && gap() < 2, "Expanding a pinned checkpoint must retain the bottom");
    expanded(5, true); expanded(4, false);
    const body = panel(5), meta = row(5).querySelector(".transcript-compaction-meta")!;
    check(body.getAttribute("role") === "region" && document.getElementById(body.getAttribute("aria-labelledby")!)?.textContent?.includes("#5"), "Region has no checkpoint name");
    check(body.querySelector("h2")?.textContent === "Second checkpoint" && body.querySelector("li") && body.querySelectorAll("pre code").length === 2, "Checkpoint lost Markdown structure");
    check(!body.querySelector("iframe, img, audio, video, script, .mermaid-block, .pi-plugin-block-renderer") && body.textContent?.includes("Demo image"), "Summary activated embedded content");
    check(["video", "audio", "image", "source"].every(kind => body.textContent?.includes(`${kind} tail`)), "Suppressed media swallowed summary text");
    const tokens = formatCompactTokenCount(contextCompactionMark(records[4]).summaryTokens);
    check(row(5).textContent?.split(`≈${tokens} tokens`).length === 2 && meta.textContent?.includes("checkpoint-provider / checkpoint-model") && meta.querySelector("time")?.dateTime === createdAt, "Metadata missing or duplicated");
    check(body.clientHeight === Math.min(420, Math.floor(innerHeight / 2)) && body.scrollHeight > body.clientHeight, "Long Markdown is not bounded by its own scrollport");
    check(!body.getAnimations().length && matchMedia("(prefers-reduced-motion: reduce)").matches, "Unexpected disclosure motion");
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      const style = getComputedStyle(body);
      check(style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.borderTopWidth === "0px" && parseFloat(style.borderRadius) > 0 && style.color === getComputedStyle(document.body).color, `${theme}: expected a borderless prose tile`);
    }
  },
  async pinnedClosed() {
    await until(() => panel(5).hidden && gap() < 2, "Collapsing a pinned checkpoint must retain the bottom");
    expanded(4, false); expanded(5, false);
  },
  async innerScrolled() { await until(() => panel(5).scrollTop > 30, "Wheel did not scroll the summary"); check(gap() < 2, "Inner scrolling detached the transcript"); },
  async detachViaOutline() {
    const marker = [...pane().querySelectorAll<HTMLButtonElement>(".minimap-marker.user")].at(-1);
    check(marker, "Missing conversation outline");
    marker.click();
    await until(() => gap() > 50 && !!pane().querySelector(".jump-latest-btn"), "Outline navigation did not detach the transcript");
    return scroller().scrollTop;
  },
  enterTabOrder() {
    // Enter the normal tab sequence from the last actual control preceding the first summary.
    const prev = [...scroller().querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]
      .filter(el => el.getClientRects().length && (el.compareDocumentPosition(button(4)) & Node.DOCUMENT_POSITION_FOLLOWING)).at(-1);
    check(prev, "No preceding transcript control"); prev.focus({ preventScroll: true });
  },
  async focus(n: number, body = false) {
    const el = body ? panel(n) : button(n);
    // Key events reach the page asynchronously.
    await until(() => document.activeElement === el, `Focus did not reach checkpoint ${n}`);
    check(document.activeElement === el && el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none", `Missing keyboard focus on checkpoint ${n}`);
  },
  async detachedToggle(open: boolean, top: number) {
    await frame(); await frame();
    expanded(4, open); expanded(5, true);
    check(near(scroller().scrollTop, top), "Detached disclosure scrolled the transcript");
    if (open) {
      const meta = row(4).querySelector(".transcript-compaction-meta")!;
      check(!meta.querySelector("time") && meta.textContent?.includes("first-model") && !meta.textContent?.includes("current-provider"), "Model-only checkpoint borrowed missing metadata");
    }
  },
  async lifecycle() {
    check(callsBeforeDisclosure === calls.length, "Reading a summary performed an IPC operation");
    // The last mark moves from the memoized tail into history on the next message.
    useAppStore.getState().handleAgentEvent({ sessionId: "demo-a", ts: 2, event: { type: "message_end",
      message: { id: "after-checkpoint", role: "assistant", content: "Demo tail", createdAt, status: "complete" } } });
    await until(() => !!pane().querySelector('[data-minimap-id="after-checkpoint"]'), "Next turn was not appended");
    expanded(5, true);
    const original = pane();
    await select("demo-b");
    await until(() => pane("demo-b")?.dataset.visible === "true", "Second session was not selected");
    check(pane() === original && pane().inert && panel(5).hidden, "Retained hidden pane kept the summary open");
    const ids = [...document.querySelectorAll<HTMLButtonElement>(".transcript-compaction-row button[aria-controls]")].map(b => b.getAttribute("aria-controls"));
    check(ids.length === new Set(ids).size && ids.length === 3, "Duplicate or missing panel IDs across retained panes");
    await select("demo-a"); await frame(); expanded(4, false); expanded(5, false);
    flushSync(() => button(4).click()); expanded(4, true);
    render(false); render(true); expanded(4, false); // Leave the chat surface without changing the active session.
    check(original === pane(), "Fixture must retain the DOM while hidden");
    flushSync(() => button(5).click()); expanded(5, true);
    await select("demo-a"); await frame(); expanded(5, false); // Explicitly reopen the already-visible session.
  },
  async narrowLayout() {
    await until(() => innerWidth === 450, "Narrow fixture did not resize");
    for (const lng of Object.keys(catalogs)) {
      await i18n.changeLanguage(lng); await frame();
      const header = row(5).querySelector<HTMLElement>(".transcript-compaction-head")!;
      check(header.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(header).lineHeight)), `${lng}: collapsed checkpoint wraps at the supported pane width`);
    }
    flushSync(() => button(5).click());
    check(row(5).scrollWidth <= row(5).clientWidth && panel(5).clientHeight === Math.min(innerHeight / 2, 420), "Narrow panel overflow or wrong height cap");
  },
};
Object.assign(window, { compactionProbe: probe });
