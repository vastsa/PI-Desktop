import type { ReactNode } from "react";
import { BrandLogo } from "../../components/BrandLogo";
import {
  IconBot,
  IconBranch,
  IconChat,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconCode,
  IconFolderOpen,
  IconGlobe,
  IconDownload,
  IconFileText,
  IconMonitor,
  IconSmartphone,
  IconSquare,
  IconTarget,
} from "../../components/icons";
import { ModeIcon } from "../chat/composer/ComposerModeIcon";
import "../../styles/stable-workflow-examples.css";

export type StableWorkflowExampleKind =
  | "mobile"
  | "files"
  | "pick"
  | "model"
  | "context"
  | "schedule";

/**
 * Example copy is fixed per preview, so it lives beside the markup instead of
 * reusing the app's i18n catalog: the examples are illustrations, not product
 * strings a translator should maintain.
 */
const COPY = {
  en: {
    example: "Example",
    desktop: "Desktop",
    webui: "WebUI",
    dailyReport: "Daily report",
    updateReady: "Today’s update is ready.",
    openItemsOnly: "Show only open items.",
    sessionArtifacts: "Session artifacts",
    turnOne: "Turn 1",
    turnTwo: "Turn 2",
    artifactName: "report.pdf",
    artifactSizeOld: "184 KB",
    artifactSizeNew: "206 KB",
    saveAs: "Save as",
    pickedUrl: "example.com",
    studioBrand: "Studio.",
    viewWork: "View work",
    composerPlaceholder: "Message…",
    selectionFile: "selection.html",
    roundCorners: "Round the corners of this button",
    organizingFiles: "Organizing project files",
    currentRequest: "Current request",
    nextRequest: "Next request",
    modelPrefix: "Model ",
    agent: "Agent",
    modelSwitchQueued: "Queued",
    modelSwitchQueuedHint:
      "Applies to the next model request. The current request and its retries keep their model.",
    branchName: "main",
    commits: "Commits",
    changes: "Changes",
    changedFile: "Navigation.tsx",
    addedLines: "+24",
    removedLines: "−6",
    subagents: "Subagents",
    checkNavigation: "Check navigation",
    daily: "Daily",
    conversation: "Conversation",
    reuseConversation: "Reuse one conversation",
    targetConversation: "Target conversation",
    auto: "Auto",
  },
  zh: {
    example: "示例",
    desktop: "Desktop",
    webui: "WebUI",
    dailyReport: "项目日报",
    updateReady: "已整理今天的进度。",
    openItemsOnly: "只列出还没完成的事项。",
    sessionArtifacts: "会话产物",
    turnOne: "第 1 轮",
    turnTwo: "第 2 轮",
    artifactName: "report.pdf",
    artifactSizeOld: "184 KB",
    artifactSizeNew: "206 KB",
    saveAs: "另存为",
    pickedUrl: "example.com",
    studioBrand: "Studio.",
    viewWork: "查看作品",
    composerPlaceholder: "输入消息…",
    selectionFile: "界面选择.html",
    roundCorners: "把按钮改成圆角",
    organizingFiles: "正在整理项目文件",
    currentRequest: "当前请求",
    nextRequest: "下一次请求",
    modelPrefix: "模型 ",
    agent: "Agent",
    modelSwitchQueued: "已排队",
    modelSwitchQueuedHint:
      "将在下一次模型请求生效。当前请求及其重试继续使用原模型。",
    branchName: "main",
    commits: "提交历史",
    changes: "会话改动",
    changedFile: "Navigation.tsx",
    addedLines: "+24",
    removedLines: "−6",
    subagents: "子代理",
    checkNavigation: "检查导航",
    daily: "每天",
    conversation: "对话",
    reuseConversation: "复用同一会话",
    targetConversation: "目标会话",
    auto: "自动",
  },
} as const;

type Tone = "rule" | "faint" | "bar";

function Gap() {
  return <span className="stable-workflow-gap" />;
}

function Proof({ children }: { children: ReactNode }) {
  return <strong className="stable-workflow-proof proof">{children}</strong>;
}

function Line({
  children,
  on = false,
  tone,
}: {
  children: ReactNode;
  on?: boolean;
  tone?: Tone;
}) {
  const classes = ["stable-workflow-line", tone ? `is-${tone}` : "", on ? "is-chosen" : ""]
    .filter(Boolean)
    .join(" ");
  return <div className={classes}>{children}</div>;
}

function Box({ children, className }: { children: ReactNode; className?: string }) {
  const classes = ["stable-workflow-box", className].filter(Boolean).join(" ");
  return <div className={classes}>{children}</div>;
}

function MobileView({ c, engaged, done }: ViewProps) {
  return (
    <div className="stable-workflow-pair">
      <Box>
        <Line>
          <IconMonitor />
          {c.desktop}
        </Line>
        <Line tone="rule">{c.dailyReport}</Line>
        <p>{c.updateReady}</p>
      </Box>
      <IconChevronRight className="stable-workflow-pair-arrow" aria-hidden />
      <Box className={`stable-workflow-phone${engaged ? " is-lit" : ""}`}>
        <Line>
          <IconSmartphone />
          {c.webui}
        </Line>
        <Line tone="rule">{c.dailyReport}</Line>
        <p>{c.updateReady}</p>
        {done ? (
          <p className="is-chosen">
            <Proof>{c.openItemsOnly}</Proof>
          </p>
        ) : null}
      </Box>
    </div>
  );
}

