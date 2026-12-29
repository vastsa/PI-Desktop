import { useContext, useId } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { IconChevronRight, IconCode } from "../../../components/icons";
import { ReviewChangeCard } from "../../../components/ReviewChangeCard";
import { Button } from "../../../components/ui";
import type { AssistantActivityItem } from "../../../lib/assistant-turns";
import { activityBucketPhrase, activityLabelBuckets } from "../../../lib/activity-group-label";
import { scriptActionBuckets } from "../../../lib/transcript-activity-summary";
import { scriptCallStatus, scriptSummary } from "../../../lib/script-activity";
import { getToolSummaryValue } from "../../../lib/tool-display";
import { envelopeTextOf } from "../../../lib/tool-presentation";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { reviewChangeFromMessage } from "../../../lib/workspace-review";
import { useAppStore } from "../../../stores/app-store";
import { DisclosureScope, disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { ToolRow } from "./ToolRow";

function Effects({ calls, running }: { calls: readonly UiMessage[]; running: boolean }) {
  const { t } = useTranslation();
  const { files, failed, denied, uncertain } = scriptSummary(calls, running);
  if (!files && !failed && !denied && !uncertain) return null;
  return <span className="script-effects">
    {files > 0 && <span>{t("chat.ptcFiles", { count: files })}</span>}
    {failed > 0 && <span className="script-warning">{t("chat.processFailed")}: {failed}</span>}
    {denied > 0 && <span className="script-warning">{t("chat.toolDenied")}: {denied}</span>}
    {uncertain && <span className="script-warning">{t("chat.ptcUncertain")}</span>}
  </span>;
}

export function FoldedScriptEffects({ items }: { items: readonly AssistantActivityItem[] }) {
  const scripts = items.filter(item => item.kind === "tool" && item.nested?.length);
  if (!scripts.length) return null;
  return <Effects calls={scripts.flatMap(item => item.kind === "tool" ? item.nested ?? [] : [])}
    running={scripts.some(item => item.message.toolStatus === "running")} />;
}

export function ScriptActivityRow({ message, calls = [], onUserInteraction }: {
  message: UiMessage;
  calls?: readonly UiMessage[];
  onUserInteraction: () => void;
}) {
  const { t } = useTranslation();
  const search = useContext(TranscriptSearchContext);
  const reveal = search && (message.id === search.messageId || calls.some(call => call.id === search.messageId));
  const disclosure = useAutomaticDisclosure(false, reveal ? search.requestId : undefined, disclosureKey("script", message.id));
  const detailsId = useId();
  const running = message.toolStatus === "running";
  const waiting = useAppStore(state => running && !!state.activeSessionId &&
    state.pendingPermissions[state.activeSessionId]?.some(request =>
      (!request.turnId || !message.turnId || request.turnId === message.turnId) &&
      ((message.toolCallId && request.nestedParentToolCallId === message.toolCallId) ||
        calls.some(call => call.toolCallId === request.toolCallId))));
  const args = message.toolArgs;
  const code = args && typeof args === "object" && "code" in args && typeof args.code === "string" ? args.code : undefined;
  const outcome = scriptCallStatus(message);
  const actions = activityLabelBuckets(scriptActionBuckets(calls));
  const phrase = activityBucketPhrase(actions.named, actions.hidden, t);
  const status = waiting ? "planHistory.pending" : running ? "chat.processRunning"
    : outcome === "stopped" ? "chat.processStopped" : outcome === "error" ? "chat.processFailed"
    : outcome === "denied" ? "chat.toolDenied" : outcome === "success" ? "chat.processCompleted" : "chat.processUnsettled";
  const output = disclosure.open && !running ? envelopeTextOf(message) ?? message.content : null;
  return <div className="script-activity" data-message-id={message.id}>
    <Button type="button" variant="ghost" size="sm" className="script-heading" ref={disclosure.titleRef}
      aria-expanded={disclosure.open} aria-controls={detailsId} title={t("chat.ptcDetails")}
      onClick={() => { onUserInteraction(); disclosure.toggle(); }}>
      <IconCode size={15} /><span>{t("chat.ptcScript")}</span>
      {phrase && <span className="tool-activity-label">{phrase}</span>}
      <span aria-live="polite" className={waiting || message.isError ? "script-warning" : undefined}>{t(status)}</span>
      <span>{t("chat.processTools", { count: calls.length })}</span>
      <Effects calls={calls} running={running} />
      <IconChevronRight size={12} />
    </Button>
    {running && !disclosure.open && calls.slice(-3).map(call => <div className="script-preview" key={call.id}>
      <span aria-hidden>{scriptCallStatus(call) === "success" ? "✓" : call.toolStatus === "running" ? "…" : "!"}</span>
      {call.toolName} {call.toolName === "Write" || call.toolName === "Edit" || call.toolName === "Read"
        ? getToolSummaryValue(call.toolName, call.toolArgs) : null}
    </div>)}
    <div id={detailsId} ref={disclosure.bodyRef} hidden={!disclosure.open} {...disclosure.bodyEvents}>
      {disclosure.open && <DisclosureScope disclosure={disclosure}>
        {code && <pre><code>{code}</code></pre>}
        {calls.map(call => reviewChangeFromMessage(call)
          ? <ReviewChangeCard key={call.id} message={call} asToolRow />
          : <ToolRow key={call.id} message={scriptCallStatus(call) === "denied" ? { ...call, toolStatus: "denied" } : call}
              imagesInTurn onUserInteraction={onUserInteraction} />)}
        {output && <pre>{output}</pre>}
      </DisclosureScope>}
    </div>
  </div>;
}
