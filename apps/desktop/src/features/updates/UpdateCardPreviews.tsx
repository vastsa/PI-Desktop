import { useCallback, useEffect, useMemo, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconPencil,
  IconPlus,
  IconSparkles,
  IconStop,
  IconVolume,
} from "../../components/icons";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { SettingsToggle } from "../../components/ui";
import { resolveShowThinking } from "../../lib/thinking-visibility";
import { resolveAutoCollapseThinking } from "../../lib/transcript-folding";
import { useAppStore } from "../../stores/app-store";
import type { UpdateCardLocaleCopy } from "./update-card-content";
import type { UpdateCardPreviewKind } from "./update-card-model";
import { useLiveCardSettings } from "./use-live-card-settings";
import { StableExamples } from "./StableExamples";
import { ReleaseExamples } from "./ReleaseExamples";

type PreviewCopy = UpdateCardLocaleCopy["preview"];

/** Reduced motion keeps the states but drops the moving parts. */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/** `{{name}}` placeholders in card copy, without pulling in a second i18n. */
function fillCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key] ?? ""));
}

/**
 * A card's preview is a 1:1 slice of the surface the change touched, not an
 * illustration: the same copy, the same row geometry, the same tokens. It also
 * runs the surface's real state machine on a loop and reports the state so the
 * card can label what the user is looking at.
 *
 * A preview that carries switches writes the real settings through
 * `useLiveCardSettings`, so flipping one changes the app the card is covering.
 */
export function UpdateCardPreview({
  kind,
  preview,
  onState,
}: {
  kind: UpdateCardPreviewKind;
  preview: PreviewCopy;
  onState: (label: string) => void;
}) {
  if (typeof kind === "object") return <StableExamples {...kind} />;
  switch (kind) {
    case "usage":
    case "archive":
    case "context":
    case "preview":
    case "cookies":
      return <ReleaseExamples kind={kind} />;
    case "composer":
      return <ComposerPreview copy={preview.composer} onState={onState} />;
    case "thinking":
      return <ThinkingPreview copy={preview.thinking} onState={onState} />;
    case "goal":
      return <GoalPreview copy={preview.goal} onState={onState} />;
    case "recent":
      return <RecentSessionsPreview copy={preview.recent} onState={onState} />;
    case "browser":
      return <BrowserPreview copy={preview.browser} onState={onState} />;
    case "files":
      return <FilesPreview copy={preview.files} onState={onState} />;
    case "memoryNew":
      return <MemoryListPreview copy={preview.memoryNew} onState={onState} />;
    case "memoryBuiltin":
      return <MemoryCompactionPreview copy={preview.memoryBuiltin} onState={onState} />;
    default:
      return null;
  }
}

const COMPOSER_ROTATE_MS = 2600;
const COMPOSER_RUN_MS = 5600;
const COMPOSER_SETTLE_MS = 2600;

type ComposerPhase = "idle" | "running" | "done";

function ComposerPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["composer"];
  onState: (label: string) => void;
}) {
  const { t } = useTranslation();
  const hints = useMemo(
    () => [t("chat.placeholderFunctionalHint"), t("chat.placeholderPluginPurpose")],
    [t],
  );
  const [hint, setHint] = useState(0);
  const [phase, setPhase] = useState<ComposerPhase>("idle");
  const [tps, setTps] = useState(42);

  // Idle: rotate the guidance hints, exactly like the real composer does.
  useEffect(() => {
    if (phase !== "idle" || hints.length < 2) return;
    const timer = window.setInterval(
      () => setHint((current) => (current + 1) % hints.length),
      COMPOSER_ROTATE_MS,
    );
    return () => window.clearInterval(timer);
  }, [phase, hints.length]);

  // Idle -> running: a turn starts on its own so the metrics are reachable.
  // Deliberately not keyed on `hint`: the placeholder rotates every few
  // seconds, and re-arming on each rotation would push this out forever.
  useEffect(() => {
    if (phase !== "idle") return;
    const timer = window.setTimeout(() => setPhase("running"), COMPOSER_ROTATE_MS * 2 + 1000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  // Running: refresh the estimate at most once a second, then settle.
  useEffect(() => {
    if (phase !== "running") return;
    if (prefersReducedMotion()) {
      const settle = window.setTimeout(() => setPhase("done"), COMPOSER_RUN_MS);
      return () => window.clearTimeout(settle);
    }
    const tick = window.setInterval(() => setTps(38 + Math.round(Math.random() * 34)), 1000);
    const settle = window.setTimeout(() => setPhase("done"), COMPOSER_RUN_MS);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(settle);
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== "done") return;
    const timer = window.setTimeout(() => setPhase("idle"), COMPOSER_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  useEffect(() => {
    onState(phase === "idle" ? copy.idle : phase === "running" ? copy.running : copy.done);
  }, [phase, copy, onState]);

  /* While a turn streams the shipped composer swaps its send affordance for the
     stop button, in the same 28px slot. */
  const running = phase === "running";

  return (
    <div className="update-card-composer">
      <div className="update-card-composer-shell">
        <div className="update-card-composer-input">
          {running ? (
            <span className="update-card-composer-placeholder">
              {t("chat.placeholderRuntimeMetricsEstimated", {
                seconds: "0.8",
                tps,
              })}
            </span>
          ) : (
            <span key={hint} className="update-card-composer-placeholder is-rotating">
              {hints[hint] ?? hints[0]}
            </span>
          )}
        </div>
        <div className="update-card-composer-bar">
          <span className="update-card-chip">
            <IconPlus size={12} aria-hidden />
            {t("chat.addFiles")}
          </span>
          <span
            className={`update-card-composer-send${running ? " is-stop" : ""}`}
            data-mode={running ? "stop" : "send"}
            aria-label={running ? t("chat.stopGenerating") : t("chat.send")}
          >
            {running ? <IconStop size={14} /> : <IconArrowUp size={14} />}
          </span>
        </div>
      </div>
    </div>
  );
}

const THINKING_COMMIT_MS = 300;
const THINKING_BLOCK = 24;
const THINKING_REPLAY_MS = 4600;

type ThinkingRun = { cursor: number; finished: boolean };

/**
 * The reasoning slice: one finished entry, one live entry, and the two real
 * switches that govern them. The rows and the bodies sit in fixed tracks, so a
 * flip only changes what is painted — the geometry, and therefore the run,
 * stays identical in all four states.
 */
function ThinkingPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["thinking"];
  onState: (label: string) => void;
}) {
  const { t } = useTranslation();
  const writeSettings = useLiveCardSettings();
  const showThinking = useAppStore((state) => resolveShowThinking(state.settings));
  const foldFinished = useAppStore((state) => resolveAutoCollapseThinking(state.settings));
  const [run, setRun] = useState<ThinkingRun>({ cursor: THINKING_BLOCK, finished: false });

  /* One loop owns the run: a flip restarts it from the first block, so two runs
     can never overlap and the cadence is the same whichever switch was hit. */
  useEffect(() => {
    const timer = window.setInterval(() => {
      setRun((current) => {
        if (current.finished) return current;
        const cursor = Math.min(current.cursor + THINKING_BLOCK, copy.text.length);
        return { cursor, finished: cursor >= copy.text.length };
      });
    }, THINKING_COMMIT_MS);
    return () => window.clearInterval(timer);
  }, [copy.text.length]);

  const restart = useCallback(() => {
    setRun({ cursor: THINKING_BLOCK, finished: false });
  }, []);

  useEffect(() => {
    if (!run.finished) return;
    const timer = window.setTimeout(restart, THINKING_REPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [run.finished, restart]);

  const liveFolded = foldFinished && run.finished;

  useEffect(() => {
    onState(showThinking ? copy.on : copy.off);
  }, [showThinking, copy, onState]);

  const excerpt = copy.text.slice(Math.max(0, run.cursor - THINKING_BLOCK), run.cursor);
  const body = copy.text.slice(0, run.cursor);

  const toggleShow = () => {
    void writeSettings({ showThinking: !showThinking });
    restart();
  };

  const toggleFold = () => {
    if (!showThinking) return;
    void writeSettings({ autoCollapseThinking: !foldFinished });
    restart();
  };

  return (
    <div className="update-card-thinking">
      <div className="update-card-tools">
        <span className="update-card-tool">
          <SettingsToggle
            checked={showThinking}
            label={t("settings.showThinking")}
            onChange={toggleShow}
          />
          <span className="update-card-tool-label">{t("settings.showThinking")}</span>
        </span>
        <span className="update-card-tool">
          <SettingsToggle
            checked={foldFinished}
            label={t("settings.autoCollapseThinking")}
            disabled={!showThinking}
            onChange={toggleFold}
          />
          <span className="update-card-tool-label">{t("settings.autoCollapseThinking")}</span>
        </span>
      </div>
      <div className="update-card-thinking-group">{copy.steps}</div>
      <div className={`update-card-thinking-row${showThinking ? "" : " is-hidden"}`}>
        <span className="update-card-thinking-icon" aria-hidden>
          <IconSparkles size={15} />
        </span>
        <span className="update-card-thinking-name">{t("chat.thinking")}</span>
        <bdi className="update-card-thinking-excerpt">{copy.settledExcerpt}</bdi>
        <span
          className="update-card-thinking-caret"
          data-open={String(!foldFinished)}
          aria-hidden
        >
          <IconChevronRight size={12} />
        </span>
      </div>
      <div
        className="update-card-thinking-body is-settled"
        data-folded={String(foldFinished)}
        aria-hidden
      >
        <div className="update-card-thinking-prose">{copy.settledBody}</div>
      </div>
      <div className={`update-card-thinking-row${showThinking ? "" : " is-compact"}`}>
        <span className="update-card-thinking-icon" aria-hidden>
          <IconSparkles size={15} />
        </span>
        <span className="update-card-thinking-name">{t("chat.thinking")}</span>
        <bdi className="update-card-thinking-excerpt" key={run.cursor}>
          {excerpt}
        </bdi>
        <span className="update-card-thinking-caret" data-open={String(!liveFolded)} aria-hidden>
          <IconChevronRight size={12} />
        </span>
      </div>
      <div
        className="update-card-thinking-body"
        data-folded={String(showThinking && liveFolded)}
        data-hidden-note={String(!showThinking)}
        aria-hidden
      >
        {showThinking ? (
          <div className="update-card-thinking-prose">{body}</div>
        ) : (
          <div className="update-card-thinking-prose is-note">{copy.hiddenNote}</div>
        )}
      </div>
    </div>
  );
}

/** The goal bar's state label, one catalog key at a time. */
function goalStatusLabel(
  t: (key: "goalBar.status.active" | "goalBar.status.paused" | "goalBar.status.achieved") => string,
  phase: "active" | "paused" | "achieved",
): string {
  if (phase === "active") return t("goalBar.status.active");
  if (phase === "paused") return t("goalBar.status.paused");
  return t("goalBar.status.achieved");
}

const GOAL_PHASES = [
  { phase: "active", turns: 3, tokens: 18240 },
  { phase: "paused", turns: 4, tokens: 24910 },
  { phase: "achieved", turns: 5, tokens: 31470 },
] as const;
const GOAL_ROTATE_MS = 2600;

/** The goal bar above the composer, plus the code-font line the card describes. */
function GoalPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["goal"];
  onState: (label: string) => void;
}) {
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  const current = GOAL_PHASES[index] ?? GOAL_PHASES[0];

  useEffect(() => {
    const timer = window.setInterval(
      () => setIndex((value) => (value + 1) % GOAL_PHASES.length),
      GOAL_ROTATE_MS,
    );
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    onState(goalStatusLabel(t, current.phase));
  }, [current, t, onState]);

  return (
    <div className="update-card-goal">
      <div className="update-card-goal-bar">
        <span className="update-card-goal-dot" data-phase={current.phase} aria-hidden />
        <span className="update-card-goal-objective">{copy.objective}</span>
        <span className="update-card-goal-status">
          {goalStatusLabel(t, current.phase)}
        </span>
      </div>
      <div className="update-card-goal-meta">
        <span>{t("goalBar.turns", { used: current.turns, max: 12 })}</span>
        <span>{t("goalBar.tokensUsed", { used: current.tokens.toLocaleString() })}</span>
      </div>
      <div className="update-card-goal-code">
        <span className="update-card-goal-lang">{copy.codeLang}</span>
        {copy.codeLine}
      </div>
    </div>
  );
}

/** One preview row plus its hairline gap, and the drag range in rows. */
const RECENT_PREVIEW_ROW = 29;
const RECENT_PREVIEW_ROWS_DEFAULT = 6;
const RECENT_PREVIEW_ROWS_MIN = 2;
const RECENT_PREVIEW_ROWS_MAX = 10;

function RecentSessionsPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["recent"];
  onState: (label: string) => void;
}) {
  const { t } = useTranslation();
  const [collapsed, setFolded] = useState(false);
  const [rows, setRows] = useState(RECENT_PREVIEW_ROWS_DEFAULT);
  const clampRows = (value: number) =>
    Math.min(RECENT_PREVIEW_ROWS_MAX, Math.max(RECENT_PREVIEW_ROWS_MIN, Math.round(value)));

  useEffect(() => {
    onState(
      collapsed
        ? fillCopy(copy.folded, { total: copy.sessions.length })
        : fillCopy(copy.height, { rows }),
    );
  }, [collapsed, rows, copy, onState]);

  // The card's own handle: the same gesture as the sidebar, kept in memory.
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const startY = event.clientY;
    const startRows = rows;
    handle.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent) =>
      setRows(clampRows(startRows + (moveEvent.clientY - startY) / RECENT_PREVIEW_ROW));
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  return (
    <div className="update-card-recent">
      <div className="update-card-recent-sidebar">
        <div className="update-card-recent-toolbar">
          <button
            type="button"
            className="update-card-recent-disclosure"
            aria-expanded={!collapsed}
            onClick={() => setFolded((value) => !value)}
          >
            <span className="update-card-recent-label">{t("nav.recentSessions")}</span>
            <IconChevronDown
              size={12}
              aria-hidden
              className={collapsed ? "is-collapsed" : undefined}
            />
          </button>
          <span className="update-card-recent-actions" aria-hidden>
            <IconPlus size={14} />
          </span>
        </div>
        {collapsed ? null : (
          <>
            <div
              className="update-card-recent-list"
              style={{ maxHeight: rows * RECENT_PREVIEW_ROW + 2 }}
            >
              {copy.sessions.map((session) => (
                <div
                  className={`update-card-recent-row${session.active ? " is-active" : ""}`}
                  key={session.title}
                >
                  <span className="update-card-recent-title">
                    {session.source ? (
                      <span className="update-card-recent-source">{session.source}</span>
                    ) : null}
                    <span className="update-card-recent-name">{session.title}</span>
                    {session.project ? (
                      <span className="update-card-recent-project">{session.project}</span>
                    ) : null}
                  </span>
                  <span className="update-card-recent-time">{session.time}</span>
                </div>
              ))}
            </div>
            <div
              className="update-card-recent-resizer"
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("nav.resizeRecentSessions")}
              aria-valuemin={RECENT_PREVIEW_ROWS_MIN}
              aria-valuemax={RECENT_PREVIEW_ROWS_MAX}
              aria-valuenow={rows}
              tabIndex={0}
              onPointerDown={startDrag}
              onDoubleClick={() => setRows(RECENT_PREVIEW_ROWS_DEFAULT)}
              onKeyDown={(event) => {
                const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                if (!step) return;
                event.preventDefault();
                setRows((value) => clampRows(value + step));
              }}
            />
          </>
        )}
      </div>
      <div className="update-card-recent-settings">
        <p className="update-card-recent-note">{copy.note}</p>
      </div>
    </div>
  );
}

