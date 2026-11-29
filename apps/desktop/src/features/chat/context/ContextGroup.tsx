import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowUpRight, IconChevronDown, IconChevronUp } from "../../../components/icons";
import { Button } from "../../../components/ui";

type Row = {
  id: string;
  title: string;
  detail?: string;
  hint?: string;
  meta?: ReactNode;
  onSelect?: () => void;
};

export type Group = {
  id: string;
  title: string;
  icon: ReactNode;
  rows: Row[];
  previewCount?: number;
  total?: number;
  truncated?: boolean;
  onAction?: () => void;
  busy?: boolean;
};

export function ContextGroup({ group, onNavigate }: { group: Group; onNavigate: (action: () => void) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const { rows, title, onAction, previewCount = 3, total = rows.length } = group;
  const all = t("chat.contextCard.all", { count: total });
  const canExpand = rows.length > previewCount;
  const visible = expanded && !onAction ? rows : rows.slice(0, previewCount);
  return <section className="session-context-group" aria-labelledby={`${id}-title`}>
    <header className="session-context-group-head">
      <span className="session-context-icon" aria-hidden>{group.icon}</span>
      <h3 id={`${id}-title`}>{title}</h3>
      {onAction ? <Button type="button" variant="ghost" className="session-context-disclose" disabled={group.busy}
        title={t("chat.contextCard.openGroup", { group: title })} onClick={() => onNavigate(onAction)}>
        {all}<IconArrowUpRight size={10} />
      </Button> : canExpand ? <Button type="button" variant="ghost" className="session-context-disclose" aria-expanded={expanded}
        aria-controls={id} onClick={() => setExpanded(!expanded)}>
        {expanded ? <>{t("chat.contextCard.preview")} · {total}<IconChevronUp size={10} /></> : <>{all}<IconChevronDown size={10} /></>}
      </Button> : <span className="session-context-count">{all}</span>}
    </header>
    <ul id={id}>
      {visible.map(row => {
        const content = <><span className="session-context-text"><span dir="auto">{row.title}</span>
          {row.detail && <small dir="auto">{row.detail}</small>}</span>{row.meta && <span className="session-context-meta">{row.meta}</span>}</>;
        return <li key={row.id}>{row.onSelect ? <Button variant="ghost" type="button" className="session-context-row"
          title={row.hint || undefined} disabled={group.busy} onClick={() => row.onSelect && onNavigate(row.onSelect)}>{content}</Button>
          : <div className="session-context-row" title={row.hint}>{content}</div>}</li>;
      })}
    </ul>
    {expanded && group.truncated && <p className="session-context-note">{t("chat.contextCard.recent", { count: rows.length })}</p>}
  </section>;
}
