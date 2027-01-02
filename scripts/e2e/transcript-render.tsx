import { transcriptLongHistoryProbe as runLongHistoryProbe } from "./transcript-long-history";
import { transcriptClockProbe } from "./transcript-clock";
import { streamFocusProbe } from "./stream-focus";
import { transcriptEditProbe } from "./transcript-edit";
import { turnProcessProbe } from "./turn-process";
import { transcriptAutoCollapseProbe } from "./transcript-auto-collapse";
import { transcriptStatusProbe } from "./transcript-status";
import { requestSegmentsProbe } from "./request-segments";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useState } from "react";
import { bidiDirectionProbe } from "./bidi-direction";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type {
  AgentActivity,
  AgentEventEnvelope,
  UiMessage,
} from "@pi-desktop/shared";
import {
  ContextMenu,
  useContextMenu,
} from "../../apps/desktop/src/components/ContextMenu";
import { Markdown } from "../../apps/desktop/src/components/Markdown";
import { AssistantTurn, TranscriptHistory } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { collectLiveDelegationEntries } from "../../apps/desktop/src/lib/live-delegation-entries";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { assistantErrorMessage } from "../../apps/desktop/src/stores/helpers/store-helpers";
import type { AppState } from "../../apps/desktop/src/stores/app-state";
import { createSessionRuntime } from "../../apps/desktop/src/stores/runtime/session-runtime";
import { createEventsSlice } from "../../apps/desktop/src/stores/slices/events-slice";
import type { StoreSet } from "../../apps/desktop/src/stores/slices/types";
import { useSmoothText } from "../../apps/desktop/src/hooks/useSmoothText";
import { MAX_SMOOTH_TEXT_CODE_UNITS } from "../../apps/desktop/src/lib/render-content-limits";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

declare global {
  var __activityGroupRenders: string[];
  var transcriptRenderProbe: () => Promise<unknown>;
  var transcriptRuntimeSlotProbe: () => Promise<unknown>;
  var smoothTextThrottleProbe: () => Promise<unknown>;
  var transcriptLongHistoryProbe: typeof runLongHistoryProbe;
  var resetContextOverflowRecoveryProbe: () => Promise<void>;
  var contextOverflowRecoveryProbe: (events: AgentEventEnvelope[]) => Promise<unknown>;
}

globalThis.transcriptLongHistoryProbe = runLongHistoryProbe;

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function markdownLinkInteractionProbe(
  i18n: ReturnType<typeof createInstance>,
) {
  const destination = "https://github.com/vastsa/PI-Desktop/issues/1106";
  const path = "/project/scratch/4aaf0000-0000-4000-9000-000000000000/batches59.meta.before.json";
  const initialState = useAppStore.getState();
  const openedUrls: string[] = [];
  const host = document.createElement("div");
  host.className = "prose-chat";
  host.style.cssText = "position:fixed;top:24px;left:24px;width:320px";
  document.body.append(host);
  const renderErrors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => renderErrors.push(error),
  });

  try {
    useAppStore.setState({
      activeSessionId: "markdown-link-probe",
      page: "chat",
      settings: { ...initialState.settings, linkOpenTarget: "workpanel", transcriptDisplayMode: "command-first" },
      openUrlInWorkPanel: (url) => openedUrls.push(url),
    });
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <Markdown
            source={[
              `[#1106](([github.com](${destination})))`,
              "",
              `- Backup: \`${path}\` (restore if needed).`,
              `- Explicit: [\`https://example.test/label\`](${destination})`,
              "- Session: `pi-desktop://session/6f1d2c3b-4a59-4e7f-8a90-b1c2d3e4f506`",
            ].join("\n")}
          />
        </I18nextProvider>,
      ),
    );

    const anchor = host.querySelector<HTMLAnchorElement>("a");
    assert(anchor, "wrapped Markdown destination did not render an anchor");
    assert(
      anchor.getAttribute("href") === destination,
      `wrapped Markdown destination rendered the wrong href: ${anchor.getAttribute("href")}`,
    );

    const linkedCode = host.querySelector("li a code");
    const prefix = host.querySelector("li")?.firstChild;
    assert(linkedCode && prefix, "file link lost its inline-code label or prefix");
    const lines = linkedCode.getClientRects();
    const prefixRange = document.createRange();
    prefixRange.selectNodeContents(prefix);
    assert(lines.length > 1, "long file label did not wrap");
    assert(
      lines[0].top < prefixRange.getBoundingClientRect().bottom,
      "long file label left a blank gap after the list prefix",
    );
    assert(!linkedCode.closest("button"), "file link contains a second preview action");
    assert(linkedCode.closest("a")?.getAttribute("href") === path, "file preview target changed");
    assert(host.querySelector("li:last-child .chat-code-link"), "session preview action is missing");

    let clickWasPrevented = false;
    flushSync(() => {
      clickWasPrevented = !anchor.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    assert(clickWasPrevented, "plain link click was not handled by Markdown");
    assert(
      openedUrls[0] === destination,
      `plain link click opened ${openedUrls[0] ?? "nothing"}`,
    );

    const explicitLabel = host.querySelector<HTMLElement>(`li a[href="${destination}"] code`);
    assert(explicitLabel, "explicit link lost its code label");
    explicitLabel.click();
    assert(openedUrls.length === 2 && openedUrls[1] === destination, "code label opened a second target");

    let contextMenuWasPrevented = false;
    flushSync(() => {
      contextMenuWasPrevented = !anchor.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 80,
          clientY: 80,
        }),
      );
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    assert(contextMenuWasPrevented, "link context menu did not suppress the native menu");

    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    assert(menu, "link context menu was not rendered");
    for (const [id, label] of [
      ["open-external", "Open in default browser"],
      ["open-workpanel", "Open in work panel"],
    ]) {
      const item = menu.querySelector<HTMLElement>(`[data-context-menu-item="${id}"]`);
      assert(item?.textContent?.includes(label), `link menu is missing ${label}`);
    }
    assert(renderErrors.length === 0, `Markdown render failed: ${renderErrors.map(String).join("; ")}`);
    return { ok: true, href: anchor.href, clickedUrl: openedUrls[0], menuItems: 3 };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    useAppStore.setState({
      activeSessionId: initialState.activeSessionId,
      page: initialState.page,
      settings: initialState.settings,
      openUrlInWorkPanel: initialState.openUrlInWorkPanel,
    });
  }
}

