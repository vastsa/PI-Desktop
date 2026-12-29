import { useTranslation } from "react-i18next";
import type { SubagentOutcome } from "../../../lib/subagent-topology";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { useLiveSubagentRun } from "../subagents/live-subagents-store";

/** A delivery warning can change without any change to the execution status. */
export function SubagentIssueNotice({ delegationId, outcome }: {
  delegationId: string;
  outcome: SubagentOutcome | null;
}) {
  const { t } = useTranslation();
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((state) => paneSessionId || state.activeSessionId);
  const run = useLiveSubagentRun(sessionId, delegationId);
  const issue = run?.issue;
  if (!issue || (issue === "outcome_unconfirmed" && outcome !== "unconfirmed")) return null;
  return <span className="subagent-issue-notice" role="status">
    {t(`chat.subagentIssue.${issue}`)}
    {run?.deliveryErrorCode ? <> <code>{run.deliveryErrorCode}</code></> : null}
  </span>;
}