const BROWSER_TOGGLE_MS = 6000;

function BrowserPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["browser"];
  onState: (label: string) => void;
}) {
  const [muted, setMuted] = useState(false);

  // The tab alternates so the pressed state and the audio bars are both visible.
  useEffect(() => {
    const timer = window.setInterval(() => setMuted((current) => !current), BROWSER_TOGGLE_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    onState(muted ? copy.muted : copy.audible);
  }, [muted, copy, onState]);

  const toggle = useCallback(() => setMuted((current) => !current), []);

  return (
    <div className="update-card-browser">
      <div className="update-card-browser-tabs">
        <span className="update-card-browser-tab is-active">
          <IconGlobe size={13} aria-hidden />
          {copy.tabA}
        </span>
        <span className="update-card-browser-tab">
          <IconGlobe size={13} aria-hidden />
          {copy.tabB}
        </span>
      </div>
      <div className="update-card-browser-toolbar">
        <span className="update-card-browser-url">{copy.title}</span>
        <button
          type="button"
          className="update-card-browser-mute"
          aria-pressed={muted}
          data-audible={muted ? undefined : "true"}
          aria-label={muted ? copy.muted : copy.audible}
          onClick={toggle}
        >
          <IconVolume size={15} />
        </button>
      </div>
      <div className={`update-card-browser-player${muted ? " is-muted" : ""}`}>
        <span className="update-card-browser-cover" aria-hidden />
        <div className="update-card-browser-meta">
          <div className="update-card-browser-title">{copy.title}</div>
          <div className="update-card-browser-sub">{copy.subtitle}</div>
        </div>
        <div className="update-card-browser-bars" aria-hidden>
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
      </div>
      <div className="update-card-browser-tracks">
        {copy.tracks.map((track, index) => (
          <div className="update-card-browser-track" key={track}>
            <b>{String(index + 1).padStart(2, "0")}</b>
            {track}
          </div>
        ))}
      </div>
    </div>
  );
}

function FilesPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["files"];
  onState: (label: string) => void;
}) {
  useEffect(() => {
    onState(copy.ready);
  }, [copy, onState]);

  return (
    <div className="update-card-files">
      <div className="update-card-files-head">
        <IconFolder size={15} aria-hidden />
        {copy.root}
      </div>
      {copy.rows.map((row) => {
        const highlighted = row.note === "editable";
        return (
          <div
            className={`update-card-files-row${highlighted ? " is-allowed" : ""}`}
            key={row.name}
          >
            {row.kind === "folder" ? (
              <IconFolder size={16} aria-hidden />
            ) : (
              <IconFileText size={16} aria-hidden />
            )}
            {row.name}
            {highlighted ? (
              <span className="update-card-files-badge">{copy.editable}</span>
            ) : null}
          </div>
        );
      })}
      <div className="update-card-files-drop">{copy.drop}</div>
    </div>
  );
}