async function contextMenuSubmenuInteractionProbe() {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;top:24px;left:24px";
  document.body.append(host);
  const root = createRoot(host);
  const selections: string[] = [];
  const items = [
    {
      id: "open-with",
      label: "Open with",
      submenu: [
        {
          id: "file-manager",
          label: "File Manager",
          onSelect: () => selections.push("file-manager"),
        },
        {
          id: "built-in-browser",
          label: "Built-in browser",
          onSelect: () => selections.push("built-in-browser"),
        },
        {
          id: "default-browser",
          label: "Default browser",
          onSelect: () => selections.push("default-browser"),
        },
      ],
    },
  ];

  function Fixture() {
    const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
    return (
      <>
        <button
          type="button"
          data-testid="html-file-reference"
          onContextMenu={(event) => openContextMenu(event, { items })}
        >
          page.html
        </button>
        <ContextMenu state={contextMenu} onClose={closeContextMenu} />
      </>
    );
  }

  const nextFrame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const openMenu = async () => {
    const target = host.querySelector<HTMLButtonElement>(
      "[data-testid=html-file-reference]",
    );
    assert(target, "HTML reference fixture did not render");
    flushSync(() =>
      target.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 80,
          clientY: 80,
        }),
      ),
    );
    await nextFrame();
    const menuTrigger = document.body.querySelector<HTMLButtonElement>(
      '[data-context-menu-item="open-with"]',
    );
    assert(menuTrigger, "HTML reference menu did not render Open with");
    return menuTrigger;
  };

  try {
    flushSync(() => root.render(<Fixture />));
    const trigger = await openMenu();
    assert(
      document.body.querySelector('[data-context-menu-item="open-with"]'),
      "HTML reference menu did not render Open with",
    );
    flushSync(() => trigger.click());
    assert(
      document.body.querySelector('[data-context-menu-item="file-manager"]'),
      "clicking Open with did not reveal its second-level actions",
    );
    flushSync(() => trigger.click());
    assert(
      document.body.querySelector('[data-context-menu-item="file-manager"]'),
      "clicking an already-open Open with row closed its submenu",
    );
    flushSync(() =>
      document.body
        .querySelector<HTMLButtonElement>('[data-context-menu-item="built-in-browser"]')
        ?.click(),
    );
    assert(
      selections.length === 1 && selections[0] === "built-in-browser",
      `selecting a submenu destination returned ${selections.join(", ") || "nothing"}`,
    );
    assert(
      !document.body.querySelector('[data-context-menu-item="open-with"]'),
      "choosing a destination did not close the context menu",
    );

    const keyboardTrigger = await openMenu();
    keyboardTrigger.focus();
    flushSync(() =>
      keyboardTrigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      ),
    );
    await nextFrame();
    const firstSubmenuItem = document.body.querySelector<HTMLButtonElement>(
      '[data-context-menu-item="file-manager"]',
    );
    assert(
      firstSubmenuItem && document.activeElement === firstSubmenuItem,
      "ArrowRight did not open and focus the submenu",
    );
    flushSync(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    assert(
      !document.body.querySelector('[data-context-menu-item="file-manager"]') &&
        document.body.querySelector('[data-context-menu-item="open-with"]') &&
        document.activeElement === keyboardTrigger,
      "Escape did not return focus to Open with while keeping the root menu open",
    );
    return { ok: true, selections, keyboardEscapeReturnedFocus: true };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
}

const createdAt = "2026-09-13T00:00:00.000Z";
const message = (
  id: string,
  role: UiMessage["role"],
  content: string,
  extra: Partial<UiMessage> = {},
): UiMessage => ({ id, role, content, createdAt, ...extra });

