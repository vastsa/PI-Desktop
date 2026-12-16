import { useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { parse } from "yaml";
import { modeRecipeSource, parseComposedModeDefinition, type BuiltinOverrideInfo, type ModeCatalogEntry } from "@pi-desktop/shared";
import { Badge, Button, OverlayBackdrop } from "../../components/ui";
import { portalToBody } from "../../lib/portal-visibility";
import { useModalDialog } from "../../lib/use-modal-dialog";
import { modeDiagnosticText } from "./ModeDiagnostics";

export type OverrideEntry = ModeCatalogEntry & { override: BuiltinOverrideInfo };
export type OverrideSelection = BuiltinOverrideInfo["selection"];

export function hasBuiltinOverride(entry: ModeCatalogEntry): entry is OverrideEntry {
  return entry.source === "builtin" && !!entry.override;
}

export function ModeOverrideBadge({ entry }: { entry: OverrideEntry }) {
  const { t } = useTranslation();
  const { status, selection } = entry.override;
  const key = status === "invalid" ? "invalid" : selection === "legacy" ? "legacyActive" : "legacySaved";
  return <Badge className="mode-override-badge" tone={status === "invalid" ? "warning" : "neutral"}>{t(`modes.override.${key}`)}</Badge>;
}

export function ModeOverrideCompareButton({ entry, disabled, onClick }: {
  entry: OverrideEntry;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return <Button type="button" size="sm" variant="ghost" disabled={disabled}
    aria-label={t("modes.override.compareMode", { name: entry.label || entry.id })} onClick={onClick}>
    {t("modes.override.compare")}
  </Button>;
}

export function ModeOverrideReminder({ entries, disabled, onKeep, onCompare, onLater }: {
  entries: OverrideEntry[];
  disabled: boolean;
  onKeep: (entry: OverrideEntry) => void;
  onCompare: (entry: OverrideEntry) => void;
  onLater: () => void;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  if (!entries.length) return null;
  return <section className="mode-override-reminder" aria-labelledby={headingId} data-testid="mode-override-reminder">
    <div className="mode-override-action-row">
      <h3 id={headingId}>{t("modes.override.reminderTitle")}</h3>
      <Button type="button" size="sm" variant="ghost" onClick={onLater}>{t("modes.override.later")}</Button>
    </div>
    {entries.map((entry) => <div className="mode-override-action-row" key={entry.id}>
      <span>{entry.label || entry.id}</span>
      <div className="modes-settings-editor-actions">
        {entry.override.status === "valid" && entry.override.selection === "legacy" &&
          <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={() => onKeep(entry)}>
            {t("modes.override.keepLegacy")}
          </Button>}
        <ModeOverrideCompareButton entry={entry} disabled={disabled} onClick={() => onCompare(entry)} />
      </div>
    </div>)}
  </section>;
}

// The run-wide budget comes from the catalog; the shipped Plan also has a
// draft-stage limit, which must follow the same recipe the runtime ships.
function shippedPlanDraftLimit(): number | null | undefined {
  const recipe = parseComposedModeDefinition(parse(modeRecipeSource("plan", { id: "plan", label: "Plan" })), "", { source: "builtin" });
  return recipe.ok ? recipe.definition.stages.find((stage) => stage.id === "draft")?.composition?.budget?.maxTurns : undefined;
}

export function ModeOverrideDialog({ entry, errors, dirty, busy, onClose, onSelect }: {
  entry: OverrideEntry;
  errors: string[];
  dirty: boolean;
  busy: boolean;
  onClose: () => void;
  onSelect: (entry: OverrideEntry, selection: OverrideSelection) => void;
}) {
  const { t, i18n } = useTranslation();
  const noticeId = useId();
  const unsavedId = useId();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<OverrideSelection | null>(null);
  const close = () => { if (!busy) onClose(); };
  useModalDialog(dialog, { onClose: close, initialFocusRef: heading });
  useLayoutEffect(() => { if (target) cancel.current?.focus(); }, [target]);

  const copy = (key: string) => t(`modes.override.${key}`);
  const { selection, status, legacy, builtin, notice } = entry.override;
  const valid = status === "valid";
  const kind = entry.id === "plan" || entry.id === "goal" ? entry.id : "agent";
  const formatter = new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language || undefined);
  const budget = (limit: number | null | undefined) => limit === undefined ? copy("unknown")
    : limit === null ? copy("unlimited") : formatter.format(limit);
  const stageLimit = kind === "plan" ? shippedPlanDraftLimit() : undefined;
  const name = entry.label || entry.id;
  const rows = [
    [copy("workflow"), valid ? copy(`legacyWorkflow.${kind}`) : copy("unknown"), <>
      {copy(`builtinWorkflow.${kind}`)}{stageLimit !== undefined && <> {t("modes.override.planDraftLimit", { rounds: budget(stageLimit) })}</>}
    </>],
    [copy("permissions"), valid ? copy(`legacyPermissions.${kind}`) : copy("unknown"), copy(`builtinPermissions.${kind}`)],
    [copy("prompts"), copy("localPrompt"), copy("shippedPrompt")],
    [copy("maxTurns"), budget(legacy?.maxTurns), budget(builtin.maxTurns)],
    [copy("maxTokens"), budget(legacy?.maxTokens), budget(builtin.maxTokens)],
  ];
  return portalToBody(
    <OverlayBackdrop className="overlay" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <div ref={dialog} className="dialog mode-override-dialog" role="dialog" aria-modal="true"
        aria-labelledby={titleId} aria-describedby={target && dirty ? `${noticeId} ${unsavedId}` : noticeId}
        aria-busy={busy || undefined} data-testid="mode-override-dialog">
        <h2 ref={heading} tabIndex={-1} id={titleId}>{target
          ? t(`modes.override.confirm.${target}`, { name })
          : t("modes.override.compareMode", { name })}</h2>
        {target ? <>
          <p id={noticeId}>{copy("preserveFiles")}</p>
          {dirty && <p id={unsavedId} className="mode-override-warning">{copy("discardDraft")}</p>}
        </> : <>
          {!valid && <div className="mode-override-warning">
            <p>{copy("invalidHint")}</p>
            {errors.length > 0 && <ul>{errors.map((error, index) => <li key={index}>{modeDiagnosticText(t, error)}</li>)}</ul>}
          </div>}
          <table>
            <thead><tr><td /><th scope="col">{copy("legacy")}</th><th scope="col">{copy("builtin")}</th></tr></thead>
            <tbody>{rows.map(([label, left, right], index) => <tr key={index}>
              <th scope="row">{label}</th><td>{left}</td><td>{right}</td>
            </tr>)}</tbody>
          </table>
          <p id={noticeId}>{copy("preserveFiles")}</p>
        </>}
        <div className="mode-override-actions">
          <Button ref={cancel} type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>{t(target ? "common.cancel" : "common.close")}</Button>
          {target ? <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => onSelect(entry, target)}>
            {copy("confirmAction")}
          </Button> : <>
            {valid && selection === "builtin" && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setTarget("legacy")}>
              {copy("useLegacy")}
            </Button>}
            {(selection !== "builtin" || notice) && <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setTarget("builtin")}>
              {copy("useBuiltin")}
            </Button>}
          </>}
        </div>
      </div>
    </OverlayBackdrop>,
  );
}