const MEMORY_ROTATE_MS = 3200;

/**
 * The plugin's memory page, cropped to the part that changed: the list reads
 * before the form. The selection walks down the list so the read view is seen
 * to follow it.
 */
function MemoryListPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["memoryNew"];
  onState: (label: string) => void;
}) {
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (copy.entries.length < 2) return;
    const timer = window.setInterval(
      () => setActive((current) => (current + 1) % copy.entries.length),
      MEMORY_ROTATE_MS,
    );
    return () => window.clearInterval(timer);
  }, [copy.entries.length]);

  const current = copy.entries[Math.min(active, copy.entries.length - 1)];

  useEffect(() => {
    if (current) onState(current.title);
  }, [current, onState]);

  if (!current) return null;

  return (
    <div className="update-card-memory">
      <div className="update-card-memory-head">
        <span className="update-card-memory-title">{copy.panel}</span>
        <span className="update-card-memory-scope">{copy.scope}</span>
        <span className="update-card-memory-create">
          <IconPlus size={12} aria-hidden />
          {copy.create}
        </span>
      </div>
      <div className="update-card-memory-split">
        <div className="update-card-memory-list">
          {copy.entries.map((entry, position) => (
            <span
              key={entry.title}
              className={`update-card-memory-entry${position === active ? " is-active" : ""}`}
            >
              <b>{entry.title}</b>
              <span>{entry.body}</span>
            </span>
          ))}
        </div>
        <div className="update-card-memory-detail">
          <div className="update-card-memory-detail-head">
            <b>{current.title}</b>
            <span className="update-card-memory-edit">
              <IconPencil size={12} aria-hidden />
              {copy.edit}
            </span>
          </div>
          <p className="update-card-memory-body" key={current.title}>
            {current.body}
          </p>
        </div>
      </div>
    </div>
  );
}