let recoveryState: AppState | undefined;
let recoveryRoot: ReturnType<typeof createRoot> | undefined;
let recoveryHost: HTMLDivElement | undefined;
let recoveryI18n: ReturnType<typeof createInstance> | undefined;
let recoveryInitialAssistantId: string | undefined;

globalThis.resetContextOverflowRecoveryProbe = async () => {
  const sessionId = "context-overflow-fixture";
  const initialStore = useAppStore.getState();
  const user = message("user-1", "user", "hello", {
    status: "complete",
  });
  recoveryState = {
    ...initialStore,
    activeSessionId: sessionId,
    messages: [user],
    retainedTranscripts: {
      ...initialStore.retainedTranscripts,
      [sessionId]: [user],
    },
    runningSessions: {},
    sessionOutcomes: {},
    latestTurnResults: {},
    pendingPermissions: [],
    pendingAsks: [],
    isRunning: false,
  };
  const get = () => {
    assert(recoveryState, "overflow fixture state was not initialized");
    return recoveryState;
  };
  const set: StoreSet = (update) => {
    const previous = get();
    const patch = typeof update === "function" ? update(previous) : update;
    recoveryState = { ...previous, ...patch };
    sessionRuntime.syncTranscriptProjection(recoveryState, previous);
  };
  const sessionRuntime = createSessionRuntime({ get, set });
  sessionRuntime.cacheSessionTranscript(sessionId, [user]);
  const withoutRecordKey = <T,>(record: Record<string, T>, key: string) => {
    const next = { ...record };
    delete next[key];
    return next;
  };
  Object.assign(
    recoveryState,
    createEventsSlice({
      get,
      set,
      runtime: sessionRuntime,
      withoutRecordKey,
      sessionModeForPlanningState: () => "agent",
      openPlanArtifact: () => undefined,
      notifyInteractivePrompt: () => undefined,
      flushPendingSessionConfiguration: async () => undefined,
      assistantErrorMessage: (error) =>
        assistantErrorMessage({
          code: error.code,
          message: error.message,
          retriable: error.retriable === true,
        }),
      withCompactionMark: (marks, mark) => [...(marks ?? []), mark],
    }),
  );
  recoveryInitialAssistantId = undefined;
  recoveryI18n = createInstance();
  await recoveryI18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  recoveryHost = document.createElement("div");
  document.body.append(recoveryHost);
  recoveryRoot = createRoot(recoveryHost);
  useAppStore.setState({
    activeSessionId: sessionId,
    dismissedAssistantErrorMessages: {},
    settings: {
      ...initialStore.settings,
      defaultMode: "agent",
      theme: "dark",
      enterToSend: true,
      onboardingDismissed: false,
      transcriptDisplayMode: "command-first",
    },
  });
};

globalThis.contextOverflowRecoveryProbe = async (events) => {
  assert(recoveryState, "overflow fixture state was not initialized");
  assert(recoveryRoot && recoveryHost && recoveryI18n, "overflow fixture DOM is missing");
  for (const event of events) recoveryState.handleAgentEvent(event);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const state = recoveryState;
  const assistantMessages = state.messages.filter((item) => item.role === "assistant");
  const assistant = assistantMessages.at(-1);
  const entry = buildTranscriptEntries(state.messages).entries.find(
    (item) => item.kind === "assistant-turn",
  );
  assert(entry?.kind === "assistant-turn", "recovered assistant turn is missing");
  flushSync(() =>
    recoveryRoot.render(
      <I18nextProvider i18n={recoveryI18n}>
        <AssistantTurn entry={entry} isActive={state.isRunning} />
      </I18nextProvider>,
    ),
  );
  const visibleErrorCards = recoveryHost.querySelectorAll(".message-error").length;
  const recovering =
    state.isRunning && assistant?.status === "streaming" && !assistant.error &&
    visibleErrorCards === 0 && recoveryHost.textContent?.includes("partial response");
  const complete =
    !state.isRunning && assistant?.status === "complete" &&
    visibleErrorCards === 0 && recoveryHost.textContent?.includes("recovered response");
  if (!recoveryInitialAssistantId && recovering) recoveryInitialAssistantId = assistant?.id;
  const phase = recovering ? "recovering" : complete ? "complete" : "invalid";
  return {
    ok: phase !== "invalid",
    phase,
    assistantId: assistant?.id,
    initialAssistantId: recoveryInitialAssistantId,
    assistantStatus: assistant?.status,
    assistantCount: assistantMessages.length,
    visibleErrorCards,
    visibleText: recoveryHost.textContent,
  };
};

