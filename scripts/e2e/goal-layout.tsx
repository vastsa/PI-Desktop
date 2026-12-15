import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC, type ModeControlRequest, type ModeOverlay, type ModeRun, type ModeUpdateRequest } from "@pi-desktop/shared";
import { ComposerDock } from "../../apps/desktop/src/components/ComposerDock";
import { ModeRunStatusBar } from "../../apps/desktop/src/features/modes/ModeRunStatusBar";
import { startModesSync } from "../../apps/desktop/src/features/modes/modes-sync";
import { goalLayoutServices } from "./fixtures/goal-layout-store";

const i18n = createInstance();
const failures: string[] = [];
const measurements: unknown[] = [];
let checks = 0;
const check = (value: unknown, message: string) => { checks += 1; if (!value) failures.push(message); };
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function settle() { await frame(); await frame(); }
async function until(predicate: () => boolean, message: string) {
  for (let attempt = 0; attempt < 120; attempt += 1) { if (predicate()) return; await frame(); }
  throw new Error(message);
}
function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}
const box = (node: Element) => {
  const r = node.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
};
const overlaps = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

// The only clock seam is the browser clock/timer boundary. React effects run normally.
let now = 1_800_000_000_000;
let nextTimer = 0;
let callbacks = 0;
const intervals = new Map<number, { next: number; delay: number; fire: () => void }>();
const realNow = Date.now;
const realSetInterval = window.setInterval;
const realClearInterval = window.clearInterval;
Date.now = () => now;
window.setInterval = (handler: TimerHandler, delay = 0, ...args: unknown[]) => {
  if (typeof handler !== "function" || delay <= 0) throw new Error("Unexpected fixture interval");
  const id = ++nextTimer;
  intervals.set(id, { next: now + delay, delay, fire: () => { callbacks += 1; handler(...args); } });
  return id;
};
window.clearInterval = (id?: number) => { if (id !== undefined) intervals.delete(id); };
async function advance(ms: number) {
  const target = now + ms;
  for (;;) {
    const due = [...intervals.values()].filter((timer) => timer.next <= target).sort((a, b) => a.next - b.next)[0];
    if (!due) break;
    now = due.next;
    due.next += due.delay;
    flushSync(due.fire);
  }
  now = target;
  await settle();
}

