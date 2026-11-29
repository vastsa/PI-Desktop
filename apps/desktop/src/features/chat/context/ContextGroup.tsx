import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowUpRight, IconChevronRight } from "../../../components/icons";
import { Button } from "../../../components/ui";

export type ContextRow = {
  id: string;
  title: string;
  detail?: string;
  description?: string;
  hint?: string;
  shortHash?: string;
  meta?: ReactNode;
  onSelect?: () => void;
};
export type Group = {
  id: string;
  title: string;
  icon: ReactNode;
  rows: ContextRow[];
  total?: number;
  hasMore?: boolean;
  previewCount?: number;
  onMore: () => void;
  source?: string;
  action?: { label: string; run: () => void };
  summary?: ReactNode;
  busy?: boolean;
};

/** Both preview and full list use exactly the same row actions and semantics. */
export function ContextRows({ rows, busy, full }: { rows: readonly ContextRow[]; busy?: boolean; full?: boolean }) {
  return <>{rows.map(row => {
    const detail = (full && row.description) || row.detail;
    const content = row.shortHash ? <><code>{row.shortHash}</code><span className="session-context-subject" dir="auto">{row.title}</span></> :
      <><span className="session-context-text"><span dir="auto">{row.title}</span>
      {detail && <small dir="auto">{detail}</small>}</span>
      {row.meta && <span className="session-context-meta">{row.meta}</span>}</>;
    return <li key={row.id} className={row.shortHash ? "session-context-revision" : undefined}>{row.onSelect
      ? <Button variant="ghost" type="button" className="session-context-row" title={row.hint} disabled={busy} onClick={row.onSelect}>{content}</Button>
      : <div className="session-context-row" title={row.hint}>{content}</div>}</li>;
  })}</>;
}

export function ContextGroup({ group }: { group: Group }) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(true);
  const { rows, title, previewCount = 3, total = rows.length } = group;
  return <section className="session-context-group" aria-labelledby={`${id}-title`}>
    <header className="session-context-group-head">
      <h3><Button type="button" variant="ghost" className="session-context-disclose" aria-expanded={expanded}
        aria-controls={id} onClick={() => setExpanded(value => !value)}>
        <IconChevronRight className="session-context-caret" size={12} aria-hidden />
        <span className="session-context-icon" aria-hidden>{group.icon}</span>
        <span id={`${id}-title`} dir="auto">{title}</span>
      </Button></h3>
      <Button type="button" variant="ghost" className="session-context-more" disabled={group.busy}
        title={t("chat.contextCard.openGroup", { group: title })} onClick={group.onMore}>
        {group.hasMore ? t("chat.contextCard.more") : t("chat.contextCard.all", { count: total })}<IconArrowUpRight size={11} aria-hidden />
      </Button>
    </header>
    <ul id={id} className="session-context-preview" hidden={!expanded}>
      {expanded && <ContextRows busy={group.busy} rows={rows.slice(0, previewCount)} />}
    </ul>
  </section>;
}
