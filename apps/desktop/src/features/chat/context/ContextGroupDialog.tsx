import { useTranslation } from "react-i18next";
import { ContextDialog } from "./ContextDialog";
import { ContextRows, type Group } from "./ContextGroup";

/** The overview of a contributed group without a declared action: data only. */
export function ContextGroupDialog({ group, sessionTitle, onClose }: {
  group?: Group; sessionTitle: string; onClose: () => void;
}) {
  const { t } = useTranslation();
  const total = group?.total ?? group?.rows.length ?? 0;
  return <ContextDialog title={group?.title ?? t("chat.contextCard.title")} onClose={onClose}
    subtitle={<>{group?.icon}<span dir="auto">{group?.source || sessionTitle}</span>{group && <span> · {group.rows.length}{group.rows.length < total && ` / ${total}`}</span>}</>}>
    {group ? <><ul className="session-context-full-list"><ContextRows full rows={group.rows} busy={group.busy} /></ul>
      {group.rows.length < total && <p className="session-context-note">{t("chat.contextCard.partial")}</p>}</>
      : <p className="session-context-note" role="status">{t("chat.contextCard.unavailable")}</p>}
  </ContextDialog>;
}
