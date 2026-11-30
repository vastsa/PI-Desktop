import { useCallback, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowUpRight, IconChevronRight, IconFileText } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { readSessionCommit, readSessionCommitDiff, type SessionCommitFiles } from "../../../lib/session-git-context";
import { ContextReadError } from "./ContextDialog";
import { useContextRead } from "./use-context-read";

type Revision = { sessionId: string; head: string; hash: string };
type ChangedFile = SessionCommitFiles["files"][number];

// The file tab normalizes separators and its reader recognizes attachment
// references. Never reinterpret an unusual Git filename as a different file.
function locatable(file: ChangedFile): boolean {
  const { path } = file;
  return file.canLocate && path === path.trim() && !/[\\:\u0000-\u001f]/.test(path)
    && !/^attachments\/[a-f0-9]{64}$/i.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");
}
const statusKeys: Record<string, string> = { A: "added", D: "deleted", M: "modified", R: "renamed",
  added: "added", deleted: "deleted", modified: "modified", renamed: "renamed" };

function CommitDiff({ sessionId, head, hash, path }: Revision & { path: string }) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const read = useCallback(() => readSessionCommitDiff(sessionId, head, hash, path), [sessionId, head, hash, path, attempt]);
  const diff = useContextRead("file diff", read);
  if (diff.status === "error") return <ContextReadError errorCode={diff.errorCode} onRetry={() => setAttempt(n => n + 1)} />;
  if (diff.status !== "ready") return <p className="session-context-note" role="status">{t("common.loading")}</p>;
  // Render the bounded patch as text, never as HTML or markdown.
  return <>{diff.value.text
    ? <pre className="session-context-patch selectable" dir="ltr">{diff.value.text}</pre>
    : <p className="session-context-note">{t("panel.review.noLineDetails")}</p>}
    {diff.value.truncated && <p className="session-context-note">{t("chat.contextCard.partial")}</p>}</>;
}

export function GitCommitFiles({ sessionId, head, hash, onLocate }: Revision & { onLocate: (path: string) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [path, setPath] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const read = useCallback(() => readSessionCommit(sessionId, head, hash), [sessionId, head, hash, attempt]);
  const result = useContextRead("commit files", read);
  return <section className="session-context-files" aria-labelledby={`${id}-title`}>
    <h4 id={`${id}-title`}>{t("chat.contextCard.files")}</h4>
    {result.status === "error" && <ContextReadError errorCode={result.errorCode} onRetry={() => setAttempt(n => n + 1)} />}
    {result.status === "loading" && <p className="session-context-note" role="status">{t("common.loading")}</p>}
    {result.status === "ready" && <>
      {!result.value.files.length && <p className="session-context-note">{t("chat.contextCard.noFiles")}</p>}
      <ul>{result.value.files.map((file, n) => {
        const expanded = file.path === path;
        const status = statusKeys[file.status];
        const fileId = `${id}-${n}`;
        return <li key={file.path}>
          <Button variant="ghost" type="button" className="session-context-file" aria-expanded={expanded} aria-controls={expanded ? fileId : undefined}
            onClick={() => setPath(expanded ? null : file.path)}>
            <IconChevronRight size={12} className="session-context-caret" aria-hidden /><IconFileText size={14} aria-hidden />
            <span dir="auto">{file.path}{file.previousPath && <small dir="auto">{file.previousPath}</small>}</span>
            <small>{status ? t(`panel.review.status.${status}`) : file.status}</small>
          </Button>
          {expanded && <div className="session-context-file-detail" id={fileId}>
            {locatable(file) && <Button variant="ghost" size="sm" type="button" className="session-context-locate"
              onClick={() => onLocate(file.path)}>{t("chat.contextCard.locate")}<IconArrowUpRight size={12} /></Button>}
            <CommitDiff sessionId={sessionId} head={head} hash={hash} path={file.path} />
          </div>}
        </li>;
      })}</ul>
      {result.value.truncated && <p className="session-context-note">{t("chat.contextCard.partial")}</p>}
    </>}
  </section>;
}
