/*
  The composer stage — one shell, two demos.

  `mode: "story"` is the six-stage interaction demo: establish, type into the
  real input, focus the send control and press it, show the answer at stage
  width, read the first-token metric, settle wide again.

  `mode: "metric"` is the data-state demo: the same shell with the metric line
  and the stop control in focus while its numbers step.

  What is real here:
    * `ComposerInput` is the shipped component, and the draft is painted with
      the product's own `paintEditorValue`, so the caret-bearing editable, the
      placeholder layer and the accessibility wiring are the app's;
    * the metric line is composed from the real `composerRuntimeMetrics` and the
      real catalog keys, in the same order `Composer.tsx` composes them;
    * the send / stop slot is one control that swaps mode in place, which is what
      the shipped composer does.

  What is fixture:
    * the draft, the answer and the turn's timings. The message handed to
      `composerRuntimeMetrics` is a local object, so no provider, host RPC or
      real session is touched — a review page has none of them.

  What is NOT here (documented in README.md): the dock, the model and permission
  pickers, attachments and the plugin transforms. Those read the session, the
  provider catalog and plugin settings; mounting them in a 300 px card slice
  would replace a crop with a second app.
*/
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { IconArrowUp, IconPlus, IconStop } from "@renderer/components/icons";
import { Markdown } from "@renderer/components/Markdown";
import { ComposerInput } from "@renderer/features/chat/composer/ComposerInput";
import { paintEditorValue } from "@renderer/features/chat/composer/editor";
import type { CompletionController } from "@renderer/features/chat/composer/hooks/useComposerCompletions";
import type { ComposerFileReference } from "@renderer/features/chat/composer/model";
import { composerRuntimeMetrics } from "@renderer/lib/composer-placeholder-metrics";
import { readNumber, readString } from "../demo-state";
import {
  CLOCK_START_MS,
  COMPOSER_ANSWER,
  TTFT_MS,
  pick,
  type DemoLang,
  type DemoState,
} from "../fixtures";

type Phase = "idle" | "typing" | "sent" | "running" | "done";

const PHASES: readonly Phase[] = ["idle", "typing", "sent", "running", "done"];

function phaseOf(value: string): Phase {
  return (PHASES as readonly string[]).includes(value) ? (value as Phase) : "idle";
}

/** The composer is idle or waiting while a run is not in flight. */
function isRunning(phase: Phase): boolean {
  return phase === "sent" || phase === "running";
}

/** No completion menu in a demo: the controller is the Empty shape the input accepts. */
const NO_COMPLETIONS: CompletionController = {
  open: false,
  mode: null,
  items: [],
  hasItems: false,
  highlight: 0,
  setHighlight: () => undefined,
  truncated: false,
  noWorkspace: false,
  close: () => undefined,
};

