import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount } from "@pi-desktop/shared";
import { Markdown } from "../../../components/Markdown";
import { Button } from "../../../components/ui";
import type { TranscriptCompactionMark } from "../../../lib/transcript-compaction";
import { useCompactionDisclosure } from "./compaction-disclosure";
import { formatMessageTime } from "./shared";

function CheckpointMetadata({ mark, tokens }: { mark: TranscriptCompactionMark; tokens?: string }) {
  const { i18n } = useTranslation();
  const time = mark.createdAt && formatMessageTime(mark.createdAt, i18n.language);
  const model = [mark.providerId?.trim(), mark.modelId?.trim()].filter(Boolean).join(" / ");
  if (!tokens && !time && !model) return null;
  return (
    <div className="transcript-compaction-meta">
      {tokens && <span>{tokens}</span>}
      {time && <time dateTime={mark.createdAt}>{time}</time>}
      {model && <span>{model}</span>}
    </div>
  );
}

export function CompactionRow({ mark }: { mark: TranscriptCompactionMark }) {
  const { t } = useTranslation();
  const disclosure = useCompactionDisclosure(mark.id);
  const trigger = useRef<HTMLButtonElement>(null);
  const labelId = useId();
  const panelId = useId();
  const summary = mark.summarized && !mark.fallback && mark.summary?.trim() ? mark.summary : undefined;
  const open = Boolean(summary && disclosure.open);
  const tokens = Number.isFinite(mark.summaryTokens) && mark.summaryTokens >= 0
    ? t("chat.compactionRowSummary", { tokens: formatCompactTokenCount(mark.summaryTokens) })
    : undefined;
  const detail = mark.fallback ? t("chat.compactionRowSummaryFailed")
    : !mark.summarized ? t("chat.compactionRowNoSummary") : tokens;
  const label = t("chat.compactionRow", { times: mark.generation });
  return (
    <div
      className="transcript-compaction-row"
      data-expanded={open || undefined}
      role={summary ? "group" : "separator"}
      aria-label={!summary ? [label, detail].filter(Boolean).join(" · ") : undefined}
      aria-labelledby={summary ? labelId : undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        trigger.current?.focus({ preventScroll: true });
        disclosure.toggle();
      }}
    >
      <div className="transcript-compaction-head">
        <span className="transcript-compaction-label" id={labelId}>{label}</span>
        {!open && detail && (
          <span className="transcript-compaction-detail">
            {detail}{summary && <span aria-hidden="true"> ·</span>}
          </span>
        )}
        {summary && (
          <Button type="button" variant="ghost" className="transcript-compaction-toggle" ref={trigger}
            aria-expanded={open} aria-controls={panelId} aria-describedby={labelId} onClick={disclosure.toggle}>
            {open ? t("chat.compactionCollapse") : t("chat.compactionViewSummary")}
          </Button>
        )}
      </div>
      {open && <CheckpointMetadata mark={mark} tokens={tokens} />}
      {summary && (
        <div id={panelId} hidden={!open} role="region" aria-labelledby={labelId} tabIndex={0}
          data-scroll-owner="compaction-summary" className="transcript-compaction-summary prose-chat">
          {open && <Markdown source={summary} renderDiagrams={false} renderEmbeds={false} />}
        </div>
      )}
    </div>
  );
}
