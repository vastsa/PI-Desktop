import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { Button, Field, Input, Textarea } from "../../components/ui";
import { SettingsCard } from "../settings/primitives";
import { bundleScalar, type ModeBundleDraft } from "./mode-bundle-model";
import { openPromptEditor } from "./mode-prompt-editor";

export function ModePromptFields({ draft, disabled, setDraft }: {
  draft: ModeBundleDraft; disabled: boolean; setDraft: (draft: ModeBundleDraft) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const view = useMemo(() => {
    try {
      const model = openPromptEditor(draft.source);
      return { model, fields: model.fields(), inline: model.inline() };
    } catch {
      return null;
    }
  }, [draft.source]);
  if (!view) return <SettingsCard title={t("modes.settings.promptTitle")}><p role="alert">{t("modes.settings.invalidPromptMap")}</p></SettingsCard>;
  const { model, fields, inline } = view;
  const stage = model.stageIds.includes(target) ? target : model.stageIds[0];
  const publish = () => setDraft({ ...draft, source: model.source() });
  const external = bundleScalar(draft.source, "promptFile");
  return <SettingsCard title={t("modes.settings.promptTitle")}>
    <div className="modes-settings-tab-field settings-stack">
      {fields.map(({ key, text }) => <div key={key}>
        <Field label={key}><Textarea aria-label={key} rows={4} disabled={disabled} value={text}
          onChange={(e) => { model.setText(key, e.target.value); publish(); }} /></Field>
        {!model.canRemove(key) && <small>{t("modes.settings.lastPromptField")}</small>}
        <Button size="sm" variant="ghost" disabled={disabled || !model.canRemove(key)} aria-label={`${t("modes.run.remove")} ${key}`}
          onClick={() => { model.remove(key); publish(); }}>{t("modes.run.remove")}</Button>
      </div>)}
      {inline.map(({ stage: id, text }) => <Field key={id} label={`${id}.prompt`}>
        <Textarea aria-label={`${id}.prompt`} rows={4} disabled={disabled} value={text}
          onChange={(e) => { model.setInline(id, e.target.value); publish(); }} />
      </Field>)}
      {external && <Field label={external}><Textarea aria-label={external} rows={4} disabled={disabled}
        value={draft.prompt} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} /></Field>}
      <Field label={t("modes.settings.promptFieldName")}><Input aria-label={t("modes.settings.promptFieldName")} disabled={disabled}
        value={name} onChange={(e) => setName(e.target.value)} /></Field>
      {model.stageIds.length > 1 && <SettingsMenuSelect label={t("modes.run.stage")} value={stage ?? ""}
        options={model.stageIds.map((id) => ({ id, label: id }))} onChange={setTarget} disabled={disabled} />}
      <Button size="sm" disabled={disabled || !stage || !model.canAdd(name, stage)} onClick={() => {
        if (!stage) return;
        model.add(name, stage); publish(); setName("");
      }}>{t("modes.settings.addPromptField")}</Button>
    </div>
  </SettingsCard>;
}