const objective = "Verify a very long Goal objective without hiding controls. ".repeat(70) + "目标验收条件".repeat(80) + "x".repeat(500);
const acceptance = "- Deliver five chapters.\n- Check each chapter against the outline.";
const editedAcceptance = "- Deliver five chapters with a review note for each.";
const longElapsed = (1234 * 86_400 + 5 * 3600 + 6 * 60 + 7) * 1000;
let run: ModeRun = {
  id: "layout-run", sessionId: "layout-session", modeId: "goal", snapshotHash: "fixture",
  input: objective, stageId: "work", state: "paused", revision: 1,
  roundsCompleted: 2, tokensUsed: 0, maxTurns: 20, maxTokens: null, artifactPaths: {},
  elapsedMs: longElapsed, createdAt: "2000-01-01T00:00:00Z", updatedAt: "2000-01-01T00:00:00Z",
  composition: { entry: "work", objective: true, ui: { icon: "target", overlays: ["goal", "todo", "background"] } },
  details: { multiRound: true, objectiveEditable: true, acceptance, gates: [{ kind: "check", artifactId: "evidence", headings: ["Acceptance criteria", "Evidence"], check: "artifact:evidence" }] },
};
const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
let siblingRun: ModeRun | undefined;
const requests: ModeControlRequest[] = [];
const unexpectedRequests: string[] = [];
const otherSession = "another-layout-session";
const tasks = [
  { id: "task-one", sessionId: run.sessionId, command: "fixture background one", state: "running", commandShellId: "test", elapsedMs: 0 },
  { id: "task-two", sessionId: otherSession, command: "fixture background two", state: "running", commandShellId: "test", elapsedMs: 0 },
];
const todos = [{ content: "Fixture checklist step", status: "in_progress", priority: "high" }];
function emit() {
  for (const listener of listeners.get(IPC.event.modesChanged) ?? []) listener({ sessionId: run.sessionId, run });
}
function push(patch: Partial<ModeRun>) {
  run = { ...run, ...patch, revision: run.revision + 1 };
  flushSync(emit);
}
window.piDesktop = {
  channels: IPC, platform: "win32",
  on(channel, listener) {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener); listeners.set(channel, set);
    return () => { set.delete(listener); };
  },
  async invoke<T>(channel: string, ...args: unknown[]) {
    let data: unknown;
    if (channel === IPC.invoke.modesCatalog) {
      data = { directory: "/isolated/modes", modes: [], diagnostics: [] };
    } else if (channel === IPC.invoke.modesRunListOpen) {
      data = { runs: args[0] === run.sessionId ? (siblingRun ? [siblingRun, run] : [run]) : [] };
    } else if (channel === IPC.invoke.modesRunGet) {
      data = { run: args[0] === run.sessionId ? run : null };
    } else if (channel === IPC.invoke.goalsGet) {
      data = { goal: null };
    } else if (channel === IPC.invoke.modesRunReviewArtifact) {
      data = { artifact: { artifactId: "report", revision: 3, content: objective } };
    } else if (channel === IPC.invoke.todosGet) {
      const { sessionId } = args[0] as { sessionId: string };
      data = { sessionId, todos: sessionId === run.sessionId ? todos : [], revision: 1, updatedAt: now };
    } else if (channel === IPC.invoke.backgroundTasksList) {
      data = { tasks, version: 1 };
    } else if (channel === IPC.invoke.backgroundTasksOutput) {
      const { id } = args[0] as { id: string };
      data = { id, state: "running", stdout: id + " output", stderr: "", truncated: false };
    } else if (channel === IPC.invoke.modesRunUpdate) {
      const request = args[0] as ModeUpdateRequest;
      if (request.runId !== run.id || request.sessionId !== run.sessionId || request.expectedRevision !== run.revision
        || request.acceptance !== editedAcceptance || request.input !== undefined || request.budget !== undefined || !run.details) {
        throw new Error("Saving criteria sent the wrong run or changed unrelated fields");
      }
      run = { ...run, details: { ...run.details, acceptance: request.acceptance }, revision: run.revision + 1 };
      data = { run, continue: false };
    } else if (channel === IPC.invoke.modesRunControl) {
      const request = args[0] as ModeControlRequest;
      if (request.runId !== run.id || request.sessionId !== run.sessionId || request.expectedRevision !== run.revision) {
        throw new Error("Control lost the displayed run identity/revision");
      }
      if (request.action !== "pause" && request.action !== "resume") throw new Error("Unexpected destructive control");
      requests.push(request);
      const elapsedMs = (run.elapsedMs ?? 0) + (run.state === "running" ? Math.max(0, now - (run.activeSinceMs ?? now)) : 0);
      run = { ...run, state: request.action === "pause" ? "paused" : "running", elapsedMs,
        activeSinceMs: request.action === "resume" ? now : undefined, revision: run.revision + 1 };
      data = { run, continue: false };
    } else {
      unexpectedRequests.push(channel);
      throw new Error(`Unexpected fixture IPC: ${channel}`);
    }
    return { ok: true as const, data: data as T };
  },
};
const host = document.createElement("div");
host.id = "root";
document.body.append(host);
const root = createRoot(host);
let disposeSync: (() => void) | undefined;
function Fixture() {
  return <main data-testid="goal-layout" style={{ width: "100%", height: "100%", padding: 8, overflow: "auto" }}>
    <ModeRunStatusBar sessionId={run.sessionId} />
  </main>;
}

function renderDock(sessionId: string) {
  flushSync(() => root.render(<I18nextProvider i18n={i18n}>
    <main style={{ position: "relative", height: "100dvh" }}>
      <div className="thread-scroll" style={{ height: "100%" }}><div className="thread-content">Fixture transcript</div></div>
      <ComposerDock variant="docked" sessionId={sessionId} localToolsAllowed>
        <div className="composer-shell"><textarea className="composer-textarea" data-testid="test-input" aria-label="Fixture input" /></div>
      </ComposerDock>
    </main>
  </I18nextProvider>));
}

