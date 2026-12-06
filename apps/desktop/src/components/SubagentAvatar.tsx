import type { SubagentOutcome } from "../lib/subagent-topology";
import { IconBot, IconCheck, IconCircleAlert, IconStop } from "./icons";
import "../styles/subagent-avatar.css";

/** `creating`: the Task call is still spawning its delegate (no handle yet). */
export type SubagentAvatarStatus = SubagentOutcome | "creating";

function StatusBadge({ status }: { status: SubagentAvatarStatus }) {
  switch (status) {
    case "running":
    case "creating":
      return null;
    case "completed":
      return <span className="subagent-avatar-badge"><IconCheck size={8} /></span>;
    case "aborted":
    case "stopped":
      return <span className="subagent-avatar-badge"><IconStop size={7} /></span>;
    default:
      return <span className="subagent-avatar-badge"><IconCircleAlert size={8} /></span>;
  }
}

/**
 * A delegate's face. The ring and badge are the status: a turning ring while
 * it works, a dashed pulse while it is created, a check when it completed and
 * an alert in the error tone when it failed. Decorative; callers name the
 * status in text.
 */
export function SubagentAvatar({ status, size = "md" }: { status: SubagentAvatarStatus; size?: "sm" | "md" }) {
  return (
    <span className="subagent-avatar" data-status={status} data-size={size} aria-hidden>
      <IconBot size={size === "sm" ? 13 : 15} />
      <StatusBadge status={status} />
    </span>
  );
}
