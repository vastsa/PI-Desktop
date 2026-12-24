import { useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount } from "@pi-desktop/shared";
import { SettingsMenuExample } from "../../components/settings/SettingsMenuSelect";
import { Button } from "../../components/ui";
import { turnUsageBreakdown } from "../../lib/context-usage";
import { UsageDetails } from "../chat/context-usage/UsageDetails";
import { usageCostText } from "../chat/context-usage/usage-cost-text";
import { TurnUsageSummary } from "../chat/transcript/TurnUsageCapsule";
import { SettingsCard, SettingsRow } from "../settings/primitives";
import type { StableTopic } from "./content/stable-0252";
import { StableComposerExample } from "./StableComposerExample";
import { StableWorkflowExamples } from "./StableWorkflowExamples";
import "../../styles/stable-examples.css";

// One playback per visit. Comparisons don't need a clock, and the last
// frame stays readable until the user advances the stack.
const localChange = [1050, 2750];
const steps: Partial<Record<StableTopic, readonly number[]>> = {
  tasks: [1050, 3000],
  experts: [930, 2440, 2830, 5020, 5380, 8280, 8510, 10610],
  ptc: [1050, 3000, 4250],
  compression: [1050, 3550],
  model: localChange,
  pick: localChange,
  schedule: localChange,
};

function useExampleStep(topic: StableTopic) {
  const times = steps[topic];
  const [step, setStep] = useState(times ? 0 : 2);
  useLayoutEffect(() => {
    if (!times) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timers: number[] = [];
    const clear = () => timers.forEach((timer) => window.clearTimeout(timer));
    const play = () => {
      clear();
      setStep(media.matches ? times.length : 0);
      if (media.matches) return;
      timers = times.map((time, index) => window.setTimeout(() => setStep(index + 1), time));
    };
    play();
    media.addEventListener("change", play);
    return () => {
      clear();
      media.removeEventListener("change", play);
    };
  }, [times]);
  return step;
}

const usage = { inputTokens: 1200, cacheReadTokens: 4800, outputTokens: 420, reasoningTokens: 120, totalTokens: 6420 };

function UsageExample() {
  const { t, i18n } = useTranslation();
  const cost = usageCostText({ kind: "billed", amount: 0.0168, qualifier: "estimated", unpricedRequests: 0 }, t, i18n.language);
  return <div className="stable-usage">
    <div className="turn-usage-popover"><UsageDetails usage={usage} cost={cost} /></div>
    <Button variant="ghost" className="turn-usage-capsule" data-open="true">
      <TurnUsageSummary breakdown={turnUsageBreakdown(usage)} speed={t("chat.usageThroughput", { count: "42" })}
        compactTotal={formatCompactTokenCount(usage.totalTokens)} inlineCost={cost?.text} />
    </Button>
  </div>;
}

function CompressionExample({ step }: { step: number }) {
  const { t } = useTranslation();
  const options = [t("settings.contextPi"), t("settings.contextCodex"), "Brief · Studio Notes"].map((label) => ({ id: label, label }));
  const value = options[step === 2 ? 2 : 0].id;
  return <div className="update-card-example stable-compression">
    <SettingsCard title={t("settings.contextManagement")}>
      <SettingsRow title={t("settings.contextStrategy")} description={t("settings.contextStrategyDesc")}>
        <SettingsMenuExample options={options} value={value} open={step === 1} />
      </SettingsRow>
    </SettingsCard>
  </div>;
}

type ExampleProps = { topic: StableTopic; zh: boolean };

export function StableExampleFrame({ topic, zh, step }: ExampleProps & { step: number }) {
  switch (topic) {
    case "usage": return <UsageExample />;
    case "compression": return <CompressionExample step={step} />;
    case "tasks": case "experts": case "ptc":
      return <StableComposerExample topic={topic} zh={zh} step={step} />;
    default: return <StableWorkflowExamples kind={topic} zh={zh} step={step} />;
  }
}

export function StableExamples(props: ExampleProps) {
  const step = useExampleStep(props.topic);
  const label = props.topic === "usage" ? (props.zh ? "示例数据" : "Sample data")
    : props.topic === "compression" ? (props.zh ? "Studio Notes 为示例插件" : "Studio Notes is an example plugin")
      : (props.zh ? "示例" : "Example");
  return <div className="stable-example" data-topic={props.topic} data-step={step} inert>
    <StableExampleFrame {...props} step={step} />
    <span className="stable-example-label">{label}</span>
  </div>;
}
