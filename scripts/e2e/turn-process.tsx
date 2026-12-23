import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { applyMessageUpdate, type AppSettings, type UiMessage } from "@pi-desktop/shared";
import { AssistantTurn } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { ShowThinkingRow } from "../../apps/desktop/src/components/settings/ShowThinkingRow";
import { TranscriptDisplayModeRow } from "../../apps/desktop/src/components/settings/TranscriptDisplayModeRow";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { TranscriptSearchContext } from "../../apps/desktop/src/lib/transcript-search-context";
import type { TranscriptSearchTarget } from "../../apps/desktop/src/lib/transcript-reading";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const message = (
  id: string,
  role: UiMessage["role"],
  content: string,
  extra: Partial<UiMessage> = {},
): UiMessage => ({
  id,
  role,
  content,
  createdAt: "2026-09-17T00:00:00.000Z",
  ...extra,
});

const tool = (
  id: string,
  toolName: string,
  extra: Partial<UiMessage> = {},
): UiMessage =>
  message(id, "tool", "", {
    toolName,
    toolCallId: `call-${id}`,
    toolStatus: "success",
    ...extra,
  });

const run = (id: string, command: string): UiMessage =>
  tool(id, "Bash", {
    toolArgs: { command },
    toolResult: { details: { stdout: "ok", exitCode: 0 } },
  });