async function dockGeometry(phase: string) {
  await settle();
  const dock = element('[data-composer-dock="docked"]');
  const height = () => Math.round(box(dock).height);
  const reserve = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--composer-dock-height"));
  await until(() => height() === reserve(), phase + ": dock height not published");
  const input = element('[data-testid="test-input"]');
  const stack = element(".composer-stack");
  const visible = [...document.querySelectorAll<HTMLElement>('.mode-run-bar, .dock, [data-testid="mode-decision-card"]')];
  for (const overlay of visible) {
    check(stack.contains(overlay), phase + ": overlay is outside the measured stack");
    check(!overlaps(box(overlay), box(input)), phase + ": overlay covers the input");
    bounded(overlay, phase + "/overlay");
  }
  for (let i = 0; i < visible.length; i++) for (let j = i + 1; j < visible.length; j++) {
    check(!overlaps(box(visible[i]), box(visible[j])), phase + ": overlays overlap");
  }
  check(parseFloat(getComputedStyle(element(".thread-content")).paddingBottom) === reserve() + 16,
    phase + ": transcript reserve was not updated");
  target(input);
  measurements.push({ phase, height: height(), reserve: reserve(), overlays: visible.length });
  return height();
}

async function exerciseDualDock() {
  const visibility = (overlays: ModeOverlay[]) => push({ composition: { entry: "work", objective: true, ui: { icon: "target", overlays } } });
  visibility(["goal", "todo", "background"]);
  renderDock(run.sessionId);
  await until(() => Boolean(document.querySelector(".dock-tablist")), "Combined task tabs not loaded");
  check(document.querySelectorAll(".mode-run-bar, .dock").length === 2, "Goal and task dock must be separate overlays");
  const sibling: ModeRun = { ...run, id: "layout-plan", modeId: "plan", stageId: "draft", state: "running", revision: 1 };
  const broadcast = (row: ModeRun) => flushSync(() => {
    siblingRun = row.state === "stopped" ? undefined : row;
    for (const listener of listeners.get(IPC.event.modesChanged) ?? []) listener({ sessionId: row.sessionId, run: row });
  });
  broadcast(sibling);
  await until(() => document.querySelectorAll(".mode-run-bar").length === 2, "Second progress panel not visible");
  check(Boolean(document.querySelector(".dock")), "Second progress panel hid task dock");
  await dockGeometry("goal-plan-and-tasks");
  broadcast({ ...sibling, state: "stopped", revision: 2 });
  check(document.querySelectorAll(".mode-run-bar").length === 1, "Closing Plan hid its sibling Goal");
  const click = (selector: string) => flushSync(() => element(selector).click());
  click('.dock-tab[id$="-todo-tab"]');
  check(element(".dock-panel").textContent?.includes(todos[0].content), "Todo tab lost the checklist");
  await dockGeometry("todo-expanded");
  visibility(["todo", "background"]);
  push({ modeId: "custom-inspection", state: "running", waitReason: undefined });
  const tray = '[data-testid="mode-decision-card"]';
  check(!document.querySelector(tray + ", .mode-run-bar"), "Ordinary work must not show a decision or Goal bar");
  push({ state: "waiting", waitReason: "approval", workflowDecision: { kind: "start" } });
  await dockGeometry("custom-manual-start");
  check(box(element(tray)).bottom <= box(element(".dock")).top, "Manual start must be above the task dock");
  check(element(".dock-panel").textContent?.includes(todos[0].content), "Approval hid the existing todo list");
  push({ workflowDecision: { kind: "approval", artifactId: "report", artifactRevision: 3, expiresAtMs: Date.now() + 60000 } });
  await until(() => document.querySelector(".mode-artifact-content")?.textContent === objective, "Immutable report not visible");
  await dockGeometry("custom-artifact-review");
  check(box(element(tray)).bottom <= box(element(".dock")).top, "Artifact review must be above the task dock");
  check(box(element(".dock")).bottom <= box(element('[data-testid="test-input"]')).top, "Task dock must remain above composer input");
  push({ state: "running", waitReason: undefined, workflowDecision: undefined });
  check(!document.querySelector(tray + ", .mode-run-bar"), "Decision tray did not disappear after settlement");
  click('.dock-tab[id$="-tasks-tab"]');
  await until(() => Boolean(document.querySelector(".task-main")), "Task panel did not open");
  const taskHeight = await dockGeometry("tasks-expanded");
  click(".task-main");
  await until(() => document.querySelector(".task-output")?.textContent?.includes("task-one output") === true, "Task output did not load");
  check(await dockGeometry("output-expanded") > taskHeight, "Expanded task log was not measured");
  click(".dock-toggle");
  await until(() => element(".dock-toggle").getAttribute("aria-expanded") === "false", "Task dock did not collapse");
  await dockGeometry("tasks-collapsed");
  renderDock(otherSession);
  await until(() => document.querySelector(".dock-header .dock-live") !== null, "Other session task did not load");
  check(!document.querySelector(".task-output, .mode-run-bar, .dock-tablist"), "Prior session overlays leaked after switching");
  click(".dock-toggle");
  check(element(".task-command").textContent === tasks[1].command, "Task dock rendered the wrong session");
  await dockGeometry("other-session");
  renderDock(run.sessionId);
  await until(() => Boolean(document.querySelector(".dock-tablist")), "Original task dock did not restore");
  visibility(["goal"]);
  check(!document.querySelector(".dock") && document.querySelector(".mode-run-bar"), "Goal-only view retained the task overlay");
  await dockGeometry("tasks-hidden");
  visibility(["goal", "background"]);
  await until(() => Boolean(document.querySelector(".dock-live")), "Task did not remain running when restored");
  click(".dock-toggle");
  check(element(".task-row").dataset.state === "running" && element(".task-command").textContent === tasks[0].command,
    "Changing overlays or sessions changed the running task");
  check(!document.querySelector(".dock-tablist"), "Hidden Todo still has a tab");
  await dockGeometry("background-restored");
}
function label(key: string) { return i18n.t(`modes.run.${key}`); }
function button(key: string): HTMLButtonElement {
  const scope = key === "cancelEdit" || key === "save" ? ".mode-run-edit" : ".mode-run-actions";
  const text = key === "objective" ? i18n.t(document.querySelector(".mode-run-details") ? "goalBar.collapse" : "goalBar.expand")
    : label(key === "cancelEdit" ? "cancel" : key);
  const found = [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find((item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === text);
  if (!found) throw new Error(`Missing action ${key}: ${text}`);
  return found;
}
function target(node: HTMLElement) {
  node.scrollIntoView({ block: "nearest", inline: "nearest" });
  const r = node.getBoundingClientRect();
  const point = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  check(r.width > 0 && r.height > 0 && point.x >= 0 && point.x < innerWidth && point.y >= 0 && point.y < innerHeight, "Native input target outside viewport");
  check(node.contains(document.elementFromPoint(point.x, point.y)), "Native input target is covered");
  return point;
}
function bounded(node: HTMLElement, name: string) {
  const r = box(node);
  check(r.left >= -0.5 && r.right <= innerWidth + 0.5, `${name}: outside viewport ${JSON.stringify(r)}`);
  check(node.scrollWidth <= node.clientWidth + 1, `${name}: horizontal overflow ${node.scrollWidth}/${node.clientWidth}`);
}
function geometry(phase: string) {
  const bar = element(".mode-run-bar");
  const rounds = element(".mode-run-rounds");
  const elapsed = element(".mode-run-elapsed");
  const r = box(rounds), e = box(elapsed);
  check(getComputedStyle(bar).display === "flex", "Built production mode stylesheet missing");
  check(rounds.nextElementSibling === elapsed, `${phase}: elapsed is not the next metadata item`);
  check(Math.abs((r.top + r.bottom) / 2 - (e.top + e.bottom) / 2) <= 2 && e.left >= r.right - 0.5 && e.left - r.right <= 16,
    `${phase}: elapsed is not immediately right of rounds: ${JSON.stringify({ rounds: r, elapsed: e })}`);
  check(!/\{\{|modes\.run\./.test(elapsed.getAttribute("aria-label") ?? ""), `${phase}: unresolved elapsed accessible label: ${elapsed.getAttribute("aria-label")}`);
  check(Boolean(elapsed.getAttribute("aria-label")) && elapsed.title === elapsed.getAttribute("aria-label"), `${phase}: elapsed accessible title missing`);
  check(/^\d+ [dhms](?: \d+ [dhms])*$/.test(elapsed.textContent ?? ""), `${phase}: duration symbols/spacing are invalid`);
  bounded(bar, `${phase}/bar`);
  bounded(element(".mode-run-summary"), `${phase}/metadata`);
  bounded(element(".mode-run-actions"), `${phase}/actions`);
  const actions = [...document.querySelectorAll<HTMLButtonElement>(".mode-run-actions button")];
  for (const action of actions) {
    const name = action.getAttribute("aria-label") ?? action.textContent?.trim();
    check(Boolean(name) && action.tabIndex >= 0 && !action.disabled, `${phase}: action is not accessible`);
    if (["resume", "pause", "edit", "remove"].some((key) => label(key) === name)) {
      check(Boolean(action.querySelector('svg[aria-hidden="true"]')) && action.textContent?.trim() === "", `${phase}: ${name} is not icon-only`);
    }
    bounded(action, `${phase}/${name}`);
    check(!overlaps(e, box(action)) && !overlaps(r, box(action)), `${phase}: metadata overlaps ${name}`);
    target(action);
  }
  for (let i = 0; i < actions.length; i++) for (const other of actions.slice(i + 1)) {
    check(!overlaps(box(actions[i]), box(other)), `${phase}: actions overlap`);
  }
  if (phase === "paused") {
    check(elapsed.textContent === "1234 d 5 h 6 m 7 s", "Long duration lost units or exact spacing");
  }
  measurements.push({ phase, rounds: r, elapsed: e, actions: actions.map((item) => ({ name: item.getAttribute("aria-label") ?? item.textContent, ...box(item) })) });
}
function elapsedText() { return element(".mode-run-elapsed").textContent; }
function seconds(value: number) { return `${value} s`; }

const probe = {
  async mount(language: "en" | "zh-CN") {
    await i18n.init({ lng: language, fallbackLng: "en", resources: {
      en: { translation: catalogs.en }, "zh-CN": { translation: catalogs["zh-CN"] },
    }, interpolation: { escapeValue: false } });
    document.documentElement.lang = language;
    document.documentElement.dataset.theme = "dark";
    disposeSync = startModesSync();
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><Fixture /></I18nextProvider>));
    await until(() => Boolean(document.querySelector(".mode-run-elapsed")), "Mode run did not load through IPC");
    await document.fonts.ready; await settle();
    geometry("paused");
    check(intervals.size === 0, "Paused run owns a ticking interval");
    return { viewport: [innerWidth, innerHeight], objectiveLength: objective.length };
  },
  async target(key: string) {
    await settle();
    return target(button(key));
  },
  async enterAcceptance() {
    const field = element<HTMLTextAreaElement>(".mode-run-edit label:nth-of-type(2) textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, editedAcceptance);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  },
  async after(key: string) {
    if (key === "resume" || key === "pause") {
      await until(() => element(".mode-run-bar").dataset.state === (key === "resume" ? "running" : "paused") && element(".mode-run-bar").getAttribute("aria-busy") === "false", `${key} did not settle`);
      check(requests.at(-1)?.action === key, `${key} did not reach the preload boundary`);
      check(intervals.size === (key === "resume" ? 1 : 0), `${key}: active timer ownership wrong`);
    }
    await settle();
    if (key === "edit") {
      const input = element<HTMLTextAreaElement>(".mode-run-edit-objective textarea");
      check(input.value === objective, "Long objective changed in the edit form");
      check(!document.querySelector(".mode-run-details"), "Edit must not open read-only details");
      check(element<HTMLTextAreaElement>(".mode-run-edit label:nth-of-type(2) textarea").value === run.details?.acceptance, "Edit did not load the saved criteria");
      bounded(input, "Long objective editor"); bounded(element(".mode-run-edit"), "Run edit form");
      geometry("edit");
    } else if (key === "objective") {
      const trigger = button(key);
      const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
      check((trigger.getAttribute("aria-expanded") === "true") === Boolean(panel), "Disclosure state mismatch");
      if (panel) {
        check(!document.querySelector(".mode-run-edit"), "Details must not display the editor");
        check(panel.querySelector("p")?.textContent === objective, "Initial request text changed");
        check(panel.querySelector(".mode-run-acceptance p")?.textContent === run.details?.acceptance, "Details did not display saved acceptance text verbatim");
        check(!panel.textContent?.includes("artifact:evidence"), "An internal check is not acceptance text");
        check(!panel.querySelector("textarea, input, button"), "Details must be read-only");
        const budget = panel.querySelectorAll(".mode-run-budget-details .goal-bar-fact");
        check(budget.length === 3 && box(budget[0]!).top === box(budget[1]!).top, "Both limits must share one row");
        check(panel.querySelector("dl")?.textContent?.includes("20") === true, "Run budget is absent from Goal details");
        check(box(panel).top >= box(trigger).bottom && panel.scrollHeight > panel.clientHeight, "Long objective must scroll below the header");
        bounded(panel, "Objective details");
        geometry("details");
      }
    } else if (key === "remove") {
      check(Boolean(document.querySelector(".mode-run-confirm[role='alert']")), `${key}: confirmation missing`);
      geometry(`${key}-confirmation`);
    } else if (key === "save") {
      await until(() => !document.querySelector(".mode-run-edit"), "Save did not close the editor");
      check(!document.querySelector(".mode-run-details") && run.details?.acceptance === editedAcceptance,
        "Save did not persist only the accepted criteria or opened Details");
    } else if (key === "cancelEdit") {
      check(!document.querySelector(".mode-run-edit"), "Edit cancel did not close form");
    } else if (key === "cancel") {
      check(!document.querySelector(".mode-run-confirm"), "Confirmation cancel failed");
    }
  },
  async previewDecision() {
    push({ modeId: "document-review", state: "waiting", waitReason: "approval", activeTurnId: undefined,
      composition: { entry: "work", objective: false, ui: { icon: "clipboard", overlays: ["todo", "background"] } },
      workflowDecision: { kind: "approval", artifactId: "report", artifactRevision: 3, expiresAtMs: Date.now() + 60000 } });
    renderDock(run.sessionId);
    await until(() => Boolean(document.querySelector(".mode-artifact-content") && document.querySelector(".dock-tablist")), "Review preview did not mount");
    await settle();
  },
  async clockStart() {
    push({ state: "running", elapsedMs: 5000, activeSinceMs: now }); await settle();
    check(elapsedText() === seconds(5) && intervals.size === 1, "Active timer did not initialize");
    await advance(1000);
    check(elapsedText() === seconds(6), "Active timer did not tick with controlled clock");
    push({ elapsedMs: 20_000, activeSinceMs: now }); await settle();
    check(elapsedText() === seconds(20) && intervals.size === 1, "Revision did not recompute/re-own timer");
    await advance(1000);
    check(elapsedText() === seconds(21), "Revised timer did not tick");
  },
  async frozen() {
    const frozen = elapsedText(); await advance(5000);
    check(frozen === seconds(21) && elapsedText() === frozen && intervals.size === 0, "Paused timer kept counting");
  },
  async cleanup() {
    await advance(1000);
    check(elapsedText() === seconds(22), "Resumed timer lost accumulated time");
    push({ id: "legacy-run", state: "running", elapsedMs: undefined, activeSinceMs: undefined }); await settle();
    check(elapsedText() === seconds(0) && intervals.size === 0, "Legacy replacement inferred time or leaked timer");
    push({ id: "active-replacement", state: "running", elapsedMs: 3000, activeSinceMs: now }); await settle();
    check(elapsedText() === seconds(3) && intervals.size === 1, "Replacement run did not initialize its timer");
    await exerciseDualDock();
    check(unexpectedRequests.length === 0, "Views sent unexpected or destructive IPC: " + unexpectedRequests.join(", "));
    flushSync(() => root.unmount()); disposeSync?.();
    check(intervals.size === 0, "Unmount leaked timer");
    const before = callbacks; await advance(5000);
    check(callbacks === before, "Timer fired after unmount");
    check([...listeners.values()].every((set) => set.size === 0), "Mode sync listeners survived disposal");
    check(goalLayoutServices.toasts.length === 0, `Unexpected errors: ${goalLayoutServices.toasts.join("; ")}`);
    Date.now = realNow; window.setInterval = realSetInterval; window.clearInterval = realClearInterval;
    return { checks, failures, measurements, requests, timerCallbacks: callbacks };
  },
};
Object.assign(globalThis, { goalLayout: probe });
