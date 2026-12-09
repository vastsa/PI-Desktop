import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconChevronDown,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconPencil,
  IconPlus,
  IconSparkles,
  IconVolume,
} from "../../components/icons";
import type { UpdateCardLocaleCopy } from "./update-card-content";
import type { UpdateCardPreviewKind } from "./update-card-model";

type PreviewCopy = UpdateCardLocaleCopy["preview"];

/** Reduced motion keeps the states but drops the moving parts. */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/**
 * A card's preview is a 1:1 slice of the surface the change touched, not an
 * illustration: the same copy, the same row geometry, the same tokens. It also
 * runs the surface's real state machine on a loop and reports the state so the
 * card can label what the user is looking at.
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
  switch (kind) {
    case "composer":
      return <ComposerPreview copy={preview.composer} onState={onState} />;
    case "thinking":
      return <ThinkingPreview copy={preview.thinking} onState={onState} />;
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

  return (
    <div className="update-card-composer">
      <div className="update-card-composer-shell">
        <div className="update-card-composer-input">
          {phase === "running" ? (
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
          <span className="update-card-composer-send" aria-hidden>
            <IconChevronDown size={14} />
          </span>
        </div>
      </div>
    </div>
  );
}

const THINKING_COMMIT_MS = 700;
const THINKING_BLOCK = 24;
const THINKING_TOGGLE_MS = 7000;

function ThinkingPreview({
  copy,
  onState,
}: {
  copy: PreviewCopy["thinking"];
  onState: (label: string) => void;
}) {
  const { t } = useTranslation();
  const [cursor, setCursor] = useState(0);
  const [showThinking, setShowThinking] = useState(true);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setCursor((current) => Math.min(current + THINKING_BLOCK, copy.text.length));
    }, THINKING_COMMIT_MS);
    return () => window.clearInterval(timer);
  }, [copy.text.length]);

  useEffect(() => {
    const timer = window.setInterval(() => setShowThinking((open) => !open), THINKING_TOGGLE_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    onState(showThinking ? copy.on : copy.off);
  }, [showThinking, copy, onState]);

  const excerpt = copy.text.slice(Math.max(0, cursor - THINKING_BLOCK), cursor);
  const body = copy.text.slice(0, cursor);

  return (
    <div className="update-card-thinking">
      <div className="update-card-thinking-row">
        <span className="update-card-thinking-icon" aria-hidden>
          <IconSparkles size={15} />
        </span>
        <span className="update-card-thinking-name">{t("chat.thinking")}</span>
        <bdi className="update-card-thinking-excerpt" key={cursor}>
          {excerpt}
        </bdi>
        {showThinking ? (
          <span className="update-card-thinking-caret" aria-hidden>
            <IconChevronRight size={12} />
          </span>
        ) : null}
      </div>
      <div
        className={`update-card-thinking-body${showThinking ? "" : " is-collapsed"}`}
        aria-hidden={showThinking ? undefined : true}
      >
        <div className="update-card-thinking-prose">{body}</div>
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
