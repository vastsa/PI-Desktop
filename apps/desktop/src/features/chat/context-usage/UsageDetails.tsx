import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { summarizeModelCalls, type MessageUsage } from "@pi-desktop/shared";
import { IconChevronRight, IconZap } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { calculateCacheRate, turnUsageBreakdown } from "../../../lib/context-usage";
import type { UsageCostText } from "./usage-cost-text";

type Tone = "input" | "output" | "hit" | "miss" | "write";

function Metric({ label, children, tone, sub = false }: {
  label: string;
  children?: ReactNode;
  tone?: Tone;
  sub?: boolean;
}) {
  return (
    <div className="usage-metric" data-sub={sub}>
      <span>{tone && <i data-tone={tone} />}{label}</span>
      <span>{children}</span>
    </div>
  );
}

const reasonKeys = {
  stop: "chat.usageStopped", toolUse: "chat.usageToolUse", length: "chat.usageLength",
  aborted: "chat.usageAborted", error: "chat.usageFailed", deferred: "chat.usageDeferred",
} as const;

function ModelCallDetails({ usage }: { usage: MessageUsage }) {
  const { t, i18n } = useTranslation();
  const calls = useMemo(() => summarizeModelCalls(usage), [usage]);
  const [expanded, setExpanded] = useState(false);
  const timer = useRef<number>(undefined);
  const id = useId();
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  if (!calls) return null;
  const { latency, reasons, rates, average } = calls;
  const count = (amount: number) => t("chat.usageCallCount", { amount: amount.toLocaleString(i18n.language) });
  const seconds = (ms: number) => (ms / 1000).toLocaleString(i18n.language, {
    style: "unit", unit: "second", maximumFractionDigits: ms > 0 && ms < 10 ? 3 : 2,
  });
  const speed = (value: number) => t("chat.usageThroughput", {
    count: value.toLocaleString(i18n.language, { maximumFractionDigits: 1 }),
  });
  return (
    <>
      <Button type="button" variant="ghost" className="usage-call-toggle"
        aria-expanded={expanded} aria-controls={id}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch" && !expanded) timer.current = window.setTimeout(() => setExpanded(true), 130);
        }}
        onPointerLeave={cancel}
        onClick={() => { cancel(); setExpanded(!expanded); }}
      >
        <span>{t(calls.complete ? "chat.usageCalls" : "chat.usageMeasuredCalls")}</span>
        <span>{count(calls.count)}{!expanded && ` · ${seconds(calls.durationMs)}`}<IconChevronRight size={13} /></span>
      </Button>
      <div id={id} className="usage-call-body" aria-hidden={!expanded}>
        <div>
          <Metric label={t("chat.usageDuration")}>{seconds(calls.durationMs)}</Metric>
          {average !== undefined && <Metric label={t("chat.usageAverageSpeed")}>{speed(average)}</Metric>}
          {rates && <>
            <Metric sub label={t("chat.usageFastest")}>{speed(rates.fastest)}</Metric>
            <Metric sub label={t("chat.usageSlowest")}>{speed(rates.slowest)}</Metric>
          </>}
          {latency && <Metric label={t("chat.usageFirstToken")}>
            {latency.count < calls.count && `${count(latency.count)} · `}{seconds(latency.average)}
          </Metric>}
          {latency && latency.count > 1 && <Metric sub label={t("chat.usageLatencyRange")}>
            {seconds(latency.earliest)} – {seconds(latency.latest)}
          </Metric>}
          {reasons.size > 0 && <Metric label={t("chat.usageStopReasons")} />}
          {[...reasons].map(([reason, amount]) => reasonKeys[reason] && (
            <Metric sub key={reason} label={t(reasonKeys[reason])}>{count(amount)}</Metric>
          ))}
        </div>
      </div>
    </>
  );
}

export const UsageDetails = memo(function UsageDetails({ usage, cost }: { usage: MessageUsage; cost?: UsageCostText }) {
  const { t, i18n } = useTranslation();
  const number = new Intl.NumberFormat(i18n.language).format;
  const percent = new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 1 }).format;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } = turnUsageBreakdown(usage);
  const input = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheRate = calculateCacheRate(inputTokens, usage.cacheReadTokens, cacheWriteTokens);
  const reasoning = usage.reasoningTokens;
  const cache = [
    { tone: "hit", label: t("chat.usageHit"), tokens: usage.cacheReadTokens },
    { tone: "write", label: t("chat.usageWrite"), tokens: usage.cacheWriteTokens },
    { tone: "miss", label: t("chat.usageMiss"), tokens: inputTokens },
  ] as const;
  return (
    <section className="usage-details">
      <div className="usage-details-heading">
        <span>{t("chat.usageDetails")}</span>
        <span><small>{t("chat.usageTotal")}</small><strong>{number(totalTokens)}</strong></span>
      </div>
      <div className="usage-group">
        <Metric tone="input" label={t("chat.usageInput")}>{number(input)}</Metric>
        {usage.cacheReadTokens !== undefined && <>
          <Metric sub tone="hit" label={t("chat.usageCacheRead")}>{number(cacheReadTokens)}</Metric>
          <Metric sub tone="miss" label={t("chat.usageCacheMiss")}>{number(inputTokens)}</Metric>
        </>}
        {usage.cacheWriteTokens !== undefined && <Metric sub tone="write" label={t("chat.usageCacheWrite")}>{number(cacheWriteTokens)}</Metric>}
      </div>
      <div className="usage-group">
        <Metric tone="output" label={t("chat.usageOutput")}>{number(outputTokens)}</Metric>
        {reasoning !== undefined && reasoning >= 0 && reasoning <= outputTokens && <>
          <Metric sub label={t("chat.usageReasoning")}>{number(reasoning)}</Metric>
          <Metric sub label={t("chat.usageReply")}>{number(outputTokens - reasoning)}</Metric>
        </>}
      </div>
      {cacheRate !== undefined && <div className="usage-group">
        <div className="usage-metric usage-cache-rate">
          <span><IconZap size={14} />{t("chat.usageCacheRate")}</span>
          <strong>{percent(cacheRate / 100)}</strong>
        </div>
        <div className="usage-cache-bar" aria-hidden="true">
          {cache.map(({ tone, tokens }) => tokens !== undefined && tokens > 0 && (
            <span key={tone} data-tone={tone} style={{ flexGrow: tokens }} />
          ))}
        </div>
        <div className="usage-cache-legend">
          {cache.map(({ tone, tokens, label }) => tokens !== undefined && (
            <span key={tone}><i data-tone={tone} />{label} {percent(tokens / input)}</span>
          ))}
        </div>
      </div>}
      {cost && <div className="usage-group turn-usage-cost">
        <Metric label={t("chat.usageCost")}><strong>{cost.text}</strong></Metric>
        <p className="turn-usage-cost-help">{cost.help}</p>
      </div>}
      <ModelCallDetails usage={usage} />
    </section>
  );
});
