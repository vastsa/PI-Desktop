import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowUp, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight,
  IconFileText, IconListChecks, IconPlus, IconShield, IconSparkles, IconTarget, IconX,
} from "../../components/icons";
import { ModeIcon } from "../chat/composer/ComposerModeIcon";
import { ExpertAvatar } from "../experts/ExpertAvatar";
import { ExpertCardContent } from "../experts/ExpertHoverCard";
import { formatExpertChipName } from "../experts/ComposerExpertPicker";
import security from "../../../resources/plugins/pi.expert-cn-studio/assets/cn-sec-auditor.svg";
import release from "../../../resources/plugins/pi.expert-release-guard/assets/release-checklist.svg";
import rust from "../../../resources/plugins/pi.expert-rust-auditor/assets/rust-reviewer.svg";
import cargo from "../../../resources/plugins/pi.expert-rust-auditor/assets/cargo-release.svg";

// Bundle icons only: no plugin discovery, draft state, portals or focus changes.
const expert = { label: "Release Checklist", version: "1.2.0", avatarUrl: release };

function Catalog({ zh }: { zh: boolean }) {
  const { t } = useTranslation();
  const entries = [
    { label: zh ? "安全审计专家" : "Security Auditor", version: "1.0.0", avatarUrl: security },
    { label: zh ? "代码助手" : "Code Assistant", version: "1.0.0", avatarUrl: undefined },
    expert,
    { label: "Rust Reviewer", version: "2.0.0", avatarUrl: rust },
    { label: "Cargo Release", version: "1.0.0", avatarUrl: cargo },
  ];
  return <>
    <div className="composer-menu-back"><IconChevronLeft size={13} /><span>{t("experts.summonExpert")}</span></div>
    <div className="composer-menu-separator" />
    <div className="composer-plus-item active"><span className="flex-1">{t("experts.none")}</span><IconCheck size={13} /></div>
    {entries.map((entry) => <div key={entry.label} className="composer-plus-item" data-target={entry === expert}>
      <ExpertAvatar {...entry} className="composer-expert-menu-avatar" />
      <span className="flex-1"><span>{entry.label}</span><span className="stable-version">v{entry.version}</span></span>
    </div>)}
  </>;
}

function PlusMenu({ tasks }: { tasks: boolean }) {
  const { t } = useTranslation();
  return <>
    <div className="composer-plus-item" data-target={!tasks}>
      <IconSparkles size={14} /><span className="flex-1">{t("experts.summonExpert")}</span><IconChevronRight size={13} />
    </div>
    <div className="composer-plus-item"><IconFileText size={14} /><span>{t("chat.addFiles")}</span></div>
    <div className="composer-menu-separator" />
    <div className="composer-plus-menu-section">{t("experts.taskModeSection")}</div>
    <div className="composer-plus-item" data-target={tasks}>
      <IconListChecks size={14} /><span>{t("settings.modePlan")}</span><span className="composer-plus-menu-meta">/plan</span>
    </div>
    <div className="composer-plus-item">
      <IconTarget size={14} /><span>{t("settings.modeGoal")}</span><span className="composer-plus-menu-meta">/goal</span>
    </div>
  </>;
}

function DraftExpert({ profile, zh }: { profile: boolean; zh: boolean }) {
  const { t } = useTranslation();
  return <div className="stable-expert-slot">
    <span className="composer-expert-chip is-removable">
      <ExpertAvatar {...expert} className="composer-expert-chip-avatar" />
      <span className="composer-expert-chip-name">{formatExpertChipName(expert.label)}</span>
      <span className="composer-expert-chip-remove" aria-hidden>{profile && <IconX size={11} />}</span>
    </span>
    {profile && <div className="composer-expert-hover-card is-open">
      <ExpertCardContent {...expert} t={t} status="draft" pluginName="Release Guard"
        pluginId="pi.expert-release-guard" expertId="release-checklist"
        description={zh ? "仅在智能体模式下检查发布准备情况。可同时使用 v1.0.0 和 v1.2.0。"
          : "Agent-only release readiness verifier with coexisting v1.0.0 and v1.2.0."}
        baseModes={{ allowed: ["agent"], preferred: "agent" }} />
    </div>}
  </div>;
}

// Keep the same magnification from the + menu through the profile. The
// taller catalog needs a vertical adjustment, not another zoom in and out.
const shots = [
  { selector: ".composer-shell", y: 0.5, duration: 0 },
  { selector: ".composer-plus-menu", y: 0.43, duration: 320 },
  { selector: ".composer-plus-menu", y: 0.5, duration: 250 },
  { selector: ".composer-left", y: 0.74, duration: 300 },
  { selector: ".composer-expert-hover-card", y: 0.41, duration: 310 },
];