/** Real React DOM + production transcript components; no component/hook mocks. */
globalThis.transcriptRenderProbe = async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  useAppStore.setState({
    settings: {
      defaultMode: "agent",
      theme: "dark",
      enterToSend: true,
      onboardingDismissed: false,
      transcriptDisplayMode: "command-first",
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const renderErrors: unknown[] = [];
  const root = createRoot(container, {
    onUncaughtError: (error) => {
      renderErrors.push(error);
    },
  });
  const render = (messages: UiMessage[]) => {
    const entry = buildTranscriptEntries(messages).entries.find(
      (item) => item.kind === "assistant-turn",
    );
    assert(entry?.kind === "assistant-turn", "assistant turn missing");
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <AssistantTurn entry={entry} isActive />
        </I18nextProvider>,
      ),
    );
    assert(
      renderErrors.length === 0,
      `React render failed: ${renderErrors.map(String).join("; ")}`,
    );
  };
  try {
    const matchMedia = window.matchMedia;
    // This fixture deliberately uses an offscreen Electron window. The
    // foreground case and the real focus transitions are exercised separately.
    const focus = Object.getOwnPropertyDescriptor(document, "hasFocus");
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    let reducedMotion = false;
    window.matchMedia = (query) => {
      const media = matchMedia.call(window, query);
      if (query === "(prefers-reduced-motion: reduce)") {
        Object.defineProperty(media, "matches", { value: reducedMotion });
      }
      return media;
    };
    try {
      const stream = (content: string) => render([
        message("smooth-user", "user", "Reply"),
        message("smooth-reply", "assistant", content, { status: "streaming" }),
      ]);
      stream("Start");
      stream("Start and continue");
      assert(container.querySelector(".smooth-cursor") && !container.textContent?.includes("continue"),
        "ordinary streaming must release new text over successive frames");
      reducedMotion = true;
      stream("Start and continue immediately");
      assert(!container.querySelector(".smooth-cursor") && container.textContent?.includes("immediately"),
        "reduced motion must reveal streaming updates immediately");
    } finally {
      window.matchMedia = matchMedia;
      if (focus) Object.defineProperty(document, "hasFocus", focus);
      else Reflect.deleteProperty(document, "hasFocus");
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Reflect.deleteProperty(document, "hidden");
    }
    const groups = 100;
    // The render-count regression needs ordinary activity groups. A Bash row is
    // standalone and bypasses ActivityGroup, so this fixture uses Read rows; the
    // standalone Bash row is exercised separately below.
    let messages = [message("user", "user", "Inspect the workspace")];
    for (let index = 0; index < groups; index++) {
      messages.push(
        message(`tool-${index}`, "tool", "done", {
          toolName: "Read",
          toolCallId: `call-${index}`,
          toolStatus: "success",
          toolArgs: { path: `file-${index}.ts` },
          toolResult: `contents of file-${index}.ts`,
        }),
      );
      messages.push(
        message(`answer-${index}`, "assistant", `Finished step ${index}.`),
      );
    }
    render(messages);
    globalThis.__activityGroupRenders = [];
    const startedAt = performance.now();
    for (let update = 0; update < 20; update++) {
      messages = [...messages];
      messages[messages.length - 1] = {
        ...messages.at(-1)!,
        content: `Streaming fragment ${update}`,
        status: "streaming",
      };
      render(messages);
    }
    const textUpdateRenders = globalThis.__activityGroupRenders.length;
    const textUpdateDurationMs = performance.now() - startedAt;
    // Text is released per frame. A cold runner can take seconds to deliver the
    // first one, so count frames; the phase timeout bounds a renderer without any.
    let frames = 0;
    while (!container.textContent?.includes("Streaming fragment 19") && frames < 300) {
      await new Promise(requestAnimationFrame);
      frames += 1;
    }
    assert(
      container.textContent?.includes("Streaming fragment 19"),
      `streaming tail did not update: ${container.textContent?.slice(-500)}, renders=${textUpdateRenders}, frames=${frames}`,
    );
    assert(
      textUpdateRenders === 0,
      `${groups} unchanged activity groups rendered ${textUpdateRenders} times across 20 text updates`,
    );

    globalThis.__activityGroupRenders = [];
    messages = [...messages];
    messages[1] = {
      ...messages[1],
      toolArgs: { path: "changed-file.ts" },
    };
    render(messages);
    assert(
      globalThis.__activityGroupRenders.join(",") === "tool-0",
      "changed tool group did not render exactly once",
    );
    assert(
      container.textContent?.includes("changed-file.ts"),
      "changed tool row not visible",
    );

    // A standalone Bash row is not an activity group: it updates through its own
    // rendered command, as a row of the turn's single process disclosure.
    const bashMessages = (command: string): UiMessage[] => [
      message("bash-user", "user", "Run"),
      message("bash-row", "tool", "", {
        toolName: "Bash",
        toolCallId: "bash-call",
        toolStatus: "success",
        toolArgs: { command },
        toolResult: { details: { stdout: "ok", exitCode: 0 } },
      }),
    ];
    render(bashMessages("printf before"));
    const bashRow = container.querySelector<HTMLElement>('[data-message-id="bash-row"]');
    assert(bashRow, "the standalone Bash row did not render");
    assert(
      bashRow.closest(".turn-process") !== null &&
        bashRow.closest(".turn-process") ===
          container.querySelector(".turn-process") &&
        bashRow.closest(".process-activity-group") === null,
      "the Bash row must render inside the turn's one process, outside every group",
    );
    assert(container.textContent?.includes("printf before"), "the Bash command did not render");
    globalThis.__activityGroupRenders = [];
    render(bashMessages("printf after"));
    assert(
      container.textContent?.includes("printf after") &&
        !container.textContent?.includes("printf before"),
      "the Bash row did not update its rendered command",
    );
    assert(
      globalThis.__activityGroupRenders.length === 0,
      "a standalone Bash row must not render an activity group",
    );

    // A stop acknowledgement can arrive while the command is still running.
    // Verify the transcript head, where a completed tool call used to say
    // "Stopped subagents" even when there were no delegates.
    const job = { kind: "bash", id: "background-command" };
    render([
      message("jobs-user", "user", "Check the background test"),
      message("jobs-stop", "tool", "", {
        toolName: "TaskStop", toolCallId: "jobs-stop", toolStatus: "success",
        toolArgs: { job },
        toolResult: { details: { status: "stopPending", job: {
          job, command: "npm test", state: "running", stopRequested: true,
        } } },
      }),
      message("jobs-list", "tool", "", {
        toolName: "TaskList", toolCallId: "jobs-list", toolStatus: "success",
        toolResult: { details: {
          delegations: [{ agent: "reviewer", delegationId: "review", status: "running" }],
          backgroundJobs: { supported: true, tasks: [{ job }] },
        } },
      }),
    ]);
    const jobHead = (id: string, selector = ".tool-row-header") => container.querySelector(
      `[data-message-id="${id}"] ${selector}`,
    )?.textContent;
    assert(jobHead("jobs-stop", ".tool-row-name") === "Task Stop",
      "the Bash stop title must not report a completed subagent stop");
    assert(jobHead("jobs-stop")?.includes("npm test") && jobHead("jobs-stop")?.includes("Stopping"),
      "the acknowledged Bash stop must identify a command that is still stopping");
    assert(jobHead("jobs-list")?.includes("reviewer") && jobHead("jobs-list")?.includes("1 background"),
      "the mixed job list must identify both its delegate and its background command count");

    // Keep Task's own message stable: a later lifecycle result must still
    // update its terminal status and timing (#238), unlike unrelated text.
    const start = Date.now() - 12_000;
    const task = message("task", "tool", "started", {
      toolName: "Task",
      toolCallId: "task-call",
      toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Inspect a module" },
      toolResult: {
        details: {
          delegationId: "delegate",
          status: "running",
          startedAt: start,
        },
      },
    });
    let lifecycle = message("wait", "tool", "running", {
      toolName: "TaskWait",
      toolCallId: "wait-call",
      toolStatus: "success",
      toolResult: {
        details: {
          delegations: [
            { delegationId: "delegate", status: "running", startedAt: start },
          ],
        },
      },
    });
    const taskMessages = () => [
      message("user", "user", "Delegate"),
      task,
      message("between", "assistant", "Waiting"),
      lifecycle,
      message("tail", "assistant", "Continuing"),
    ];
    render(taskMessages());
    assert(
      container.querySelector(".has-subagents")?.classList.contains("active"),
      "running Task group is not active",
    );
    globalThis.__activityGroupRenders = [];
    lifecycle = {
      ...lifecycle,
      content: "completed",
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: "delegate",
              status: "completed",
              startedAt: start,
              completedAt: start + 2_000,
            },
          ],
        },
      },
    };
    render(taskMessages());
    assert(
      globalThis.__activityGroupRenders.includes("task"),
      "Task group ignored a lifecycle status update",
    );
    const topology = container.querySelector(".has-subagents");
    const taskDuration = () => container
      .querySelector(".has-subagents .subagent-activity-metrics")
      ?.textContent?.split("·").at(-1)?.trim();
    assert(
      taskDuration() === "2s",
      "Task completion timing did not update to 2s",
    );
    assert(
      !topology?.classList.contains("active"),
      "completed Task group is still active",
    );

    globalThis.__activityGroupRenders = [];
    lifecycle = {
      ...lifecycle,
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: "delegate",
              status: "completed",
              startedAt: start,
              completedAt: start + 4_000,
            },
          ],
        },
      },
    };
    render(taskMessages());
    assert(
      globalThis.__activityGroupRenders.includes("task"),
      "Task group ignored a timing-only update",
    );
    assert(
      taskDuration() === "4s",
      "Task completion timing did not update to 4s",
    );

    // 系统通知后重建会话时，仍运行的 Task 不应变成已停止。
    for (const inlineVisualizations of [false, true]) {
      flushSync(() => useAppStore.setState({ settings: {
        ...useAppStore.getState().settings!, inlineVisualizations,
      } }));
      const entries = buildTranscriptEntries([
        message("native-user", "user", "Delegate"), task,
        message("system-notice", "system", "Runtime configuration updated"),
      ]).entries;
      const history = entries.slice(0, -1);
      const live = collectLiveDelegationEntries(history, entries.at(-1), true);
      flushSync(() => root.render(<I18nextProvider i18n={i18n}><span>Other session</span></I18nextProvider>));
      flushSync(() => root.render(<I18nextProvider i18n={i18n}>
        <TranscriptHistory entries={history} isRunning liveDelegations={live} />
      </I18nextProvider>));
      // A settled turn's process body mounts only while open; open it to inspect
      // whether the running Task group still reports its live state.
      const processButton = container.querySelector<HTMLButtonElement>(".turn-process > button");
      if (processButton?.getAttribute("aria-expanded") === "false") {
        flushSync(() => processButton.click());
      }
      assert(container.querySelector(".has-subagents")?.classList.contains("active"),
        "a system-tailed running Task was stopped after session reconstruction");
    }

    // The saved snapshot must show the same warning after session restoration.
    flushSync(() => useAppStore.setState({ settings: {
      ...useAppStore.getState().settings!, inlineVisualizations: false,
    } }));
    const truncatedAnswer = message("truncated-answer", "assistant", "An incomplete answer", {
      status: "complete", outputTruncated: true,
    });
    for (const snapshot of [truncatedAnswer, JSON.parse(JSON.stringify(truncatedAnswer))]) {
      render([message("truncated-user", "user", "Write a long answer"), snapshot]);
      assert(container.textContent?.includes("An incomplete answer"), "truncation hid the answer");
      assert(container.querySelector('[role="status"]')?.textContent === i18n.t("chat.outputTruncated"),
        "output-token warning missing from live or restored answer");
      assert(container.querySelector('.message-output-notice')?.getBoundingClientRect().height,
        "output-token warning is not visible");
    }
    render([message("normal-user", "user", "Reply"), message("normal-answer", "assistant", "Complete answer")]);
    assert(!container.querySelector('.message-output-notice'), "normal answer has a truncation warning");

    const bidi = await bidiDirectionProbe(i18n);
    const statusLifecycle = await transcriptStatusProbe();
    const clock = transcriptClockProbe(i18n);
    const streamFocus = streamFocusProbe(i18n);
    const markdownLinks = await markdownLinkInteractionProbe(i18n);
    const contextMenuSubmenu = await contextMenuSubmenuInteractionProbe();
    const turnProcess = await turnProcessProbe();
    const autoCollapse = await transcriptAutoCollapseProbe();
    const requestSegments = await requestSegmentsProbe(i18n);
    return {
      ok: bidi.ok && statusLifecycle.ok && markdownLinks.ok && contextMenuSubmenu.ok && turnProcess.ok,
      bidi,
      statusLifecycle,
      clock,
      streamFocus,
      markdownLinks,
      contextMenuSubmenu,
      groups,
      textUpdates: 20,
      textUpdateRenders,
      changedToolRenders: 1,
      taskLifecycleUpdated: true,
      taskTimingUpdated: true,
      outputTruncationVisible: true,
      turnProcess,
      autoCollapse,
      requestSegments,
      messageEditing: await transcriptEditProbe(),
      textUpdateDurationMs,
    };
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
};

