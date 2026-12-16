import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, Checkbox, Field, Input, OverlayBackdrop } from "../../../components/ui";
import { api, type ImportCandidate, type ImportRunResult } from "../../../lib/api";
import { formatImportDate } from "../../../lib/import-groups";
import { portalToBody } from "../../../lib/portal-visibility";
import { useModalDialog } from "../../../lib/use-modal-dialog";
import { useAppStore } from "../../../stores/app-store";
import { SettingsCard, SettingsRow } from "../primitives";
import { groupCodexChats, selectedCodexChatRequests, visibleCodexChats } from "./codex-chat-selection";

type ScanState =
  | { status: "loading" | "error" }
  | { status: "ready"; sessions: ImportCandidate[]; truncated: boolean };

const resultCodeKeys: Readonly<Record<string, string>> = {
  INVALID_SELECTION: "settings.codexChatImport.selectionUnavailable",
  PROJECT_PATH_UNAVAILABLE: "settings.codexChatImport.folderUnavailable",
  IMPORT_FAILED: "settings.codexChatImport.chatFailed",
  ATTACHMENTS_PARTIAL: "settings.codexChatImport.attachmentsPartial",
  ARCHIVE_FLAG_UNAVAILABLE: "settings.codexChatImport.archiveFlagUnavailable",
};

export function CodexChatImportSection() {
  const { t } = useTranslation();
  const [scan, setScan] = useState<Promise<ScanState> | null>(null);
  const startScan = () => {
    setScan(api.scanImportSessions().then<ScanState, ScanState>(
      ({ sessions, truncated }) => ({ status: "ready", sessions, truncated: truncated?.codex !== undefined }),
      () => ({ status: "error" }),
    ));
  };

  return (
    <SettingsCard title={t("settings.codexChatImport.title")}>
      <SettingsRow title={t("settings.codexChatImport.source")}>
        <Button type="button" aria-haspopup="dialog" onClick={startScan}>
          {t("settings.codexChatImport.choose")}
        </Button>
      </SettingsRow>
      {scan && (
        <CodexChatImportDialog
          scan={scan}
          onRetry={startScan}
          onClose={() => setScan(null)}
        />
      )}
    </SettingsCard>
  );
}

