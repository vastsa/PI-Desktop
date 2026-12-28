import { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ModelInfo, ProviderPublic } from "@pi-desktop/shared";
import { ChatFindBar } from "../../components/ChatFind";
import { SettingsMenuExample } from "../../components/settings/SettingsMenuSelect";
import { ComposerModelList } from "../chat/composer/ComposerModelList";
import "../../styles/stable-workflow-examples.css";

type Frame = { zh: boolean; step: number };

function FindExample({ zh, step }: Frame) {
  const word = zh ? "周报" : "report";
  const text = word.slice(0, step);
  const index = step > word.length ? 0 : 1;
  const messages = zh ? ["周报什么时候发？", "周五下午三点发周报。"]
    : ["When is the weekly report due?", "The weekly report goes out Friday at 3."];
  return <div className="stable-find">
    <ChatFindBar text={text} index={index} count={text ? messages.length : 0} />
    {messages.map((message, position) => {
      const hit = text && position === index ? message.indexOf(text) : -1;
      return <div key={message} className={position === 0 ? "stable-question" : "stable-answer"}>
        {hit < 0 ? message : <>{message.slice(0, hit)}<mark className="search-hit">{text}</mark>{message.slice(hit + text.length)}</>}
      </div>;
    })}
  </div>;
}

const models: ModelInfo[] = ["Atlas", "Atlas Mini"].map(modelId => ({
  modelId, displayName: modelId, providerId: "demo", source: "user", capabilities: [], contextWindow: 256_000,
}));
const ignore = () => {};

function BudgetExample({ step }: Pick<Frame, "step">) {
  const { t } = useTranslation();
  const provider: ProviderPublic = {
    id: "demo", name: "Studio", vendorKey: "demo", type: "custom", protocol: "openai-completions",
    enabled: true, authKind: "none", hasSecret: false, supportsReasoning: false,
    supportedThinkingLevels: [], createdAt: "", updatedAt: "",
    models: models.map(({ modelId }, index) => ({
      id: modelId, contextWindow: 256_000, contextWindowPercent: index === 0 ? 100 - step * 25 : 100,
      maxTokens: 8192, thinkingLevels: [], defaultThinkingLevel: null,
    })),
  };
  return <div className="stable-budget composer-model-menu is-open"><div className="composer-menu-root">
    <ComposerModelList t={t} query="" setQuery={ignore} modelSearchRef={useRef(null)} modelListRef={useRef(null)}
      modelGroups={[{ provider, providerDisplayName: provider.name, models }]} modelHighlight={-1}
      setModelHighlight={ignore} selectedProviderId={provider.id} selectedModelId={models[0].modelId}
      selectModel={ignore} recentEntries={[]} sections={[]} activeSection={null} sectionStep={0}
      selectSection={ignore} showSectionRail={false} searching={false} paneRows={models.length}
      scrub={{ live: {}, used: 12000, commit: async () => false }} />
  </div></div>;
}

function ScheduleExample({ zh, step }: Frame) {
  const { t } = useTranslation();
  const report = zh ? "项目日报" : "Daily report";
  const options = [{ id: "auto", label: t("scheduled.targetSessionAuto") }, { id: "daily", label: report }];
  return <div className="stable-schedule">
    <div className="stable-schedule-title"><strong>{report}</strong>09:00</div>
    <div>{t("scheduled.sessionModeReuse")}</div>
    <div className="stable-schedule-target">{t("scheduled.targetSession")}</div>
    <SettingsMenuExample value={step === 2 ? "daily" : "auto"} options={options} open={step === 1} />
  </div>;
}

export function StableWorkflowExamples({ kind, zh, step }: Frame & { kind: "find" | "budget" | "schedule" }) {
  switch (kind) {
    case "find": return <FindExample zh={zh} step={step} />;
    case "budget": return <BudgetExample step={step} />;
    case "schedule": return <ScheduleExample zh={zh} step={step} />;
  }
}