export function ComposerStage({
  lang,
  state,
  mode,
}: {
  lang: DemoLang;
  state: DemoState;
  mode: "story" | "metric";
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLDivElement | null>(null);
  const paintedRef = useRef<string | null>(null);

  // A real control can move the phase on its own; the beat's patch wins when it
  // restates one, so a scene never fights a click.
  const [localPhase, setLocalPhase] = useState("");
  const phase = phaseOf(readString(state, "phase", "") || localPhase);
  const running = isRunning(phase);

  // The typed draft is a beat field on purpose: the scene types into `draft`,
  // and a sent draft is empty, exactly as after a real send.
  const draft = running || phase === "done" ? "" : readString(state, "draft", "");
  const chars = readNumber(state, "chars", 0);
  const elapsedMs = readNumber(state, "elapsedMs", 0);

  // Paint the editable from the draft with the product's own painter. Skipping
  // the write when the text already matches keeps a caret placed by a person
  // from being thrown to the start on every unrelated render.
  useEffect(() => {
    const editor = inputRef.current;
    if (!editor || paintedRef.current === draft) return;
    paintedRef.current = draft;
    paintEditorValue(
      editor,
      draft,
      new Map<string, ComposerFileReference>(),
      () => "",
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
    );
  }, [draft]);

  const metrics = useMemo(() => {
    if (chars <= 0) return undefined;
    const message: UiMessage = {
      id: "demo-assistant-turn",
      role: "assistant",
      content: "x".repeat(chars),
      createdAt: new Date(CLOCK_START_MS).toISOString(),
      status: "streaming",
      providerWaitMs: TTFT_MS,
    };
    // The fixture clock stands in for `Date.now()`: a beat's number is then the
    // same on every run and can be asserted.
    return composerRuntimeMetrics([message], CLOCK_START_MS + elapsedMs);
  }, [chars, elapsedMs]);

  // Same keys, same order, same fallbacks as `Composer.tsx`.
  let placeholderText: string;
  if (!running) {
    placeholderText = t("chat.placeholderFunctionalHint");
  } else if (metrics?.ttftMs === undefined) {
    placeholderText = t("chat.placeholderRuntimeWaiting");
  } else if (metrics.tps === undefined) {
    placeholderText = t("chat.placeholderRuntimeMetricsTpsWaiting", {
      seconds: (metrics.ttftMs / 1000).toFixed(1),
    });
  } else {
    placeholderText = t(
      metrics.estimated
        ? "chat.placeholderRuntimeMetricsEstimated"
        : "chat.placeholderRuntimeMetrics",
      { seconds: (metrics.ttftMs / 1000).toFixed(1), tps: metrics.tps },
    );
  }

  // The streamed text is the answer truncated at the received character count; the
  // state is a function of that count alone, so a finished turn keeps its answer
  // on screen instead of falling back to the empty pane.
  const answerText = pick(lang, COMPOSER_ANSWER);
  const answerLength = Array.from(answerText).length;
  const answer = Array.from(answerText).slice(0, Math.max(chars, 0)).join("");
  const answerState = chars <= 0 ? "empty" : chars >= answerLength ? "complete" : "streaming";

  const press = () => {
    setLocalPhase(isRunning(phaseOf(readString(state, "phase", "") || localPhase)) ? "done" : "running");
  };

  const shell = (
    <div className="composer-shell demo-composer-shell" data-demo-part="shell">
      <ComposerInput
        inputRef={inputRef}
        value={draft}
        placeholderText={placeholderText}
        placeholderKey={`demo-${running ? "running" : "idle"}`}
        inputBlocked={false}
        pasting={false}
        enterToSend
        runActive={running}
        composerAc={NO_COMPLETIONS}
        onPaste={() => undefined}
        onAcceptCompletion={() => undefined}
        onSubmit={press}
        onInsertNewline={() => undefined}
        onInput={() => undefined}
        onHistoryNavigate={() => false}
        onCompositionStart={() => undefined}
        onCompositionEnd={() => undefined}
        onSettledInput={() => undefined}
        onFocus={() => undefined}
        onBlur={() => undefined}
      />
      <div className="composer-toolbar">
        <div className="composer-left">
          <div className="composer-plus">
            <button
              type="button"
              className="icon-btn icon-btn-square"
              aria-label={t("chat.addFiles")}
              tabIndex={-1}
            >
              <IconPlus size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className="composer-right">
          <button
            type="button"
            className={running ? "stop-btn" : "send-btn"}
            data-demo-part="send"
            data-mode={running ? "stop" : "send"}
            aria-label={running ? t("chat.stopGenerating") : t("chat.send")}
            onClick={press}
          >
            {running ? (
              <IconStop size={15} aria-hidden="true" />
            ) : (
              <IconArrowUp size={15} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </div>
  );

  if (mode === "metric") {
    return <div className="demo-composer demo-composer-metric">{shell}</div>;
  }

  return (
    <div className="demo-composer demo-composer-story">
      {shell}
      {/* The answer pane keeps its box in every phase: the camera measured it at
          establish time, so a region that mounted only after the send could not
          be framed — and nothing else in the card would move to make room. */}
      <div className="demo-answer" data-demo-part="answer" data-state={answerState}>
        <div className="prose-chat" data-demo-part="answer-body">
          <Markdown source={answer} streaming={running} />
        </div>
      </div>
    </div>
  );
}
