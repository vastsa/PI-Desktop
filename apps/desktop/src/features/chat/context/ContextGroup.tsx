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
  meta?: ReactNode;
  onSelect?: () => void;
};
export type Group = {
  id: string;
  title: string;
  icon: ReactNode;
  rows: ContextRow[];
  total?: number;
  previewCount?: number;
  onMore: () => void;
  /** Replaces the counted "All N" label when More opens a destination of its own. */
  moreLabel?: string;
  source?: string;
  busy?: boolean;
};

/** Both preview and full list use exactly the same row actions and semantics. */
export function ContextRows({ rows, busy, full }: { rows: readonly ContextRow[]; busy?: boolean; full?: boolean }) {
  return <>{rows.map(row => {
    const detail = (full && row.description) || row.detail;
    const content = <><span className="session-context-text"><span dir="auto">{row.title}</span>
      {detail && <small dir="auto">{detail}</small>}</span>
      {row.meta && <span className="session-context-meta">{row.meta}</span>}</>;
    return <li key={row.id}>{row.onSelect
      ? <Button variant="ghost" type="button" className="session-context-row" title={row.hint} disabled={busy} onClick={row.onSelect}>{content}</Button>
      : <div className="session-context-row" title={row.hint}>{content}</div>}</li>;
  })}</>;
}

/** The disclosure title every card group shares; `aside` holds its trailing control. */
export function ContextGroupFrame({ title, icon, aside, className, children }: {
  title: string;
  icon: ReactNode;
  aside?: ReactNode;
  className?: string;
  children: (bodyId: string, expanded: boolean) => ReactNode;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(true);
  return <section className={`session-context-group${className ? ` ${className}` : ""}`} aria-labelledby={`${id}-title`}>
    <header className="session-context-group-head">
      <h3><Button type="button" variant="ghost" className="session-context-disclose" aria-expanded={expanded}
        aria-controls={id} onClick={() => setExpanded(value => !value)}>
        <IconChevronRight className="session-context-caret" size={12} aria-hidden />
        <span className="session-context-icon" aria-hidden>{icon}</span>
        <span id={`${id}-title`} dir="auto">{title}</span>
      </Button></h3>
      {aside}
    </header>
    {children(id, expanded)}
  </section>;
}

export function ContextGroup({ group }: { group: Group }) {
  const { t } = useTranslation();
  const { rows, title, previewCount = 3, total = rows.length } = group;
  return <ContextGroupFrame title={title} icon={group.icon} aside={
    <Button type="button" variant="ghost" className="session-context-more" disabled={group.busy}
      title={t("chat.contextCard.openGroup", { group: title })} onClick={group.onMore}>
      {group.moreLabel ?? t("chat.contextCard.all", { count: total })}<IconArrowUpRight size={11} aria-hidden />
    </Button>
  }>
    {(id, expanded) => <ul id={id} className="session-context-preview" hidden={!expanded}>
      {expanded && <ContextRows busy={group.busy} rows={rows.slice(0, previewCount)} />}
    </ul>}
  </ContextGroupFrame>;
}