function useExpertCamera(step: number | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const shot = step === undefined ? undefined : shots[step];
  useLayoutEffect(() => {
    const root = ref.current;
    const stage = root?.parentElement;
    if (!root || !stage || !shot) return;
    const subject = root.querySelector<HTMLElement>(shot.selector);
    if (!subject) return;
    const frame = () => {
      const box = root.getBoundingClientRect();
      const target = subject.getBoundingClientRect();
      if (!target.width || !target.height || !box.width) return;
      const previous = box.width / root.offsetWidth;
      const width = target.width / previous;
      const height = target.height / previous;
      const chip = root.querySelector(".composer-expert-chip")?.getBoundingClientRect();
      // Frame the chip along with the profile, including the hover bridge.
      const below = chip ? Math.max(0, chip.bottom - target.bottom) / previous : 0;
      const available = stage.clientHeight - 24;
      // Reserve the tallest menu and enough room for the localized toolbar.
      const scale = Math.min(
        1.08,
        (stage.clientWidth - 24) / Math.max(width, 360),
        available / Math.max(height + below, 252),
      );
      const centerY = Math.max(height * scale / 2 + 12,
        Math.min(stage.clientHeight - (height / 2 + below) * scale - 12, stage.clientHeight * shot.y));
      const x = stage.clientWidth / 2 - scale * ((target.left - box.left) / previous + width / 2);
      const y = centerY - scale * ((target.top - box.top) / previous + height / 2);
      root.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    };
    frame();
    const resize = new ResizeObserver(frame);
    resize.observe(stage);
    resize.observe(subject);
    return () => resize.disconnect();
  }, [shot]);
  return { ref, style: shot ? { transitionDuration: `${shot.duration}ms` } : undefined };
}

export function StableComposerExample({ topic, zh, step }: {
  topic: "tasks" | "experts" | "ptc";
  zh: boolean;
  step: number;
}) {
  const { t } = useTranslation();
  const tasks = topic === "tasks";
  const experts = topic === "experts";
  const ptc = topic === "ptc";
  const camera = useExpertCamera(experts ? step : undefined);
  const plusOpen = tasks ? step === 1 : experts && (step === 1 || step === 2);
  const modeOpen = ptc && step === 1;
  const mode = ptc && step >= 2 ? "ptc" : "agent";
  const prompt = tasks ? (zh ? "帮我安排下个版本的发布步骤。" : "Plan the next release.")
    : experts ? (zh ? "发布之前，帮我核对一下版本清单。" : "Check the release checklist before we ship.")
      : (zh ? "读完三份周报，汇总本周的变化。" : "Read three reports and summarize the changes.");
  return <div className="stable-composer" {...camera}>
    <div className="composer-shell">
      <div className="composer-input-wrap"><div className="composer-input">
        {tasks && step === 2 && <span className="stable-plan"><IconListChecks size={14} />{t("settings.modePlan")}</span>}
        {prompt}
      </div></div>
      <div className="composer-toolbar">
        <div className="composer-left">
          <div className="composer-plus">
            <span className={`icon-btn icon-btn-square ${plusOpen ? "active" : ""}`}><IconPlus size={15} /></span>
            {plusOpen && <div key={step} className="composer-plus-menu is-open">
              {experts && step === 2 ? <Catalog zh={zh} /> : <PlusMenu tasks={tasks} />}
            </div>}
          </div>
          <div className="composer-mode">
            <span className={`icon-btn mode-chip composer-mode-chip ${modeOpen ? "active" : ""}`} data-mode={mode}>
              <span className="composer-mode-chip-face" key={mode}>
                <ModeIcon mode={mode} /><span className="composer-mode-chip-label text-sm">{t(mode === "ptc" ? "settings.modePtc" : "settings.modeAgent")}</span>
              </span>
              <IconChevronDown size={12} />
            </span>
            {modeOpen && <div className="composer-mode-menu is-open">
              <div className="composer-plus-item active"><span className="flex-1">{t("settings.modeAgent")}</span><IconCheck size={13} /></div>
              <div className="composer-plus-item">{t("settings.modePtc")}</div>
            </div>}
          </div>
          <span className="icon-btn mode-chip"><IconShield size={14} /><span className="text-sm">{t("chat.permissionAsk")}</span><IconChevronDown size={12} /></span>
          {experts && step >= 3 && <DraftExpert profile={step === 4} zh={zh} />}
        </div>
        <div className="composer-right">
          {experts && <>GPT-5.4 <IconChevronDown size={12} /></>}
          <span className="stable-send"><IconArrowUp size={16} /></span>
        </div>
      </div>
    </div>
    {ptc && step === 3 && <div className="stable-ptc-tip">{t("settings.modePtcDesc")}</div>}
  </div>;
}