function CodexChatImportDialog({
  scan,
  onRetry,
  onClose,
}: {
  scan: Promise<ScanState>;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const locale = i18n.resolvedLanguage;
  const formatDate = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "medium" }), [locale]);
  const inFlight = useRef(false);
  const [scanState, setScanState] = useState<ScanState>({ status: "loading" });
  const [query, setQuery] = useState("");
  const [includeArchive, setIncludeArchive] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [destinations, setDestinations] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [runError, setRunError] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [result, setResult] = useState<ImportRunResult | null>(null);
  const close = () => { if (!inFlight.current) onClose(); };
  useModalDialog(dialogRef, { onClose: close });

  useEffect(() => {
    let current = true;
    void scan.then((state) => { if (current) setScanState(state); });
    return () => { current = false; };
  }, [scan]);

  const noProject = t("settings.importNoProject");
  const groups = useMemo(() => scanState.status === "ready" ? groupCodexChats(scanState.sessions, noProject) : [], [scanState, noProject]);
  const visibleGroups = useMemo(() => visibleCodexChats(groups, query, includeArchive), [groups, query, includeArchive]);
  const visibleRows = visibleGroups.flatMap((group) => group.items);
  const activeRows = visibleRows.filter((row) => !row.archived);
  const archivedRows = visibleRows.filter((row) => row.archived);
  const hasArchived = groups.some((group) => group.items.some((row) => row.archived));
  const resultRows = useMemo(
    () => new Map(groups.flatMap((group) => group.items.map((row) => [row.externalId, row] as const))),
    [groups],
  );
  const missingAttachments = (result?.entries ?? []).reduce((total, entry) =>
    total + (entry.status === "imported" ? entry.missingAttachments ?? 0 : 0), 0);

  const setRowsSelected = (rows: ImportCandidate[], checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const { externalId } of rows) {
        if (checked) next.add(externalId);
        else next.delete(externalId);
      }
      return next;
    });
  };

  const runImport = async () => {
    if (inFlight.current || selected.size === 0) return;
    inFlight.current = true;
    setBusy(true);
    setRunError(false);
    try {
      const response = await api.runImportSessions(selectedCodexChatRequests(groups, selected, destinations));
      setResult(response);
      const importedSessionIds = (response.entries ?? []).flatMap((entry) =>
        entry.status !== "failed" && entry.sessionId ? [entry.sessionId] : [],
      );
      if (importedSessionIds.length || response.imported > 0) {
        await useAppStore.getState().refreshSessions({ importedSessionIds })
          .catch(() => setRefreshError(true));
      }
    } catch {
      setRunError(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return portalToBody(
    <OverlayBackdrop className="overlay" onClick={close}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="dialog codex-chat-import-dialog"
        tabIndex={-1}
      >
        <h2 id={headingId} className="codex-chat-import-heading">{t("settings.codexChatImport.source")}</h2>

        {scanState.status === "loading" && <p role="status">{t("settings.importScanning")}</p>}
        {scanState.status === "error" && (
          <div className="import-toolbar">
            <p role="alert">{t("settings.codexChatImport.scanFailed")}</p>
            <Button type="button" onClick={() => { setScanState({ status: "loading" }); onRetry(); }}>
              {t("errors.action.retry")}
            </Button>
          </div>
        )}
        {scanState.status === "ready" && !result && (
          <>
            {scanState.truncated && <p role="status">{t("settings.codexChatImport.scanLimited")}</p>}
            {groups.length === 0 ? <p role="status">{t("settings.codexChatImport.noChats")}</p> : (
              <>
                <Input
                  type="search"
                  aria-label={t("settings.codexChatImport.search")}
                  placeholder={t("settings.codexChatImport.search")}
                  value={query}
                  disabled={busy}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                />
                <div className="import-toolbar">
                  <Checkbox
                    label={t("settings.codexChatImport.showArchived")}
                    checked={includeArchive}
                    disabled={busy || !hasArchived}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setIncludeArchive(checked);
                      if (!checked) setRowsSelected(groups.flatMap((group) => group.items.filter((row) => row.archived)), false);
                    }}
                  />
                  <div className="import-toolbar-actions codex-chat-import-quick-actions">
                    <Button type="button" disabled={busy || !activeRows.length} onClick={() => setRowsSelected(activeRows, true)}>
                      {t("settings.codexChatImport.selectActive")}
                    </Button>
                    {includeArchive && (
                      <Button type="button" disabled={busy || !archivedRows.length} onClick={() => setRowsSelected(archivedRows, true)}>
                        {t("settings.codexChatImport.selectArchived")}
                      </Button>
                    )}
                    <Button type="button" variant="ghost" disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>
                      {t("settings.codexChatImport.clear")}
                    </Button>
                  </div>
                </div>
                {visibleGroups.length === 0 && (
                  <p role="status">{t(query.trim()
                    ? "settings.codexChatImport.noMatches"
                    : "settings.codexChatImport.onlyArchived")}</p>
                )}
                <div className="import-groups codex-chat-import-scroll">
                  {visibleGroups.map((group) => {
                    const checkedCount = group.items.filter((row) => selected.has(row.externalId)).length;
                    return (
                      <div key={group.id} className="import-group-body">
                        <div className="import-group-header codex-chat-import-group">
                          <Checkbox
                            disabled={busy}
                            checked={checkedCount === group.items.length}
                            indeterminate={checkedCount > 0 && checkedCount < group.items.length}
                            aria-label={t("settings.importSelectGroup", { name: group.projectPath || group.name })}
                            onChange={(event) => setRowsSelected(group.items, event.currentTarget.checked)}
                            label={<span className="codex-chat-import-group-label">{group.name}</span>}
                          />
                          {group.projectPath && <span className="import-group-path" title={group.projectPath}>{group.projectPath}</span>}
                        </div>
                        <details className="codex-chat-import-destination">
                          <summary>
                            {destinations[group.id]?.trim()
                              ? t("settings.codexChatImport.destinationSet", { path: destinations[group.id].trim() })
                              : t("settings.codexChatImport.destinationChoose")}
                          </summary>
                          <Field label={t("settings.codexChatImport.destinationPath")} hint={t("settings.codexChatImport.destinationHint")}>
                            <Input
                              value={destinations[group.id] ?? ""}
                              disabled={busy}
                              onChange={(event) => {
                                const path = event.currentTarget.value;
                                setDestinations((previous) => ({ ...previous, [group.id]: path }));
                              }}
                            />
                          </Field>
                        </details>
                        {group.items.map((row) => (
                          <Checkbox
                            key={row.externalId}
                            className="import-row"
                            checked={selected.has(row.externalId)}
                            disabled={busy}
                            onChange={(event) => setRowsSelected([row], event.currentTarget.checked)}
                            label={(
                              <>
                                <span className="import-row-main">
                                  <span className="import-row-title" title={row.title}>{row.title}</span>
                                  <span className="import-row-meta">
                                    {formatImportDate(row.updatedAt, formatDate)}
                                    {row.messageCount !== null && <> · {t("settings.importMessages", { count: row.messageCount })}</>}
                                  </span>
                                </span>
                                {row.archived && <Badge>{t("settings.codexChatImport.archived")}</Badge>}
                              </>
                            )}
                          />
                        ))}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}

        {result && (
          <div className="codex-chat-import-scroll">
            <p role="status">{t("settings.importResult", { imported: result.imported, skipped: result.skipped, failed: result.failed })}</p>
            {missingAttachments > 0 && (
              <p>{t("settings.codexChatImport.attachmentsNotImported", { count: missingAttachments })}</p>
            )}
            {!!result.entries?.length && (
              <ul className="codex-chat-import-results">
                {result.entries.map((entry) => {
                  const count = entry.status === "imported" ? entry.missingAttachments ?? 0 : 0;
                  const warnings = entry.attachmentWarnings;
                  const details = warnings ? [
                    warnings.missing ? t("settings.codexChatImport.attachmentFilesMissing", { count: warnings.missing }) : "",
                    warnings.unsupported ? t("settings.codexChatImport.attachmentUnsupported", { count: warnings.unsupported }) : "",
                    warnings.unreadable ? t("settings.codexChatImport.attachmentUnreadable", { count: warnings.unreadable }) : "",
                  ].filter(Boolean) : [];
                  const otherCode = entry.code === "ATTACHMENTS_PARTIAL" ? undefined : entry.code;
                  return (
                    <li key={entry.externalId}>
                      <span>
                        {resultRows.get(entry.externalId)?.title || entry.externalId}
                        {entry.sessionId?.startsWith("import-codex-branch-") ? " (Codex)" : ""}
                      </span>
                      <span className="codex-chat-import-result-status">{t(`settings.codexChatImport.result.${entry.status}`)}</span>
                      {otherCode && (
                        <span className="codex-chat-import-result-detail">
                          {t(resultCodeKeys[otherCode] ?? "settings.codexChatImport.unknownResultDetail")}
                        </span>
                      )}
                      {count > 0 && (
                        <span className="codex-chat-import-result-detail">
                          {details.join(" · ") || t("settings.codexChatImport.attachmentsNotImported", { count })}
                        </span>
                      )}
                      {entry.code === "ATTACHMENTS_PARTIAL" && entry.status === "imported" && count === 0 && (
                        <span className="codex-chat-import-result-detail">{t(resultCodeKeys.ATTACHMENTS_PARTIAL)}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {refreshError && <p role="alert">{t("settings.codexChatImport.refreshFailed")}</p>}
          </div>
        )}
        {runError && <p role="alert">{t("settings.codexChatImport.importFailed")}</p>}

        <div className="codex-chat-import-footer">
          {!result && groups.length > 0 && (
            <span aria-live="polite">
              {t("settings.importSelectedCount", { count: selected.size })}
            </span>
          )}
          <Button type="button" disabled={busy} onClick={close}>
            {t(result ? "common.close" : "common.cancel")}
          </Button>
          {!result && groups.length > 0 && (
            <Button type="button" variant="primary" disabled={busy || !selected.size} onClick={() => void runImport()}>
              {busy ? t("settings.importing") : t("settings.importSelected", { count: selected.size })}
            </Button>
          )}
        </div>
      </div>
    </OverlayBackdrop>,
  );
}
