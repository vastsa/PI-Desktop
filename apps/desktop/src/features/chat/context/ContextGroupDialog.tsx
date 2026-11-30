import { useTranslation } from "react-i18next";
import { Button } from "../../../components/ui";
import { ContextDialog } from "./ContextDialog";
import { ContextRows, type Group } from "./ContextGroup";

/** The overview stays data-only even for contributed groups. Their declared
 * group action is a separate destination, not a replacement for the list. */
export function ContextGroupDialog({ group, sessionTitle, onClose }: {
  group?: Group; sessionTitle: string; onClose: () => void;
}) {
  const { t } = useTranslation();
  const total = group?.total ?? group?.rows.length ?? 0;
  return <ContextDialog title={group?.title ?? t("chat.contextCard.title")} onClose={onClose}
    subtitle={<>{group?.icon}<span dir="auto">{group?.source || sessionTitle}</span>{group && <span> · {group.rows.length}{group.rows.length < total && ` / ${total}`}</span>}</>}
    footer={group?.action && <Button type="button" variant="secondary" size="sm" disabled={group.busy} onClick={group.action.run}>{group.action.label}</Button>}>
    {group?.summary && <div className="session-context-dialog-summary">{group.summary}</div>}
    {group ? <><ul className="session-context-full-list"><ContextRows full rows={group.rows} busy={group.busy} /></ul>
      {group.rows.length < total && <p className="session-context-note">{t("chat.contextCard.partial")}</p>}</>
      : <p className="session-context-note" role="status">{t("chat.contextCard.unavailable")}</p>}
  </ContextDialog>;
}
