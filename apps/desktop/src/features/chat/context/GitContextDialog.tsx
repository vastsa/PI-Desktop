import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconChevronLeft, IconClose } from "../../../components/icons";
import { Button, OverlayBackdrop, TooltipButton, portalOverlay } from "../../../components/ui";
import { useModalDialog } from "../../../lib/use-modal-dialog";
import type { SessionGitContext } from "../../../lib/session-git-context";

function formattedDate(raw: string, locale: string) {
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : raw;
}

/** A read-only browser of the exact checkout returned by the host. No shell,
 * URL or branch switch action is synthesized from commit metadata. */
export function GitContextDialog({ git, initialHash, onClose }: {
  git: SessionGitContext; initialHash: string | null; onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [selected, setSelected] = useState(initialHash);
  const heading = useId();
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const commit = git.commits.find(item => item.hash === selected);
  useModalDialog(ref, { onClose, initialFocusRef: close });
  const branch = git.branch || t("chat.contextCard.detached");
  return portalOverlay(<OverlayBackdrop className="overlay session-context-overlay" onClick={onClose}>
    <div className="dialog session-context-dialog" ref={ref} role="dialog" aria-modal="true" aria-labelledby={heading}>
      <header><div>
        <p className="session-context-eyebrow"><IconBranch size={13} /> <span dir="auto">{branch}</span></p>
        <h2 id={heading}>{commit ? t("chat.contextCard.commit") : t("chat.contextCard.history")}</h2>
      </div><TooltipButton ref={close} type="button" className="session-context-open" tooltip={t("common.close")} onClick={onClose}><IconClose size={16} /></TooltipButton></header>
      <div className="session-context-dialog-scroll">
        {commit ? <article className="selectable session-context-commit">
          <h3 dir="auto">{commit.subject || commit.hash.slice(0, 8)}</h3>
          <dl>
            <dt>{t("chat.contextCard.hash")}</dt><dd><code>{commit.hash}</code></dd>
            {commit.author && <><dt>{t("chat.contextCard.author")}</dt><dd dir="auto">{commit.author}</dd></>}
            {commit.date && <><dt>{t("chat.contextCard.date")}</dt><dd><time dateTime={commit.date}>{formattedDate(commit.date, i18n.language)}</time></dd></>}
          </dl>
          {commit.body && <p dir="auto">{commit.body}</p>}
        </article> : <>
          <ol className="session-context-history">
            {git.commits.map(item => <li key={item.hash}><Button type="button" variant="ghost" data-hash={item.hash}
              onClick={() => { setSelected(item.hash); close.current?.focus({ preventScroll: true }); }}>
              <code>{item.hash.slice(0, 8)}</code><span><strong dir="auto">{item.subject || item.hash}</strong>
                <small>{[item.author, item.date && formattedDate(item.date, i18n.language)].filter(Boolean).join(" · ")}</small></span>
            </Button></li>)}
          </ol>
          {!git.commits.length && <p className="session-context-note">{t("chat.contextCard.noCommits")}</p>}
          {git.truncated && <p className="session-context-note">{t("chat.contextCard.recent", { count: git.commits.length })}</p>}
        </>}
      </div>
      {commit && <footer><Button type="button" size="sm" variant="ghost" onClick={() => {
        setSelected(null);
        requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>(`[data-hash="${CSS.escape(commit.hash)}"]`)?.focus());
      }}><IconChevronLeft size={12} />{t("chat.contextCard.history")}</Button></footer>}
    </div>
  </OverlayBackdrop>);
}
