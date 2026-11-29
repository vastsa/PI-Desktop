import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconBranch, IconChevronLeft } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { readSessionGitHistory, type SessionGitContext } from "../../../lib/session-git-context";
import { ContextDialog, ContextReadError } from "./ContextDialog";
import { GitCommitFiles } from "./GitCommitFiles";

function formattedDate(raw: string, locale: string) {
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : raw;
}

/** Every page, changed file and patch belongs to the captured checkout tip.
 * There is no branch switch, shell command or navigation to a remote URL. */
export function GitContextDialog({ sessionId, git, initialHash, onLocate, onClose }: {
  sessionId: string; git: SessionGitContext; initialHash: string | null; onLocate: (path: string) => void; onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [commits, setCommits] = useState(git.commits);
  const [hasMore, setHasMore] = useState(git.truncated);
  const [selected, setSelected] = useState(initialHash);
  const [status, setStatus] = useState<"ready" | "loading" | "error">("ready");
  const alive = useRef(false);
  const pending = useRef(false);
  const history = useRef<HTMLOListElement>(null);
  const subject = useRef<HTMLHeadingElement>(null);
  const focusHash = useRef<string | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const commit = commits.find(item => item.hash === selected);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    if (!focusHash.current) return;
    const target = selected ? subject.current
      : history.current?.querySelector<HTMLButtonElement>(`[data-hash="${CSS.escape(focusHash.current)}"]`);
    if (target) { target.focus(); focusHash.current = null; }
  }, [selected, commits]);
  const loadMore = async () => {
    if (!git.head || !hasMore || pending.current) return;
    pending.current = true;
    setStatus("loading");
    try {
      const page = await readSessionGitHistory(sessionId, git.head, commits.length);
      if (!alive.current) return;
      if (page.commits[0] && (document.activeElement === document.body || document.activeElement === more.current)) {
        focusHash.current = page.commits[0].hash;
      }
      setCommits(previous => [...previous, ...page.commits]);
      setHasMore(page.truncated && page.commits.length > 0);
      setStatus("ready");
    } catch {
      if (alive.current) setStatus("error");
    } finally { pending.current = false; }
  };
  const select = (hash: string | null) => { focusHash.current = hash ?? selected; setSelected(hash); };
  const branch = git.branch || t("chat.contextCard.detached");
  return <ContextDialog title={commit ? t("chat.contextCard.commit") : t("chat.contextCard.history")} onClose={onClose}
    subtitle={<><IconBranch size={13} /><span dir="auto">{branch}</span></>}
    footer={commit && <Button type="button" variant="ghost" size="sm" onClick={() => select(null)}>
      <IconChevronLeft size={13} />{t("chat.contextCard.history")}</Button>}>
    {commit ? <article className="session-context-commit selectable">
      <h3 ref={subject} tabIndex={-1} dir="auto">{commit.subject || commit.hash.slice(0, 8)}</h3>
      <dl>
        <dt>{t("chat.contextCard.hash")}</dt><dd><code>{commit.hash}</code></dd>
        {commit.author && <><dt>{t("chat.contextCard.author")}</dt><dd dir="auto">{commit.author}</dd></>}
        {commit.date && <><dt>{t("chat.contextCard.date")}</dt><dd><time dateTime={commit.date}>{formattedDate(commit.date, i18n.language)}</time></dd></>}
      </dl>
      {commit.body && <p dir="auto" className="session-context-commit-message">{commit.body}</p>}
      {git.head && <GitCommitFiles key={commit.hash} sessionId={sessionId} head={git.head} hash={commit.hash} onLocate={onLocate} />}
    </article> : <>
      <ol className="session-context-history" ref={history}>{commits.map(item => <li key={item.hash}>
        <Button type="button" variant="ghost" data-hash={item.hash} onClick={() => select(item.hash)}>
          <code>{item.hash.slice(0, 8)}</code><strong className="session-context-subject" dir="auto">{item.subject}</strong>
        </Button></li>)}</ol>
      {!commits.length && <p className="session-context-note">{t("chat.contextCard.noCommits")}</p>}
      {status === "error" ? <ContextReadError onRetry={() => void loadMore()} />
        : hasMore && git.head && <Button ref={more} type="button" variant="secondary" size="sm" className="session-context-load-more"
          disabled={status === "loading"} onClick={() => void loadMore()}>{t(status === "loading" ? "common.loading" : "chat.contextCard.loadMore")}</Button>}
    </>}
  </ContextDialog>;
}