/** Real mounted React components: disclosure ownership, preference and search. */
export async function turnProcessProbe() {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const container = document.createElement("div");
  // Keep the collapse rail's gutter inside the viewport, like the real
  // .thread-content padding does, so hit testing can address it.
  container.style.cssText =
    "width: 800px; max-width: 100%; padding-left: 32px; box-sizing: border-box;";
  document.body.append(container);
  const initialSettings = useAppStore.getState().settings;
  const baseSettings: AppSettings = {
    defaultMode: "agent",
    theme: "light",
    enterToSend: true,
    onboardingDismissed: true,
    transcriptDisplayMode: "command-first",
  };
  const setSettings = (patch: Partial<AppSettings> = {}) =>
    flushSync(() => useAppStore.setState({ settings: { ...baseSettings, ...patch } }));
  setSettings();
  const errors: unknown[] = [];
  const root = createRoot(container, {
    onUncaughtError: (error) => errors.push(error),
  });
  const notes: string[] = [];
  const metrics: Record<string, unknown> = {};
  const check = (value: unknown, name: string) => {
    assert(value, name);
    notes.push(name);
  };
  const render = (
    messages: UiMessage[],
    active = false,
    search: TranscriptSearchTarget | null = null,
    key = "turn",
  ) => {
    const entry = buildTranscriptEntries(messages).entries.find(
      (item) => item.kind === "assistant-turn",
    );
    assert(entry?.kind === "assistant-turn", "missing turn");
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <TranscriptSearchContext.Provider value={search}>
            <AssistantTurn key={key} entry={entry} isActive={active} />
          </TranscriptSearchContext.Provider>
        </I18nextProvider>,
      ),
    );
    assert(!errors.length, `React error: ${errors.map(String).join("; ")}`);
  };
  const processHeaders = () =>
    [...container.querySelectorAll<HTMLButtonElement>(".turn-process > button")];
  const firstProcess = () => container.querySelector<HTMLElement>(".turn-process-body");
  const visible = (element: Element | null) =>
    Boolean(element?.getBoundingClientRect().height);
  const leftOf = (element: Element | null) =>
    element?.getBoundingClientRect().left;
  const nearLeft = (left: number | undefined, right: number | undefined) =>
    typeof left === "number" && typeof right === "number" &&
    Math.abs(left - right) < 0.75;
  const pointIn = (element: Element | null) => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return document.elementFromPoint(
      rect.left + Math.min(6, rect.width / 2),
      rect.top + rect.height / 2,
    );
  };
  const owns = (header: Element | null, target: Element | null) =>
    Boolean(header && target && header.contains(target));
  const railHit = (rail: Element | null) => {
    if (!rail) return null;
    const rect = rail.getBoundingClientRect();
    return document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
  };
  const rectOf = (element: Element | null) => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      width: rect.width,
      top: rect.top,
      bottom: rect.bottom,
    };
  };
  const fontSize = (element: Element | null) =>
    element ? Number.parseFloat(getComputedStyle(element).fontSize) : NaN;
  const color = (element: Element | null) =>
    element ? getComputedStyle(element).color : "";
  const click = (element: HTMLElement | null) => {
    assert(element, "missing click target");
    flushSync(() => element.click());
  };
  const row = (id: string) =>
    container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  const allCollapsed = () =>
    [...container.querySelectorAll<HTMLElement>("[aria-expanded]")].every(
      (element) => element.getAttribute("aria-expanded") === "false",
    );

  const intro = message("intro", "assistant", "Inspecting the files", {
    thinking: "reasoning detail",
    status: "complete",
  });
  const read = tool("read", "Read", {
    toolResult: "read output",
    toolArgs: { path: "src/example.ts" },
  });
  const grep = tool("grep", "Grep", {
    toolResult: "grep output",
    toolArgs: { query: "todo" },
  });
  const bash1 = run("bash1", "pnpm test");
  const bash2 = run("bash2", "pnpm build");
  const edit = tool("edit", "Edit", {
    toolResult: "edit output",
    toolArgs: { path: "src/example.ts" },
  });
  const answer = message("answer", "assistant", "The fix is ready.", {
    status: "complete",
    createdAt: "2026-09-17T00:00:03.000Z",
    responseDurationMs: 1000,
  });
  const mixed = [intro, read, grep, bash1, bash2, edit, answer];
  // No progress paragraph between these rows: the folded group must be one
  // contiguous ordinary stretch around both run rows.
  const contiguous = [read, grep, bash1, bash2, edit, answer];

  try {
    setSettings({ showThinking: false });
    const progress = "Checking references.";
    const markdown = "**Ready.**";
    const marked = { type: "text" as const, length: progress.length,
      signature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }) };
    const unmarked = { type: "text" as const, length: markdown.length };
    const identity = message("phased", "assistant", "", { status: "streaming" });
    const append = (snapshot: UiMessage, deltaText: string) => applyMessageUpdate(snapshot, {
      type: "message_update", stream: "delta", message: identity, deltaText,
    });
    const live = append({ ...identity,
      providerReplay: { version: 1, blocks: [{ ...marked, length: 0 }] },
    }, progress);
    const copyButton = () => container.querySelector<HTMLButtonElement>(`.message-actions button[aria-label="${i18n.t("chat.copy")}"]`);
    const copyReply = async () => {
      // Exercise the mounted toolbar button without touching the user's clipboard.
      const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      let payload: string | undefined;
      Object.defineProperty(navigator, "clipboard", { configurable: true,
        value: { writeText: async (text: string) => { payload = text; } } });
      try {
        click(copyButton());
        await Promise.resolve();
        return payload;
      } finally {
        if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    };
    render([live], true, null, "phased");
    check(visible(firstProcess()) && firstProcess()?.querySelector(".message-bubble")?.textContent === progress &&
      !container.querySelector(".message-col > .message-bubble, .thinking:not([hidden])") && !copyButton(),
      "live commentary is visible only as process prose with thinking hidden");
    const answered = append({ ...live,
      providerReplay: { version: 1, blocks: [marked, { ...unmarked, length: 0 }] },
    }, markdown);
    render([answered], true, null, "phased");
    check(row("phased")?.textContent === "Ready." && !row("phased")?.closest(".turn-process"),
      "the answer streams outside the commentary disclosure");
    const settled = { ...answered, status: "complete" as const };
    for (const [key, savedRow] of [["phased", settled], ["reopened", structuredClone(settled)]] as const) {
      render([savedRow], false, null, key);
      check(processHeaders()[0]?.getAttribute("aria-expanded") === "false" && row("phased")?.textContent === "Ready.",
        `${key}: completion folds progress without hiding the answer`);
      click(processHeaders()[0]);
      check(firstProcess()?.querySelector(".message-bubble")?.textContent === progress && await copyReply() === markdown,
        `${key}: opening the process reveals the commentary, but Copy writes only the raw answer`);
    }
    render([{ ...settled, providerReplay: { version: 1, blocks: [{ ...marked, signature: "msg_legacy" }, unmarked] } }],
      false, null, "legacy-unsigned");
    check(!processHeaders().length && row("phased")?.textContent === `${progress}Ready.` && await copyReply() === settled.content,
      "legacy saved text without an explicit phase still displays and copies in full");
    setSettings();

    // One disclosure per turn: the Bash rows are rows inside the turn's process,
    // not siblings of it, so a long turn collapses in one gesture.
    render(mixed, true, null, "settling-activity-group");
    const bash1Row = () => row("bash1");
    const bash2Row = () => row("bash2");
    check(Boolean(bash1Row()) && Boolean(bash2Row()), "both adjacent Bash rows render");
    check(
      container.querySelectorAll(".turn-process").length === 1,
      "a turn renders exactly one process disclosure",
    );
    check(
      bash1Row()?.closest(".turn-process") !== null &&
        bash2Row()?.closest(".turn-process") !== null,
      "every Bash row lives inside that one disclosure",
    );
    check(
      bash1Row()?.closest(".turn-run-row") !== null &&
        bash1Row()?.closest(".turn-run-row") !== bash2Row()?.closest(".turn-run-row"),
      "adjacent Bash rows each render standalone",
    );
    check(
      bash1Row()?.closest(".process-activity-group") === null &&
        bash1Row()?.closest(".tool-activity-group") === null,
      "Bash rows are not folded into an activity group",
    );
    check(
      processHeaders()[0]?.querySelector(".tool-activity-count")?.textContent ===
        i18n.t("chat.processTools", { count: 5 }),
      "the process header counts every tool once",
    );
    const previousGroupHeader = container.querySelector<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    );
    check(
      previousGroupHeader?.getAttribute("aria-expanded") === "false" &&
        previousGroupHeader.parentElement?.querySelector(".tool-row") === null,
      "the previous activity group folds once later steps take over and mounts no children",
    );
    render(mixed, false, null, "settling-activity-group");
    check(
      processHeaders()[0]?.getAttribute("aria-expanded") === "false" &&
        firstProcess()?.childElementCount === 0,
      "the completed process starts closed and mounts no tool payload rows",
    );
    check(
      row("bash1") === null && row("bash2") === null,
      "the collapsed process mounts no Bash rows",
    );
    check(
      row("read") === null && row("grep") === null,
      "non-run work stays out of the DOM while the process is collapsed",
    );
    // Opening the one top-level disclosure reveals the whole run: the groups and
    // the standalone Bash rows alike.
    click(processHeaders()[0] ?? null);
    const completedGroupHeader = container.querySelector<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    );
    check(
      visible(bash1Row()) && visible(bash2Row()),
      "opening the process reveals the Bash rows",
    );
    const foldedGroupLabel =
      completedGroupHeader?.querySelector(".tool-activity-label")?.textContent ?? "";
    check(
      row("read") === null && completedGroupHeader?.getAttribute("aria-expanded") === "false",
      "opening the process reveals the folded activity group, not its tool rows",
    );
    check(
      foldedGroupLabel.includes(i18n.t("chat.activityBucket.search")) &&
        foldedGroupLabel.includes(i18n.t("chat.activityBucket.read")) &&
        completedGroupHeader?.querySelector(".tool-activity-ops")?.textContent ===
          i18n.t("chat.activityOps", { count: 2 }),
      "a folded group header names the actions it contains and the operation count",
    );

    // Real geometry and hit testing: the turn title, a nested group title and a
    // Bash row share one left edge, and the collapse rail owns its gutter.
    const topHeader = processHeaders()[0] ?? null;
    const nestedHeader = container.querySelector<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    );
    const bashHeader = bash1Row()?.querySelector<HTMLElement>(".tool-row-header") ?? null;
    const bashHead = bash1Row()?.querySelector<HTMLElement>(".tool-row-head.is-run") ?? null;
    const topIcon = topHeader?.querySelector(".tool-activity-icon") ?? null;
    const nestedIcon = nestedHeader?.querySelector(".tool-activity-icon") ?? null;
    const bashIcon = bashHeader?.querySelector(".tool-row-icon") ?? null;
    const topLabel = topHeader?.querySelector(".tool-activity-label") ?? null;
    const nestedLabel = nestedHeader?.querySelector(".tool-activity-label") ?? null;
    const bashLabel = bashHeader?.querySelector(".tool-row-name") ?? null;
    check(
      nearLeft(leftOf(topIcon), leftOf(nestedIcon)) &&
        nearLeft(leftOf(nestedIcon), leftOf(bashIcon)),
      "turn, group and run icons share one left edge",
    );
    check(
      nearLeft(leftOf(topLabel), leftOf(nestedLabel)) &&
        nearLeft(leftOf(nestedLabel), leftOf(bashLabel)),
      "turn, group and run titles share one text line",
    );
    const topProcess = topHeader?.parentElement ?? null;
    check(
      topHeader !== null &&
        topProcess !== null &&
        Math.abs(
          topHeader.getBoundingClientRect().width -
            topProcess.getBoundingClientRect().width,
        ) < 1,
      "the turn header hairline spans the transcript band",
    );
    check(
      nearLeft(leftOf(topHeader), leftOf(topIcon)) &&
        nearLeft(leftOf(nestedHeader), leftOf(bashHead)),
      "the turn row starts at the prose edge and nested fills share their gutter",
    );
    check(
      owns(topHeader, pointIn(topIcon)) &&
        owns(nestedHeader, pointIn(nestedIcon)) &&
        owns(bashHeader, pointIn(bashIcon)),
      "each disclosure header owns its content hit target",
    );
    check(
      fontSize(topLabel) > fontSize(nestedLabel) &&
        fontSize(nestedLabel) === fontSize(bashLabel),
      "the nested group title is smaller than the turn title and matches run-row type",
    );
    check(
      color(topLabel) !== color(nestedLabel) &&
        color(nestedLabel) !== color(bashLabel),
      "the nested group title uses a quieter colour than the turn and run rows",
    );
    const topRail = firstProcess()?.querySelector<HTMLElement>(
      ":scope > .disclosure-collapse-rail",
    ) ?? null;
    check(
      topRail !== null && railHit(topRail) === topRail,
      "the turn collapse rail owns its gutter hit target",
    );
    if (nestedHeader?.getAttribute("aria-expanded") !== "true") {
      click(nestedHeader);
    }
    const nestedBody = nestedHeader?.parentElement?.querySelector<HTMLElement>(
      ":scope > .process-activity-body",
    ) ?? null;
    const nestedRail = nestedBody?.querySelector<HTMLElement>(
      ":scope > .disclosure-collapse-rail",
    ) ?? null;
    check(
      nestedRail !== null && railHit(nestedRail) === nestedRail,
      "the nested group collapse rail owns its gutter hit target",
    );
    metrics.desktop = {
      icons: [leftOf(topIcon), leftOf(nestedIcon), leftOf(bashIcon)],
      labels: [leftOf(topLabel), leftOf(nestedLabel), leftOf(bashLabel)],
      headers: [leftOf(topHeader), leftOf(nestedHeader), leftOf(bashHead)],
      turnRail: rectOf(topRail),
      groupRail: rectOf(nestedRail),
    };
    container.style.width = "420px";
    check(
      nearLeft(leftOf(topIcon), leftOf(nestedIcon)) &&
        nearLeft(leftOf(nestedIcon), leftOf(bashIcon)),
      "the shared left edge survives a narrow transcript",
    );
    check(
      topRail !== null && railHit(topRail) === topRail &&
        nestedRail !== null && railHit(nestedRail) === nestedRail,
      "both collapse rails stay usable in a narrow transcript",
    );
    metrics.narrow = {
      icons: [leftOf(topIcon), leftOf(nestedIcon), leftOf(bashIcon)],
      turnRail: rectOf(topRail),
      groupRail: rectOf(nestedRail),
    };
    container.style.width = "800px";

    check(
      bash1Row()?.classList.contains("open") !== true,
      "a Bash row keeps its detail closed until opened",
    );
    click(bash1Row()?.querySelector<HTMLElement>(".tool-row-header") ?? null);
    check(
      bash1Row()?.classList.contains("open") === true,
      "a Bash row opens its own detail on request",
    );

    // A turn of only Bash calls still has its single process disclosure: the run
    // rows are what it reveals.
    render([run("only1", "echo 1"), run("only2", "echo 2")], false, null, "only-bash");
    check(
      container.querySelectorAll(".turn-process").length === 1,
      "a Bash-only turn keeps its one process disclosure",
    );
    check(
      processHeaders()[0]?.getAttribute("aria-expanded") === "false",
      "a completed Bash-only process starts collapsed",
    );
    check(
      processHeaders()[0]?.querySelector(".tool-activity-count")?.textContent ===
        i18n.t("chat.processTools", { count: 2 }),
      "a Bash-only header counts its commands once",
    );
    click(processHeaders()[0] ?? null);
    check(
      visible(row("only1")) && visible(row("only2")),
      "opening it reveals both Bash rows",
    );

    // Progress text without a tool still owns the turn's one process.
    const progressOnly = [
      message("progress-only", "assistant", "Inspecting the workspace", {
        status: "streaming",
      }),
      message("progress-final", "assistant", "Done", { status: "complete" }),
    ];
    render(progressOnly, false, null, "progress-only");
    check(
      container.querySelectorAll(".turn-process").length === 1,
      "a progress-only process keeps its one disclosure",
    );
    click(processHeaders()[0] ?? null);
    check(
      visible(row("progress-only")),
      "opening the progress-only disclosure reveals its text",
    );

    // Active process content opens while the turn runs and closes when it stops.
    const activeTurn = [intro, read, grep];
    render(activeTurn, true, null, "active");
    check(
      firstProcess() !== null &&
        processHeaders()[0]?.getAttribute("aria-expanded") === "true" &&
        visible(firstProcess()),
      "the active process chunk starts open",
    );
    render(activeTurn, false, null, "active");
    check(
      processHeaders()[0]?.getAttribute("aria-expanded") === "false" &&
        !visible(firstProcess()),
      "an untouched process chunk collapses on completion",
    );

    // A streaming thinking chunk superseded by a later Bash row must not keep a
    // false Thinking header: the real tail is the Bash row.
    const supersededThought = message("thought-before-bash", "assistant", "", {
      thinking: "Reasoning before a command",
      status: "streaming",
    });
    const bashLive = run("bash-live", "pnpm test");
    const thinkingLabel = i18n.t("chat.thinking");
    render([supersededThought, bashLive], true, null, "thinking-to-bash");
    check(
      row("bash-live")?.closest(".turn-run-row") !== null &&
        row("bash-live")?.closest(".process-activity-group") === null,
      "a Bash row that supersedes thinking renders as a standalone run row",
    );
    check(
      !processHeaders().some((header) =>
        header
          .querySelector(".tool-activity-label")
          ?.textContent?.startsWith(thinkingLabel),
      ),
      "a superseded thinking chunk does not keep a Thinking header",
    );
    setSettings({ showThinking: false });
    render([supersededThought, bashLive], true, null, "thinking-to-bash-hidden");
    check(
      container.querySelectorAll(".turn-process").length === 1 &&
        visible(row("bash-live")),
      "hidden superseded thinking leaves the run row in the live process",
    );
    setSettings();

    // A separate streamed answer supersedes the thinking chunk the same way.
    const supersededThought2 = message("thought-before-answer", "assistant", "", {
      thinking: "Reasoning before an answer",
      status: "streaming",
    });
    const separateAnswer = message("stream-answer", "assistant", "Answer text", {
      status: "streaming",
    });
    render([supersededThought2, separateAnswer], true, null, "thinking-to-answer");
    check(
      Boolean(row("stream-answer")) &&
        row("stream-answer")?.closest(".turn-process") === null,
      "a separate streamed answer stays outside the process",
    );
    check(
      !processHeaders().some((header) =>
        header
          .querySelector(".tool-activity-label")
          ?.textContent?.startsWith(thinkingLabel),
      ),
      "a separate streamed answer clears the Thinking header",
    );
    setSettings({ showThinking: false });
    render([supersededThought2, separateAnswer], true, null, "thinking-to-answer-hidden");
    // The answer owns the live tail, so the superseded reasoning is hidden.
    check(
      !visible(container.querySelector(".turn-process")) &&
        container.querySelector(".thinking") === null &&
        Boolean(row("stream-answer")),
      "hidden thinking superseded by a separate answer stays out of the answer row",
    );
    setSettings();

    // Drive the excerpt merge clock explicitly while the real transcript receives deltas.
    const browserSetTimeout = window.setTimeout;
    const browserClearTimeout = window.clearTimeout;
    const browserMatchMedia = window.matchMedia;
    const originalTheme = document.documentElement.dataset.theme;
    const originalWidth = container.style.width;
    let reducedMotion = false;
    window.matchMedia = (query) => {
      const media = browserMatchMedia(query);
      if (query === "(prefers-reduced-motion: reduce)") {
        Object.defineProperty(media, "matches", { value: reducedMotion });
      }
      return media;
    };
    const excerptTimers = new Map<number, () => void>();
    let timerId = 0;
    window.setTimeout = (handler, delay, ...args) => {
      if (delay !== 100 || typeof handler !== "function") {
        return browserSetTimeout(handler, delay, ...args);
      }
      excerptTimers.set(--timerId, () => handler(...args));
      return timerId;
    };
    window.clearTimeout = (id) => {
      if (id !== undefined && id < 0) excerptTimers.delete(id);
      else browserClearTimeout(id);
    };
    try {
      const earlier = message("earlier-reasoning", "assistant", "", {
        thinking: "Earlier reasoning stays stored", status: "streaming",
      });
      const readTool = tool("excerpt-read", "Read");
      const thinking = (text: string, active = true) => render([
        earlier, readTool,
        message("excerpt-reasoning", "assistant", "", {
          thinking: text, status: active ? "streaming" : "complete",
        }),
      ], active, null, "excerpt-stream");
      const excerpts = () => [...container.querySelectorAll<HTMLElement>(".thinking-excerpt")];
      const excerpt = () => excerpts().filter(visible).at(-1);
      const flushExcerptTimers = () => {
        const callbacks = [...excerptTimers.values()];
        excerptTimers.clear();
        flushSync(() => callbacks.forEach((callback) => callback()));
      };
      setSettings();
      const painted = () => excerpt()?.textContent ?? "";
      const paintedChars = () => Array.from(painted()).length;
      const opening = "想".repeat(23) + "🙂";
      thinking(opening);
      const earlierRow = () => container.querySelectorAll<HTMLElement>(".tool-row.thinking")[0];
      const liveRow = () => container.querySelectorAll<HTMLElement>(".tool-row.thinking")[1];
      const shimmer = () => liveRow()?.querySelector<HTMLElement>(".tool-row-name .text-shimmer");
      // The excerpt contract below is the collapsed header's: the live
      // reasoning row starts expanded while it streams, so fold it first.
      const liveHeader = () => liveRow()?.querySelector<HTMLButtonElement>(".tool-row-header");
      check(liveHeader()?.getAttribute("aria-expanded") === "true",
        "the streaming reasoning row starts expanded");
      click(liveHeader());
      assert(liveRow() && earlierRow(), "both reasoning rows are mounted");
      check(excerpts().length === 1 && excerptTimers.size === 1 &&
        !liveRow()?.querySelector(".thinking-excerpt"),
        "a delta opens one merge window and paints nothing before it closes");
      const firstTimer = [...excerptTimers.keys()][0];
      let text = opening;
      for (const character of "一二三四五六七八九十") {
        text += character.repeat(24);
        thinking(text);
      }
      thinking(text + "尾部");
      check(excerptTimers.size === 1 && excerptTimers.has(firstTimer),
        "deltas inside one window replace its value instead of queueing");
      flushExcerptTimers();
      const committedExcerpt = excerpt();
      check(painted().startsWith("…") && painted().endsWith("尾部"),
        "closing the window paints the newest reasoning");
      const rise = committedExcerpt?.getAnimations()[0];
      check(rise?.effect?.getComputedTiming().activeDuration === 300,
        "the excerpt rises once when it appears");
      // The label carries the live cue too: the whole-word sweep runs while this
      // row is the reasoning the turn is producing.
      check(shimmer()?.getAttribute("data-active") === "true" &&
        getComputedStyle(shimmer()?.querySelector<HTMLElement>(".text-shimmer-peak") ?? liveRow()!).animationName ===
          "text-shimmer-sweep",
        "the live label sweeps while the reasoning streams");
      thinking(text + "尾部内容");
      check(excerptTimers.size === 1 && excerpt() === committedExcerpt,
        "the next delta waits for its own window instead of repainting");
      flushExcerptTimers();
      check(painted().endsWith("尾部内容") && excerpt()?.getAnimations()[0] === rise,
        "a later commit moves the newest text without restarting the rise");
      // The excerpt spends the row's free width: the same reasoning paints more
      // characters in a wide message column than in a narrow one.
      const headerRect = liveRow()?.querySelector(".tool-row-header")?.getBoundingClientRect();
      const excerptRect = excerpt()?.getBoundingClientRect();
      const wideChars = paintedChars();
      check(headerRect !== undefined && excerptRect !== undefined &&
        excerptRect.width > 400 &&
        headerRect.right - excerptRect.right > 0 && headerRect.right - excerptRect.right < 30,
        "the excerpt fills the row's free width and stops before the caret");
      rise?.finish();
      container.style.width = "420px";
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      check(paintedChars() < wideChars && painted().endsWith("尾部内容") &&
        (excerpt()?.scrollWidth ?? 1) <= (excerpt()?.clientWidth ?? 0) + 1,
        "a narrower column refits the excerpt to fewer characters");

      setSettings({ showThinking: false });
      const indicator = liveRow()?.querySelector<HTMLElement>("[role=status]") ?? null;
      click(indicator);
      check(earlierRow()?.hidden === true && visible(indicator) && visible(row("excerpt-read")) &&
        painted().endsWith("尾部内容") && excerpt()?.getAnimations().length === 0 &&
        !liveRow()?.querySelector(".tool-row-header, [aria-controls], .tool-row-caret") &&
        !visible(liveRow()?.querySelector(".tool-row-body") ?? null),
        "Show thinking off leaves tools and a non-interactive live excerpt without replaying the rise");
      click(processHeaders()[0] ?? null);
      click(processHeaders()[0] ?? null); // Keep the process manually open after the turn settles.
      reducedMotion = true;
      text += "收".repeat(24);
      thinking(text);
      check(excerptTimers.size === 1, "a later delta can start a new merge window");
      flushExcerptTimers();
      // How many characters fit is font dependent, so assert the painted tail
      // rather than a fixed width.
      check(painted().startsWith("…") && painted().endsWith("收".repeat(8)) &&
        excerpt()?.getAnimations().length === 0,
        "reduced motion keeps the newest commit static");
      text += "束".repeat(24);
      thinking(text);
      const replacedTimer = [...excerptTimers.keys()][0];
      const replacement = "新".repeat(24);
      thinking(replacement);
      check(replacedTimer !== undefined && excerptTimers.size === 1 && !excerptTimers.has(replacedTimer) && !excerpt(),
        "replacing a stream clears its pending and painted excerpts");
      thinking(replacement + "最终结果", false);
      check(excerptTimers.size === 0 && liveRow()?.hidden === true && earlierRow()?.hidden === true && visible(row("excerpt-read")),
        "settling cancels a pending commit and keeps the tool visible with thinking off");
      setSettings();
      const settledGroup = container.querySelector<HTMLElement>(
        ".process-activity-group.grouped > .tool-activity-header",
      );
      check(settledGroup?.getAttribute("aria-expanded") === "false",
        "the settled activity group folds by default");
      click(settledGroup);
      const settledHeader = liveRow()?.querySelector<HTMLButtonElement>(".tool-row-header") ?? null;
      check(visible(settledHeader) && painted().endsWith("最终结果") &&
        Array.from(painted()).length <= replacement.length + 5 &&
        excerpt()?.getAnimations().length === 0 &&
        shimmer()?.getAttribute("data-active") === "false",
        "the restored settled excerpt keeps the newest reasoning and the label stops sweeping");
      assert(settledHeader, "missing restored disclosure");
      container.style.width = "244px";
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        const snippet = excerpt();
        check(snippet && getComputedStyle(snippet).whiteSpace === "nowrap" &&
          settledHeader.scrollWidth === settledHeader.clientWidth &&
          (snippet.scrollWidth ?? 1) <= snippet.clientWidth + 1 &&
          (settledHeader.querySelector(".tool-row-caret")?.getBoundingClientRect().right ?? Infinity) <=
            settledHeader.getBoundingClientRect().right,
          `${theme}: the narrow excerpt stays on one line and leaves room for the caret`);
      }
      click(settledHeader);
      // The open body owns the text: the header keeps the slot but stops painting
      // the excerpt, so nothing repeats and the caret does not move.
      const openedExcerpt = excerpt();
      check(liveRow()?.querySelector(".thinking-prose")?.textContent?.includes(replacement + "最终结果") &&
        openedExcerpt !== undefined && getComputedStyle(openedExcerpt).visibility === "hidden" &&
        settledHeader.getAttribute("aria-describedby") === null,
        "the disclosure restores full reasoning and unpaints the header excerpt");
      click(settledHeader);
    } finally {
      window.setTimeout = browserSetTimeout;
      window.clearTimeout = browserClearTimeout;
      window.matchMedia = browserMatchMedia;
      if (originalTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = originalTheme;
      container.style.width = originalWidth;
    }
    setSettings();

    // Show thinking off: the live indicator stays, completed reasoning leaves
    // nothing behind, and stored reasoning is never deleted.
    const liveThought = message("live-thought", "assistant", "", {
      thinking: "Reasoning before the answer",
      status: "streaming",
    });
    setSettings({ showThinking: false });
    render([liveThought], true, null, "thought-off-live");
    const liveHeader = processHeaders()[0];
    // A live turn whose only row is reasoning still says so, even with completed
    // reasoning hidden: the header answers "what is happening", and hiding the
    // finished rows must not hide that the model is thinking right now.
    const liveLabel = () =>
      liveHeader?.querySelector(".tool-activity-label")?.textContent ?? "";
    check(
      liveLabel() === i18n.t("chat.thinking"),
      "show thinking off keeps the live thinking indicator in the header",
    );
    check(
      Boolean(container.querySelector(".thinking-compact")),
      "show thinking off shows the live thinking row",
    );
    click(liveHeader);
    check(
      allCollapsed() && liveLabel() === i18n.t("chat.thinking"),
      "the live thinking indicator stays visible with the process closed",
    );
    render([{ ...liveThought, status: "complete" }], false, null, "thought-off-live");
    check(
      container.querySelector(".thinking") === null &&
        !visible(container.querySelector(".turn-process")),
      "completed hidden thinking mounts no row and the empty process leaves no gap",
    );
    check(
      liveThought.thinking === "Reasoning before the answer",
      "hiding thinking never deletes stored reasoning",
    );
    // A streaming reasoning row that already has assistant content is hidden
    // like any completed reasoning row. It must not leave an empty disclosure
    // behind, and the answer must stay visible.
    const hiddenStreamingContent = message(
      "hidden-streaming-content",
      "assistant",
      "Visible answer",
      { thinking: "Reasoning with content", status: "streaming" },
    );
    render([hiddenStreamingContent], true, null, "hidden-streaming-content");
    check(
      !visible(container.querySelector(".turn-process")) &&
        container.querySelector(".thinking") === null &&
        visible(row("hidden-streaming-content")),
      "hidden streaming reasoning with content leaves no empty process shell",
    );
    setSettings({ showThinking: true });
    render([{ ...liveThought, status: "complete" }], false, null, "thought-on-done");
    click(processHeaders()[0] ?? null);
    check(
      Boolean(container.querySelector(".tool-row.thinking")),
      "turning show thinking back on restores the completed reasoning row",
    );
    const restoredThinking = container.querySelector<HTMLElement>(
      ".tool-row.thinking .tool-row-header",
    );
    check(restoredThinking?.getAttribute("aria-expanded") === "false",
      "a restored settled reasoning row starts closed");
    click(restoredThinking);
    check(
      container.textContent?.includes("Reasoning before the answer"),
      "the restored row shows the retained reasoning text when opened",
    );

    // Search reveal opens the process chunk that owns the named message.
    setSettings();
    render(
      mixed,
      false,
      { sessionId: "s", messageId: "read", query: "read", requestId: 1 },
      "search",
    );
    check(
      processHeaders()[0]?.getAttribute("aria-expanded") === "true" &&
        visible(firstProcess()),
      "search reveals the process chunk that owns the target",
    );

    // Command folding is read at render time: toggling it on the mounted turn
    // must regroup the rows without remounting the transcript.
    setSettings();
    render(contiguous, false, null, "command-folding-toggle");
    click(processHeaders()[0] ?? null);
    check(
      visible(row("bash1")) &&
        container.querySelectorAll(".turn-run-row").length === 2,
      "the mounted turn starts with standalone command rows",
    );
    setSettings({ transcriptDisplayMode: "fully-folded" });
    check(
      container.querySelectorAll(".turn-process").length === 1 &&
        container.querySelectorAll(".turn-run-row").length === 0,
      "toggling command folding keeps one process and removes standalone rows",
    );
    const foldedGroup = container.querySelector<HTMLElement>(".process-activity-group.grouped");
    const foldedGroupHeader = foldedGroup?.querySelector<HTMLElement>(":scope > .tool-activity-header") ?? null;
    check(
      foldedGroup !== null && foldedGroupHeader !== null && row("bash1") === null,
      "folded commands share one folded group and mount no rows",
    );
    click(foldedGroupHeader);
    check(
      row("bash1")?.closest(".process-activity-group.grouped") === foldedGroup &&
        row("bash2")?.closest(".process-activity-group.grouped") === foldedGroup,
      "opening the shared group mounts both folded commands inside it",
    );
    check(
      foldedGroup?.contains(row("read") ?? null) === true &&
        foldedGroup?.contains(row("edit") ?? null) === true,
      "the shared group contains the surrounding tools",
    );
    check(
      foldedGroup?.querySelector(":scope > .tool-activity-header") === foldedGroupHeader,
      "the shared group keeps its group header",
    );
    check(
      processHeaders()[0]?.querySelector(".tool-activity-count")?.textContent ===
        i18n.t("chat.processTools", { count: 5 }),
      "folding commands does not change the header tool count",
    );
    setSettings();
    check(
      container.querySelectorAll(".turn-run-row").length === 2 &&
        row("bash1")?.closest(".process-activity-group") === null,
      "toggling command folding back restores standalone rows without a remount",
    );

    setSettings();

    // The active tail may be wrapped in a merged off-mode part; the merged group
    // must still receive the live disclosure defaults.
    setSettings({ transcriptDisplayMode: "fully-folded" });
    render(
      [read, grep, run("live-folded-bash", "pnpm test")],
      true,
      null,
      "live-folded",
    );
    check(
      visible(row("live-folded-bash")) &&
        container.querySelector(".process-activity-group.grouped.open") !== null,
      "the merged group keeps its live disclosure default",
    );

    const earlierThinking = message("earlier-thinking", "assistant", "", {
      thinking: "Earlier reasoning remains available.",
      status: "complete",
    });
    const liveThinking = message("live-thinking", "assistant", "", {
      thinking: "Latest reasoning remains available.",
      status: "streaming",
    });
    const completedThinking = { ...liveThinking, status: "complete" as const };
    const thinkingAnswer = message("thinking-answer", "assistant", "Done.", {
      status: "complete",
    });
    render(
      [earlierThinking, read, liveThinking, thinkingAnswer],
      true,
      null,
      "fully-folded-thinking-settlement",
    );
    // The answer part owns the live tail, so the group holding the earlier
    // reasoning starts folded and mounts no rows. Opening it restores each
    // row's own default.
    const earlierGroupHeaders = [...container.querySelectorAll<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    )];
    check(
      earlierGroupHeaders.length === 1 &&
        earlierGroupHeaders[0]?.getAttribute("aria-expanded") === "false" &&
        container.querySelector(".tool-row.thinking") === null &&
        row("read") === null,
      "the settled group holding earlier reasoning folds and mounts no rows",
    );
    click(earlierGroupHeaders[0] ?? null);
    const liveThinkingHeaders = [
      ...container.querySelectorAll<HTMLElement>(".tool-row.thinking .tool-row-header"),
    ];
    check(
      liveThinkingHeaders.length === 2 &&
        liveThinkingHeaders.every((header) => header.getAttribute("aria-expanded") === "false"),
      "reasoning that is no longer the live tail stays folded",
    );
    // The row the turn is still producing is the only one that starts expanded.
    render(
      [earlierThinking, read, liveThinking],
      true,
      null,
      "fully-folded-thinking-live-tail",
    );
    const tailGroupHeaders = [...container.querySelectorAll<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    )];
    check(
      tailGroupHeaders.length > 0 &&
        tailGroupHeaders.every((header) => header.getAttribute("aria-expanded") === "true"),
      "the live tail group stays expanded and mounts its rows",
    );
    const tailThinkingHeaders = [
      ...container.querySelectorAll<HTMLElement>(".tool-row.thinking .tool-row-header"),
    ];
    check(
      tailThinkingHeaders.length === 2 &&
        tailThinkingHeaders[0]?.getAttribute("aria-expanded") === "false" &&
        tailThinkingHeaders[1]?.getAttribute("aria-expanded") === "true",
      "the reasoning row the live turn is still streaming starts expanded",
    );
    render(
      [earlierThinking, read, completedThinking, thinkingAnswer],
      false,
      null,
      "fully-folded-thinking-settlement",
    );
    check(
      processHeaders()[0]?.getAttribute("aria-expanded") === "false",
      "the completed process still starts closed",
    );
    click(processHeaders()[0] ?? null);
    const settledThinkingHeaders = () => [
      ...container.querySelectorAll<HTMLElement>(".tool-row.thinking .tool-row-header"),
    ];
    const settledThinkingGroupHeader = container.querySelector<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    );
    check(
      settledThinkingGroupHeader?.getAttribute("aria-expanded") === "false" &&
        container.querySelector(".thinking") === null &&
        row("read") === null,
      "a settled process folds its group and mounts neither reasoning nor tools",
    );
    // Opening the group restores each reasoning row's own answer: the rows stay
    // folded until the reader opens them, and tool payloads stay folded too.
    click(settledThinkingGroupHeader);
    check(
      settledThinkingGroupHeader?.getAttribute("aria-expanded") === "true" &&
        settledThinkingHeaders().length === 2 &&
        settledThinkingHeaders().every((header) => header.getAttribute("aria-expanded") === "false"),
      "opening the group does not expand the reasoning inside it",
    );
    click(settledThinkingHeaders()[0] ?? null);
    check(
      container.textContent?.includes("Earlier reasoning remains available.") === true,
      "a folded reasoning row opens on request",
    );
    check(
      row("read")?.querySelector<HTMLElement>(".tool-row-header")?.getAttribute("aria-expanded") === "false",
      "tool payloads stay collapsed inside an opened group",
    );

    const largeGroup = Array.from({ length: 5 }, (_, index) =>
      tool(`large-group-${index}`, "Read", { toolResult: `result ${index}` }),
    );
    render(
      [...largeGroup, thinkingAnswer],
      false,
      null,
      "large-completed-activity-group",
    );
    check(row("large-group-0") === null, "a settled large group mounts no rows");
    click(processHeaders()[0] ?? null);
    const largeGroupHeader = container.querySelector<HTMLElement>(
      ".process-activity-group.grouped > .tool-activity-header",
    );
    check(
      largeGroupHeader?.getAttribute("aria-expanded") === "false" &&
        largeGroupHeader.parentElement?.querySelector(".tool-row") === null,
      "a settled group folds whatever its size",
    );
    setSettings();

    // The header reports the turn's outcome, never the item it is working on.
    render(mixed, false, null, "completed-header");
    const completedLabel = i18n.t("chat.processCompleted");
    const completedText = processHeaders()[0]
      ?.querySelector(".tool-activity-label")
      ?.textContent ?? "";
    check(
      completedText.startsWith(completedLabel) &&
        !completedText.includes("pnpm test") &&
        !completedText.includes("pnpm build"),
      "a settled turn header reports completion without echoing a command",
    );
    render([intro, read, grep], true, null, "live-header");
    check(
      processHeaders()[0]
        ?.querySelector(".tool-activity-label")
        ?.textContent === i18n.t("chat.processRunning"),
      "a live turn header reports running",
    );

    // The store settles a Stop on the tool row itself: an aborted assistant row
    // is not written. The header must read the aborted activity row rather than
    // falling back to the tool's running/error state.
    const stoppedBash = [
      message("stopped-user", "user", "Run"),
      tool("stopped-bash", "Bash", {
        toolArgs: { command: "pnpm test" },
        status: "aborted",
        toolStatus: "error",
      }),
    ];
    render(stoppedBash, false, null, "stopped-bash");
    check(
      processHeaders()[0]
        ?.querySelector(".tool-activity-label")
        ?.textContent === i18n.t("chat.processStopped"),
      "an aborted running Bash row reports the turn stopped",
    );

    // The Settings row is a three-way transcript display mode control.
    let modeSaved: Partial<AppSettings> | undefined;
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <TranscriptDisplayModeRow
            settings={{ ...baseSettings }}
            saveSettings={async (patch) => {
              modeSaved = patch;
            }}
          />
        </I18nextProvider>,
      ),
    );
    const modeButtons = Array.from(
      container.querySelectorAll<HTMLElement>('[role="radiogroup"] button'),
    );
    check(
      modeButtons.length === 2 &&
        modeButtons[0]?.getAttribute("aria-checked") === "true",
      "the transcript-display row exposes command-first and fully-folded with command-first selected",
    );
    click(modeButtons[1] ?? null);
    check(
      modeSaved?.transcriptDisplayMode === "fully-folded",
      "the transcript-display row saves the selected mode",
    );


    // The Settings row is a boolean Show thinking toggle.
    let saved: Partial<AppSettings> | undefined;
    const settings: AppSettings = { ...baseSettings, showThinking: false };
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <ShowThinkingRow
            settings={settings}
            saveSettings={async (patch) => {
              saved = patch;
            }}
          />
        </I18nextProvider>,
      ),
    );
    const toggle = container.querySelector<HTMLElement>('[role="switch"]');
    check(
      toggle?.getAttribute("aria-checked") === "false",
      "the Show thinking row reflects the stored preference",
    );
    click(toggle);
    check(
      saved?.showThinking === true,
      "the Show thinking row saves the boolean preference",
    );

    return { ok: true, checks: notes, metrics };
  } finally {
    flushSync(() => root.unmount());
    useAppStore.setState({ settings: initialSettings });
    container.remove();
  }
}
