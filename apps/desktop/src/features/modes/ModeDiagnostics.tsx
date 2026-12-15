import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ModeDocumentValidation } from "@pi-desktop/shared";

const ADVICE_KEYS: Record<string, string> = {
  historyInputMissing: "modes.settings.historyInputMissing",
  historyOutputMissing: "modes.settings.historyOutputMissing",
  unlimitedLastTurn: "modes.settings.unlimitedLastTurn",
  unlimitedLastStageTurn: "modes.editor.unlimitedLastStageTurn",
  selfLoopObjective: "modes.editor.selfLoopObjective",
};

export function modeAdviceText(t: TFunction, { path, kind }: NonNullable<ModeDocumentValidation["advice"]>[number]) {
  return `${path}: ${t(ADVICE_KEYS[kind] ?? "modes.editor.information")}`;
}

/** Keep the exact parser detail when there is no stable local translation. */
export function modeDiagnosticText(t: TFunction, message: string) {
  const field = /^([\w.\[\]-]+): (.+)$/.exec(message);
  if (!field) return message;
  const [, path = "", reason = ""] = field;
  const key = path.split(".").at(-1);
  let detail: string | undefined;
  if (reason === "expected a map") detail = t("modes.editor.expectedMap");
  else if (reason === "unknown key") {
    if (path.includes(".gates[") && key === "approved") detail = t("modes.editor.approveGate");
    else if (key && ["repeat", "context"].includes(key)) detail = t("modes.editor.removedField", { field: key });
    else detail = t("modes.editor.unknownKey");
  } else {
    const duplicate = /^duplicate gate ID (.+)$/.exec(reason);
    const scoped = /^unknown gate ID (.+) for this stage$/.exec(reason);
    const unapproved = /^(approved:[\w-]+) can be reached without approval$/.exec(reason);
    if (duplicate) detail = t("modes.editor.duplicateGate", { id: duplicate[1] });
    else if (scoped) detail = t("modes.editor.unknownGate", { id: scoped[1] });
    else if (unapproved) detail = t("modes.editor.approvalRequired", { ref: unapproved[1] });
    else if (reason === "expected a snapshot artifact") detail = t("modes.editor.expectedSnapshot");
    else if (reason === "approval must be the last gate") detail = t("modes.editor.approvalLast");
    else if (reason === "unknown or invalid value" && /\.inputs(?:\[\d+\])?$/.test(path)) detail = t("modes.editor.inputValue");
  }
  return detail ? `${path}: ${detail}` : message;
}

export function ModeDiagnostics({ id, validation, legacy, pending }: {
  id: string;
  validation: ModeDocumentValidation | null;
  legacy: boolean;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const errors = validation?.errors ?? [];
  const warnings = [...(validation?.warnings ?? []).map((message) => modeDiagnosticText(t, message)),
    ...(validation?.advice ?? []).map((advice) => modeAdviceText(t, advice))];
  const hasInfo = legacy || pending || (!!validation && !errors.length && !warnings.length);
  if (!errors.length && !warnings.length && !hasInfo) return null;

  return (
    <div id={id} className="mode-diagnostics" role="region" tabIndex={0}
      aria-label={t("modes.editor.diagnostics")} data-testid="modes-validation">
      {!!errors.length && <div className="modes-settings-validation-errors" role="alert">
        <strong>{t("modes.settings.errors")}</strong>
        <ul>{errors.map((message, index) => <li key={index}>{modeDiagnosticText(t, message)}</li>)}</ul>
      </div>}
      {(warnings.length > 0 || hasInfo) && <div role="status">
        {!!warnings.length && <div className="modes-settings-validation-warnings">
          <strong>{t("modes.settings.warnings")}</strong>
          <ul>{warnings.map((message, index) => <li key={index}>{message}</li>)}</ul>
        </div>}
        {hasInfo && <div className="modes-settings-validation-ok">
          <strong>{t("modes.editor.information")}</strong>
          {legacy && <div data-testid="modes-legacy-compatibility">
            <p>{t("modes.settings.legacyDefinitionNote")}</p>
            {!!validation?.legacyCompatibility?.length && <ul>
              {validation.legacyCompatibility.map(({ path, issue }, index) => (
                <li key={index}><code>{path}</code>: {t(`modes.settings.legacyCompatibility.${issue}`)}</li>
              ))}
            </ul>}
          </div>}
          {pending && <p>{t("modes.settings.validating")}</p>}
          {!pending && !legacy && <p>{t("modes.settings.valid")}</p>}
        </div>}
      </div>}
    </div>
  );
}