/**
 * Real `ChatTranscript` in a real viewport: the tail runtime status (issue
 * #323) must come and go without changing the geometry of the transcript that
 * is already on screen. The width scale, the indicator box and the reserved
 * lane all come from the app's built stylesheet, which the runner links into
 * this page. `.thread-wrap` only bounds its scroller inside a flex parent with
 * a real height, and the regression needs a transcript taller than that
 * viewport: pinned follow is what turns a content-height change into rows
 * moving under the user.
 */
globalThis.transcriptRuntimeSlotProbe = async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  const host = document.createElement("div");
  host.setAttribute(
    "style",
    "position:absolute;inset:0;display:flex;flex-direction:column;min-height:0",
  );
  document.body.append(host);
  const renderErrors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => {
      renderErrors.push(error);
    },
  });
  const failures: string[] = [];
  const check = (passed: boolean, message: string) => {
    if (!passed) failures.push(message);
  };
  const sessionId = "runtime-slot";
  const messages: UiMessage[] = [];
  for (let index = 0; index < 8; index++) {
    messages.push(message(`user-${index}`, "user", `Inspect step ${index} in the workspace`));
    messages.push(
      message(`tool-${index}`, "tool", "done", {
        toolName: "Bash",
        toolCallId: `call-${index}`,
        toolStatus: "success",
        toolArgs: { command: `printf step-${index}` },
        toolResult: { details: { stdout: "done", exitCode: 0 } },
      }),
    );
    messages.push(
      message(`answer-${index}`, "assistant", `Finished step ${index}.`),
    );
  }
  messages.push(message("live-user", "user", "Inspect the next step"));
  // The live user turn exercises the runtime lane without an active process
  // disclosure changing geometry when that lane settles.

  const frame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const content = () => host.querySelector<HTMLElement>(".thread-content");
  const scroller = () => host.querySelector<HTMLElement>(".thread-scroll");
  const lane = () =>
    host.querySelector<HTMLElement>(".transcript-runtime-status");
  // Bounded first commits, late row heights and the follow scroll all settle
  // over frames, so every comparison is made against settled geometry only. The
  // key carries the measured rows and the scroll extent, not just the content
  // height: two frames can share the height while the rows or the offset are
  // still moving.
  const settle = async () => {
    let previous = "";
    for (let attempt = 0; attempt < 60; attempt++) {
      await frame();
      const rows = host.querySelectorAll<HTMLElement>(".message-row");
      const geometry = [
        content()?.offsetHeight,
        scroller()?.scrollTop,
        scroller()?.scrollHeight,
        rows[0]?.getBoundingClientRect().top,
        rows[rows.length - 1]?.getBoundingClientRect().bottom,
      ].join(":");
      if (geometry === previous) return;
      previous = geometry;
    }
  };
  const snapshots: string[] = [];
  const snapshot = () => {
    const rows = [...host.querySelectorAll<HTMLElement>(".message-row")];
    const element = lane();
    const measured = {
      contentHeight: content()?.getBoundingClientRect().height ?? null,
      scrollHeight: scroller()?.scrollHeight ?? null,
      scrollTop: scroller()?.scrollTop ?? null,
      firstRowTop: rows[0]?.getBoundingClientRect().top ?? null,
      lastRowBottom: rows.at(-1)?.getBoundingClientRect().bottom ?? null,
      lastTextBottom: [...host.querySelectorAll(".assistant-turn-fragment")]
        .at(-1)?.getBoundingClientRect().bottom ?? null,
      laneHeight: element?.getBoundingClientRect().height ?? null,
      laneChildren: element?.childElementCount ?? null,
      laneText: element?.textContent ?? null,
    };
    snapshots.push(JSON.stringify(measured));
    return measured;
  };
  type Snap = ReturnType<typeof snapshot>;
  const compare = (label: string, state: Snap, baseline: Snap) => {
    const fields = [
      "contentHeight",
      "scrollHeight",
      "scrollTop",
      "firstRowTop",
      "lastRowBottom",
    ] as const;
    for (const field of fields) {
      const before = baseline[field];
      const after = state[field];
      const moved =
        before === null || after === null ? Number.NaN : after - before;
      check(
        Math.abs(moved) <= 0.01,
        `${label}: ${field} moved by ${moved}px (${after} vs ${before})`,
      );
    }
  };
  let running = true;
  const paint = () =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <ChatTranscript
          sessionId={sessionId}
          messages={messages}
          isRunning={running}
        />
      </I18nextProvider>,
    );
  const update = (activity: AgentActivity | undefined) =>
    flushSync(() => {
      useAppStore.setState({
        agentStatuses: {
          [sessionId]: {
            sessionId,
            isRunning: true,
            pendingToolConfirmations: 0,
            activity,
          },
        },
      });
      paint();
    });

  try {
    update(undefined);
    await settle();
    // The webfonts are only requested once application text is rendered, so the
    // baseline is taken after the swap: font metrics decide the row heights.
    await document.fonts.ready;
    await settle();
    const atRest = snapshot();
    check(
      atRest.laneChildren === 1,
      `the fallback status was missing: ${JSON.stringify(atRest)}`,
    );
    check(
      Boolean(host.querySelector('[data-testid="working-indicator"]')),
      "the running turn did not show the fallback status",
    );
    check(
      (atRest.laneHeight ?? 0) > 0,
      "the status lane did not reserve a slot at rest",
    );
    // A transcript that never scrolled would hide the shift this scenario is
    // about, because pinned follow moves the rows only through `scrollTop`.
    check(
      atRest.firstRowTop !== null && atRest.lastRowBottom !== null,
      "the fixture rendered no message row to measure",
    );
    check(
      (atRest.scrollTop ?? 0) > 0,
      `the fixture transcript is not scrolled to its own bottom: ${JSON.stringify(atRest)}`,
    );

    // The lane itself stays transparent in either theme; only its status
    // content is painted.
    for (const theme of ["dark", "light"]) {
      document.documentElement.dataset.theme = theme;
      await frame();
      const element = lane();
      if (!element) {
        check(false, `${theme}: the status lane is missing`);
        continue;
      }
      const style = getComputedStyle(element);
      check(
        style.backgroundColor === "rgba(0, 0, 0, 0)",
        `${theme}: the empty status lane painted a background (${style.backgroundColor})`,
      );
      check(
        style.borderTopWidth === "0px" && style.borderBottomWidth === "0px",
        `${theme}: the empty status lane drew a border`,
      );
      check(
        style.boxShadow === "none",
        `${theme}: the empty status lane drew a shadow`,
      );
      check(
        element.getBoundingClientRect().height > 0,
        `${theme}: the empty status lane lost its reserve`,
      );
    }
    document.documentElement.dataset.theme = "dark";

    update({ phase: "waiting-model", since: Date.now() });
    await settle();
    const waiting = snapshot();
    const activityIndicator = host.querySelector(
      '[data-testid="run-activity-indicator"]',
    );
    check(
      waiting.laneChildren === 1,
      `the waiting status did not take the reserved slot: ${JSON.stringify(waiting)}`,
    );
    check(Boolean(activityIndicator), "the waiting status row is missing");
    check(
      activityIndicator?.getAttribute("role") === "status" &&
        activityIndicator?.getAttribute("aria-live") === "polite",
      "the waiting status row lost its live-region semantics",
    );
    check(
      (waiting.laneText ?? "").trim().length > 0,
      "the waiting status row rendered no label",
    );
    compare("waiting for the model", waiting, atRest);

    update(undefined);
    await settle();
    const cleared = snapshot();
    check(
      cleared.laneChildren === 1,
      "clearing the phase removed the running indicator",
    );
    check(
      Boolean(host.querySelector('[data-testid="working-indicator"]')),
      "clearing the phase did not restore the fallback",
    );
    compare("status cleared", cleared, atRest);

    running = false;
    flushSync(paint);
    await settle();
    check(
      lane() === null,
      "an idle transcript still reserved the runtime status lane",
    );
    const compareEnd = (label: string, ended: Snap, active: Snap, pinned: boolean) => {
      // Ending restores the real toolbar; its height need not match the lane.
      // Unpinned readers must keep their text position despite that change.
      if (!pinned) {
        for (const field of ["scrollTop", "firstRowTop", "lastTextBottom"] as const) {
          const before = active[field];
          const after = ended[field];
          check(before !== null && after !== null && Math.abs(after - before) <= 0.01,
            `${label}: ${field} changed (${after} vs ${before})`);
        }
      }
      const element = scroller();
      if (pinned && element) {
        check(Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1,
          `${label}: lost pinned follow`);
      }
    };
    compareEnd("pinned turn ends", snapshot(), cleared, true);

    running = true;
    flushSync(paint);
    await settle();
    const scrollElement = scroller();
    if (scrollElement) {
      scrollElement.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      scrollElement.scrollTop = Math.max(0, scrollElement.scrollTop - 120);
      scrollElement.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
    await settle();
    const reading = snapshot();
    check((reading.scrollTop ?? 0) < (cleared.scrollTop ?? 0), "fixture did not scroll up before stopping");
    running = false;
    flushSync(paint);
    await settle();
    compareEnd("scrolled-up turn ends", snapshot(), reading, false);
    check(
      renderErrors.length === 0,
      `React render failed: ${renderErrors.map(String).join("; ")}`,
    );

    return {
      ok: failures.length === 0,
      snapshots,
      idleLaneMounted: lane() !== null,
      failures,
    };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    useAppStore.setState({ agentStatuses: {} });
  }
};

