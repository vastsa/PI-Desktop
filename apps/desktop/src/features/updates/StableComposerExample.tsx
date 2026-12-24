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
      {profile && <span className="composer-expert-chip-remove"><IconX size={11} /></span>}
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

// Only the expert story crosses surfaces. Measure the actual translated
// controls, not a guessed offset, and keep eight pixels around the subject.
const shots: Record<string, { selector: string; scale: number; duration: number; x?: number; y?: number }> = {
  wide: { selector: ".composer-shell", scale: 0.71, duration: 0 },
  approach: { selector: ".composer-left", scale: 1.28, x: 0.44, y: 0.8, duration: 910 },
  menu: { selector: ".composer-plus-menu", scale: 1.26, y: 0.44, duration: 840 },
  catalog: { selector: ".composer-plus-menu", scale: 1.1, duration: 700 },
  toolbar: { selector: ".composer-left", scale: 1.24, y: 0.74, duration: 850 },
  profile: { selector: ".composer-expert-hover-card", scale: 1.23, y: 0.41, duration: 910 },
};

// Keep the previous framing while the menu opens or a selection lands.
const sequence = [
  shots.wide, shots.approach, shots.approach, shots.menu, shots.menu,
  shots.catalog, shots.catalog, shots.toolbar, shots.profile,
];

function useExpertCamera(step: number | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const shot = step === undefined ? undefined : sequence[step];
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
      // In compact windows reserve enough space below the card for its chip.
      const maxHeight = stage.clientHeight - (shot === shots.profile ? 54 : 16);
      const scale = Math.min(shot.scale, (stage.clientWidth - 16) / width, maxHeight / height);
      const anchor = (size: number, extent: number, fraction = 0.5) =>
        Math.max(extent / 2 + 8, Math.min(size - extent / 2 - 8, size * fraction));
      const x = anchor(stage.clientWidth, width * scale, shot.x) - scale * ((target.left - box.left) / previous + width / 2);
      const y = anchor(stage.clientHeight, height * scale, shot.y) - scale * ((target.top - box.top) / previous + height / 2);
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
  const plusOpen = tasks ? step === 1 : experts && step >= 2 && step < 6;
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
            {plusOpen && <div className="composer-plus-menu is-open">
              {step >= 4 ? <Catalog zh={zh} /> : <PlusMenu tasks={tasks} />}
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
          {experts && step >= 6 && <DraftExpert profile={step === 8} zh={zh} />}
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