function FilesView({ c, engaged, done }: ViewProps) {
  return (
    <Box>
      <Line tone="rule">
        <IconFolderOpen />
        {c.sessionArtifacts}
        <Gap />
        <IconClock />
      </Line>
      {[2, 1].map((turn) => (
        <section className="stable-workflow-turn" key={turn}>
          <Line tone="faint">
            {turn === 1 ? <Proof>{c.turnOne}</Proof> : c.turnTwo}
            <Gap />
            {turn === 1 ? "09:14" : "09:32"}
          </Line>
          <Line on={engaged && turn === 1}>
            <IconFileText />
            {c.artifactName}
            <Gap />
            {turn === 1 && done ? (
              <>
                <IconDownload />
                {c.saveAs}
              </>
            ) : turn === 1 ? (
              c.artifactSizeOld
            ) : (
              c.artifactSizeNew
            )}
          </Line>
        </section>
      ))}
    </Box>
  );
}

function PickView({ c, mid, engaged, done }: ViewProps) {
  return (
    <>
      <Box>
        <Line tone="rule">
          <IconGlobe />
          {c.pickedUrl}
          <Gap />
          <span className="stable-workflow-chip">
            <IconTarget />
          </span>
        </Line>
        <div className="stable-workflow-site">
          <b>{c.studioBrand}</b>
          <Gap />
          <span className={engaged ? "is-picked" : undefined}>{c.viewWork}</span>
          {mid ? <IconTarget className="stable-workflow-pointer" aria-hidden /> : null}
        </div>
      </Box>
      <Box>
        <Line>
          {done ? (
            <span className="stable-workflow-chip">
              <IconCode />
              <Proof>{c.selectionFile}</Proof>
            </span>
          ) : (
            c.composerPlaceholder
          )}
        </Line>
        {done ? <Line>{c.roundCorners}</Line> : null}
      </Box>
    </>
  );
}

function ModelView({ c, mid, engaged, done }: ViewProps) {
  return (
    <Box>
      <Line tone="rule">
        <IconBot />
        {c.organizingFiles}
        <Gap />
        <IconSquare />
      </Line>
      <Line>
        <IconCheck />
        {c.currentRequest}
        <Gap />
        {c.modelPrefix}A
      </Line>
      <Line on={done}>
        <IconChevronRight />
        {c.nextRequest}
        <Gap />
        {done ? (
          <Proof>{c.modelPrefix}B</Proof>
        ) : (
          "…"
        )}
      </Line>
      <Line tone="bar">
        <ModeIcon mode="agent" />
        {c.agent}
        <Gap />
        {mid ? (
          <span
            role="status"
            className="stable-workflow-queued"
            title={c.modelSwitchQueuedHint}
          >
            {c.modelSwitchQueued}
          </span>
        ) : null}
        <span className="stable-workflow-chip">
          {c.modelPrefix}
          {engaged ? "B" : "A"}
          <IconChevronDown />
        </span>
      </Line>
    </Box>
  );
}

function ContextView({ c, mid, done }: ViewProps) {
  return (
    <Box>
      <Line tone="rule">
        <IconBranch />
        {c.branchName}
        <Gap />
        <IconClock />
        {c.commits}
      </Line>
      <Line tone="faint">{c.changes}</Line>
      <Line on={mid}>
        <IconCode />
        {c.changedFile}
        <Gap />
        <span className="stable-workflow-green">{c.addedLines}</span>
        {c.removedLines}
      </Line>
      <Line tone="faint">{c.subagents}</Line>
      <Line on={done}>
        <IconBot />
        <Proof>{c.checkNavigation}</Proof>
        <Gap />
        {done ? <IconCheck /> : <IconClock />}
        <IconChevronRight />
      </Line>
    </Box>
  );
}

function ScheduleView({ c, mid, done }: ViewProps) {
  return (
    <Box>
      <Line tone="rule">
        <IconClock />
        {c.dailyReport}
        <Gap />
        {c.daily} 09:00
      </Line>
      <Line>
        {c.conversation}
        <Gap />
        {c.reuseConversation}
        <IconChevronDown />
      </Line>
      <Line tone="faint">{c.targetConversation}</Line>
      <Line on={done}>
        <IconChat />
        {done ? <Proof>{c.dailyReport}</Proof> : c.auto}
        <Gap />
        <IconChevronDown />
      </Line>
      {mid ? (
        <Line on>
          <IconChat />
          {c.dailyReport}
          <Gap />
          <IconCheck />
        </Line>
      ) : null}
    </Box>
  );
}

type Copy = (typeof COPY)["en"] | (typeof COPY)["zh"];

type ViewProps = {
  c: Copy;
  mid: boolean;
  engaged: boolean;
  done: boolean;
};

const VIEWS: Record<StableWorkflowExampleKind, (props: ViewProps) => ReactNode> = {
  mobile: MobileView,
  files: FilesView,
  pick: PickView,
  model: ModelView,
  context: ContextView,
  schedule: ScheduleView,
};

/**
 * Fixed-view previews for the six release-note cards whose story fits one
 * frame. `step` is supplied by the stage: 0 is the starting state, 1 the
 * intermediate state where a card has one, and 2 the final (and
 * reduced-motion) state. Muted cards render `step = 2`.
 */
export function StableWorkflowExamples({
  kind,
  zh,
  step,
}: {
  kind: StableWorkflowExampleKind;
  zh: boolean;
  step: number;
}) {
  const c = zh ? COPY.zh : COPY.en;
  const stage = step >= 2 ? 2 : step >= 1 ? 1 : 0;
  const View = VIEWS[kind];

  return (
    <div className="stable-workflow" data-kind={kind} data-step={stage}>
      <div className="stable-workflow-branding">
        {typeof document !== "undefined" && <BrandLogo size={19} />}
        {"PI-Desktop "}
        <span className="stable-workflow-version">0.24.0 – 0.25.2</span>
        <Gap />
        {c.example}
      </div>
      <View c={c} mid={stage === 1} engaged={stage > 0} done={stage === 2} />
    </div>
  );
}