const COMPACTION_TICK_MS = 100;
const COMPACTION_STEP = 2;
const COMPACTION_HOLD_MS = 1600;
const COMPACTION_SETTLE_MS = 2400;

type CompactionPhase = "fill" | "full" | "compacted";

/**
 * The memory policy at the one moment worth showing: a level that reaches its
 * cap, is handed to the compaction model, and comes back with room again.
 */
function MemoryCompactionPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["memoryBuiltin"];
  onState: (label: string) => void;
}) {
  const [phase, setPhase] = useState<CompactionPhase>("fill");
  const [percent, setPercent] = useState(50);

  useEffect(() => {
    if (phase !== "fill") return;
    if (prefersReducedMotion()) {
      setPercent(99);
      const settle = window.setTimeout(() => setPhase("full"), COMPACTION_HOLD_MS);
      return () => window.clearTimeout(settle);
    }
    const tick = window.setInterval(
      () => setPercent((current) => Math.min(99, current + COMPACTION_STEP)),
      COMPACTION_TICK_MS,
    );
    const full = window.setTimeout(() => setPhase("full"), 2600);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(full);
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== "full") return;
    const compact = window.setTimeout(() => {
      setPercent(80);
      setPhase("compacted");
    }, COMPACTION_HOLD_MS);
    return () => window.clearTimeout(compact);
  }, [phase]);

  useEffect(() => {
    if (phase !== "compacted") return;
    const reset = window.setTimeout(() => {
      setPercent(50);
      setPhase("fill");
    }, COMPACTION_SETTLE_MS);
    return () => window.clearTimeout(reset);
  }, [phase]);

  useEffect(() => {
    onState(
      phase === "fill" ? copy.usageFull : phase === "full" ? copy.full : copy.compacted,
    );
  }, [phase, copy, onState]);

  return (
    <div className="update-card-compaction" data-phase={phase}>
      <div className="update-card-compaction-policy">
        <span className="update-card-compaction-tag">{copy.policyTag}</span>
        {copy.policySource}
      </div>
      <div className="update-card-compaction-level">
        <span>{copy.level}</span>
        <span className="update-card-compaction-model">
          {copy.model}
          <IconChevronRight size={12} aria-hidden />
        </span>
      </div>
      <div className="update-card-compaction-bar">
        <span className="update-card-compaction-fill" style={{ width: `${percent}%` }} />
      </div>
      <div className="update-card-compaction-usage">
        <span>{phase === "compacted" ? copy.usageAfter : copy.usageFull}</span>
        <span className="update-card-compaction-pct">{Math.round(percent)}%</span>
      </div>
      <div className="update-card-compaction-step">
        <span className="update-card-compaction-dot" aria-hidden />
        {phase === "compacted" ? copy.compacted : copy.full}
      </div>
      <div className="update-card-compaction-limits">
        {copy.limits}
        <span className="update-card-compaction-note">{copy.limitsNote}</span>
      </div>
    </div>
  );
}