/** The real streaming hook must not commit above 60 Hz on a 120 Hz display. */
globalThis.smoothTextThrottleProbe = async () => {
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;
  const callbacks = new Map<number, FrameRequestCallback>();
  const commits: number[] = [];
  const sourceText = "streaming-fragment-".repeat(16);
  let nextFrameId = 0;
  let frameTime = performance.now();
  let updateSource: (value: string) => void = () => undefined;
  let lastText: string | null = null;

  window.requestAnimationFrame = (callback) => {
    const id = ++nextFrameId;
    callbacks.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    callbacks.delete(id);
  };

  function SmoothTextFixture() {
    const [source, setSource] = useState("");
    updateSource = setSource;
    const visible = useSmoothText(source, source.length > 0, true);
    if (visible !== lastText) {
      lastText = visible;
      commits.push(frameTime);
    }
    return <div id="smooth-text-probe">{visible}</div>;
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const yieldToEffects = () =>
    new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  const flushFrame = (now: number) => {
    frameTime = now;
    const scheduled = [...callbacks.values()];
    callbacks.clear();
    flushSync(() => {
      for (const callback of scheduled) callback(now);
    });
  };

  try {
    flushSync(() => root.render(<SmoothTextFixture />));
    await yieldToEffects();
    commits.length = 0;
    flushSync(() => updateSource(sourceText));
    await yieldToEffects();
    assert(callbacks.size > 0, "smooth text did not schedule its first frame");

    const start = performance.now();
    const frameInterval = 1000 / 120;
    for (let frame = 1; frame <= 360; frame += 1) {
      flushFrame(start + frame * frameInterval);
    }
    assert(
      host.textContent === sourceText,
      "smooth text did not reveal the complete streamed source",
    );
    assert(commits.length > 1, "smooth text did not reveal progressively");
    const gaps = commits.slice(1).map((time, index) => time - commits[index]);
    const minimumGapMs = Math.min(...gaps);
    assert(
      minimumGapMs >= 16.5,
      `smooth text committed faster than 60 Hz (${minimumGapMs.toFixed(2)}ms)`,
    );
    flushFrame(start + 361 * frameInterval);
    assert(callbacks.size === 0, "smooth text kept scheduling frames after catching up");

    const largeSource = "large-stream-".repeat(Math.ceil((MAX_SMOOTH_TEXT_CODE_UNITS + 1) / 13));
    flushSync(() => updateSource(largeSource));
    await yieldToEffects();
    assert(host.textContent === largeSource, "large streaming text was not shown in full immediately");
    assert(callbacks.size === 0, "large streaming text still scheduled per-frame reveal work");
    return {
      ok: true,
      commits: commits.length,
      minimumGapMs,
      largeSourceLength: largeSource.length,
      largeSourceShownImmediately: host.textContent === largeSource,
      idleFramesAfterCatchUp: callbacks.size,
    };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
  }
};
