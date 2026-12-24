import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowUp, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight,
  IconFileText, IconListChecks, IconPlus, IconShield, IconSparkles, IconTarget,
} from "../../components/icons";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { ModeIcon } from "../chat/composer/ComposerModeIcon";
import { UsageDetails } from "../chat/context-usage/UsageDetails";
import { ExpertAvatar } from "../experts/ExpertAvatar";
import { SettingsCard, SettingsRow } from "../settings/primitives";
import type { StableTopic } from "./content/stable-0252";
import { StableWorkflowExamples } from "./StableWorkflowExamples";
import "../../styles/stable-examples.css";

const steps: Partial<Record<StableTopic, readonly number[]>> = {
  tasks: [900, 3700], experts: [900, 2700, 5400, 6600], ptc: [950, 3200],
  model: [1200, 3400], compression: [1400, 3500], pick: [1000, 2600], schedule: [1200, 3300],
};

function useExampleStep(topic: StableTopic) {
  const times = steps[topic];
  const [step, setStep] = useState(times ? 0 : 2);
  useEffect(() => {
    if (!times) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timers: number[] = [];
    const clear = () => timers.forEach((timer) => window.clearTimeout(timer));
    const play = () => {
      clear();
      setStep(media.matches ? times.length : 0);
      if (media.matches) return;
      timers = times.map((time, index) => window.setTimeout(() => setStep(index + 1), time));
      timers.push(window.setTimeout(play, times[times.length - 1] + 4000));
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

const expert = "Release Checklist";

function PlusExample({ list, tasks, zh }: { list: boolean; tasks: boolean; zh: boolean }) {
  const { t } = useTranslation();
  const examples = [
    [zh ? "安全审计专家" : "Security Auditor", "1.0.0"],
    [zh ? "代码助手" : "Code Assistant", "1.0.0"],
    [expert, "1.2.0"], ["Rust Reviewer", "2.0.0"], ["Cargo Release", "1.0.0"],
  ];
  return <div className="composer-plus-menu is-open">
    {list ? <>
      <div className="composer-menu-back"><IconChevronLeft size={13} />{t("experts.summonExpert")}</div>
      <div className="composer-menu-separator" />
      <div className="composer-plus-item active"><span className="flex-1">{t("experts.none")}</span><IconCheck size={13} /></div>
      {examples.map(([label, version]) => <div key={label} className={`composer-plus-item ${label === expert ? "kb-active" : ""}`}>
        <ExpertAvatar label={label} /><span>{label}<span className="ml-1.5 text-xs opacity-60">v{version}</span></span>
      </div>)}
    </> : <>
      <div className={`composer-plus-item ${tasks ? "" : "kb-active"}`}>
        <IconSparkles size={14} /><span className="flex-1">{t("experts.summonExpert")}</span><IconChevronRight size={13} />
      </div>
      <div className="composer-plus-item"><IconFileText size={14} />{t("chat.addFiles")}</div>
      <div className="composer-menu-separator" />
      <div className="composer-plus-menu-section">{t("experts.taskModeSection")}</div>
      <div className={`composer-plus-item ${tasks ? "kb-active" : ""}`}>
        <IconListChecks size={14} />{t("settings.modePlan")}<span className="composer-plus-menu-meta">/plan</span>
      </div>
      <div className="composer-plus-item"><IconTarget size={14} />{t("settings.modeGoal")}<span className="composer-plus-menu-meta">/goal</span></div>
    </>}
  </div>;
}

type ExampleProps = { topic: StableTopic; zh: boolean };

function ComposerExample({ topic, zh, step }: ExampleProps & { step: number }) {
  const { t } = useTranslation();
  const tasks = topic === "tasks";
  const experts = topic === "experts";
  const ptc = topic === "ptc";
  const mode = ptc && step === 2 ? "ptc" : "agent";
  const prompt = tasks ? (zh ? "帮我安排下个版本的发布步骤。" : "Plan the next release.")
    : experts ? (zh ? "发布之前，帮我核对一下版本清单。" : "Check the release checklist before we ship.")
      : (zh ? "读完三份周报，汇总本周的变化。" : "Read three reports and summarize the changes.");
  return <div className="composer-shell">
    <div className="composer-input-wrap"><div className="composer-input">
      {tasks && step === 2 && <span className="stable-plan"><IconListChecks size={14} />{t("settings.modePlan")}</span>}
      {prompt}
    </div></div>
    <div className="composer-toolbar">
      <div className="composer-left">
        <span className="icon-btn icon-btn-square"><IconPlus size={15} /></span>
        {!ptc && (step === 1 || (experts && step === 2)) && <PlusExample list={step === 2} tasks={tasks} zh={zh} />}
        {ptc && step === 1 && <div className="composer-mode-menu is-open">
          <div className="composer-plus-item active"><ModeIcon mode="agent" />{t("settings.modeAgent")}</div>
          <div className="composer-plus-item kb-active"><ModeIcon mode="ptc" />PTC</div>
        </div>}
        <span className="icon-btn mode-chip"><ModeIcon mode={mode} />{mode === "agent" ? t("settings.modeAgent") : "PTC"}<IconChevronDown size={12} /></span>
        <span className="icon-btn mode-chip"><IconShield size={14} />{t("chat.permissionAsk")}<IconChevronDown size={12} /></span>
        {experts && step >= 3 && <span className="composer-expert-chip"><ExpertAvatar label={expert} />{expert}</span>}
      </div>
      <div className="composer-right">GPT-5.4 <IconChevronDown size={12} /><IconArrowUp size={16} /></div>
    </div>
    {experts && step === 4 && <div className="stable-expert-info">
      <strong><ExpertAvatar label={expert} /> {expert} · v1.2.0</strong>
      <span>Release Guard · {zh ? "示例插件" : "Example plugin"}</span>
      <span>{zh ? "支持的模式" : "Supported modes"} · Agent / PTC</span>
    </div>}
  </div>;
}

function Content({ topic, zh, step }: ExampleProps & { step: number }) {
  const { t } = useTranslation();
  switch (topic) {
    case "usage":
      return <div className="update-card-usage-example">
        <div className="stable-speed">{zh ? "示例" : "Example"} · 42 tokens/s · 6,420 · ≈ $0.0168</div>
        <UsageDetails usage={{ inputTokens: 1200, cacheReadTokens: 4800, outputTokens: 420, totalTokens: 6420 }} />
      </div>;
    case "compression": {
      const options = ["pi-desktop", t("settings.contextCodex"), "Brief · Studio Notes"].map((label) => ({ id: label, label }));
      return <div className="update-card-example">
        <SettingsCard title={t("settings.contextManagement")}>
          <SettingsRow title={t("settings.contextStrategy")} description={zh ? "Studio Notes 为示例插件" : "Studio Notes is an example plugin"}>
            <SettingsMenuSelect label={t("settings.contextStrategy")} options={options} value={options[step].id} onChange={() => undefined} />
          </SettingsRow>
        </SettingsCard>
      </div>;
    }
    case "tasks": case "experts": case "ptc":
      return <ComposerExample topic={topic} zh={zh} step={step} />;
    default:
      return <StableWorkflowExamples kind={topic} zh={zh} step={step} />;
  }
}

export function StableExamples(props: ExampleProps) {
  const step = useExampleStep(props.topic);
  return <div className="stable-example" data-topic={props.topic} data-step={step} inert>
    <Content {...props} step={step} />
  </div>;
}
