import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ContextMenu } from "../components/ContextMenu";
import { HomeMascotLogo } from "../components/HomeMascotLogo";
import { Markdown } from "../components/Markdown";
import { SessionRenameDialog } from "../components/SessionRenameDialog";
import { SidebarPrimaryNav } from "../components/SidebarNavigation";
import { SidebarBody, SidebarSessionRow } from "../components/SidebarSessionRow";
import { ToastCard } from "../components/Toast";
import { Button, SettingsToggle, TooltipButton } from "../components/ui";
import { IconArrowUp, IconPlus } from "../components/icons";
import { ReviewHistoryToolbar } from "../components/workpanel/ReviewHistoryToolbar";
import { ComposerInput } from "../features/chat/composer/ComposerInput";
import { MessageRow } from "../features/chat/transcript/MessageRow";
import { ToolRow } from "../features/chat/transcript/ToolRow";
import { SettingsCard, SettingsRow } from "../features/settings/primitives";
import type { Scene } from "./catalog";

const noop = () => undefined;
const createdAt = "2025-01-01T12:00:00Z";
const code = "```ts\nconst accent = '#5b8def';\nexport const palette = { accent };\n```";
const markdown = "## Color palette\n\nUse **accent** for the primary action and `muted` for captions.\n\n> Keep labels legible.\n\n- Check contrast\n- Review spacing\n\n" + code;

function ComposerSample({ disabled }: { disabled: boolean }) {
  const inputRef = useRef<HTMLDivElement>(null);
  return <div className={`composer-shell${disabled ? " is-gated" : ""}`}>
    <ComposerInput inputRef={inputRef} value="" placeholderText="Ask about the palette" placeholderKey="preview"
      inputBlocked={disabled} pasting={false} enterToSend runActive={false}
      composerAc={{ open: false, mode: null, items: [], hasItems: false, highlight: 0,
        setHighlight: noop, truncated: false, noWorkspace: false, close: noop }}
      onCopy={noop} onPaste={noop} onAcceptCompletion={noop} onSubmit={noop} onInsertNewline={noop}
      onInput={noop} onHistoryNavigate={() => false} onCompositionStart={noop} onCompositionEnd={noop}
      onSettledInput={noop} onFocus={noop} onBlur={noop} />
    <div className="composer-toolbar">
      <div className="composer-left"><TooltipButton className="icon-btn" tooltip="Add"><IconPlus size={16} /></TooltipButton></div>
      <div className="composer-right"><TooltipButton className="send-btn" disabled={disabled} tooltip="Send"><IconArrowUp size={16} /></TooltipButton></div>
    </div>
  </div>;
}

export function Scenes({ scene, states }: { scene: Scene; states: string[] }) {
  const { t } = useTranslation();
  const has = (state: string) => states.includes(state);
  const disabled = has("disabled");
  const composer = <ComposerSample disabled={disabled} />;
  const status = has("running") ? "running" : has("error") ? "error" : has("denied") ? "denied" : "success";
  const output = status === "error" ? "One contrast check failed" : "All checks passed";
  const tool = <ToolRow message={{ id: "sample-tool", createdAt, role: "tool", toolName: "bash",
    content: output, toolArgs: { command: "npm test" }, toolStatus: status,
    toolResult: { details: { stdout: output }, content: [{ type: "text", text: output }] } }} />;
  switch (scene) {
    case "sidebar":
      return <aside className="sidebar sidebar-surface" style={{ width: "min(100%, 300px)", height: "100%" }}>
        <SidebarPrimaryNav onNewTask={noop} />
        <SidebarBody onScroll={noop} actions={{ beginSessionDrag: noop, endSessionDrag: noop, select: noop,
          contextMenu: noop, toggleMenu: noop, scheduleSessionPrefetch: noop, cancelSessionPrefetch: noop,
          prefetchSession: async () => undefined, showSessionHoverCard: noop, scheduleSessionHoverCardHide: noop }}>
          {["Review the palette", "Typography notes", "Component library"].map((title, index) =>
            <SidebarSessionRow key={title} id={`sample-${index}`} title={title} active={!index && has("active")}
              selected={!index && has("selected")} dragging={false} draggable={false} deleting={false}
              pinned={!index && has("pinned")} archived={!index && has("archived")} temporary={false}
              recentProject={false} native={false} remote={false} status={!index && has("running") ? "running" : null}
              menuOpen={false} hovered={!index && has("hover")} creator={false} />)}
        </SidebarBody>
      </aside>;
    case "home":
      return <><div className="empty-hero"><div className="empty-hero-icon"><HomeMascotLogo /></div><h1>What should we build?</h1></div>{composer}</>;
    case "markdown":
    case "code":
      return <div className="prose-chat"><Markdown source={scene === "code" ? code : markdown} renderDiagrams={false} renderEmbeds={false} /></div>;
    case "settings":
      return <>
        <SettingsCard title={t("settings.appearance")}>
          <SettingsRow title={t("panel.review.syntaxHighlighting")}><SettingsToggle label={t("panel.review.syntaxHighlighting")} checked={has("checked")} disabled={disabled} onChange={noop} /></SettingsRow>
          <SettingsRow title={t("settings.theme")}><Button variant="primary" disabled={disabled}>{t("settings.save")}</Button></SettingsRow>
        </SettingsCard>
        <div className="toast-viewport"><ToastCard item={{ id: 1, message: t("settings.sklm.preview"), duration: 0, sound: false, variant: has("error") ? "error" : "success" }} /></div>
      </>;
    case "workspace":
      return <aside className="work-panel" style={{ width: "100%", height: "100%" }}><div className="work-panel-main">
        <div className="review-tab review-history"><ReviewHistoryToolbar history={false} onHistory={noop} count={1} additions={3} deletions={1}
          context={3} onContext={noop} wrap onWrap={noop} highlightCode onHighlight={noop} />
          <div className="prose-chat"><Markdown source={code} renderEmbeds={false} /></div>
        </div>
      </div></aside>;
    case "dialog":
      return <SessionRenameDialog session={{ id: "sample", title: "Review the palette" }} onClose={noop} onError={noop} onSave={async () => undefined} />;
    case "menu":
      return <ContextMenu onClose={noop} state={{ point: { x: 32, y: 32 }, selection: "", items: [
        { id: "pin", label: t("nav.pinTask"), checked: has("checked"), disabled },
        { id: "rename", label: t("nav.renameTask") }, { id: "delete", label: t("nav.deleteTask"), danger: true, separatorBefore: true },
      ] }} />;
    case "tools": return tool;
    case "composer": return composer;
    case "chat": return <>
      <MessageRow message={{ id: "sample-user", createdAt, role: "user", content: "Can you check the color palette?" }} isRunning={false} />
      {tool}
      <MessageRow message={{ id: "sample-answer", createdAt, role: "assistant", content: "I checked the **primary** and `muted` colors. Here are the results." }} isRunning={false} />
      {composer}
    </>;
  }
}
