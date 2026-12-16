import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, Input, Textarea } from "../../components/ui";
import { SettingsCard } from "../settings/primitives";
import { bundleScalar, type ModeBundleDraft } from "./mode-bundle-model";
import { openPromptEditor } from "./mode-prompt-editor";
import { useAppStore } from "../../stores/app-store";

export function ModePromptFields({ draft, disabled, setDraft, onEditorBlur }: {
  draft: ModeBundleDraft; disabled: boolean; setDraft: (draft: ModeBundleDraft) => void; onEditorBlur: () => void;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [name, setName] = useState("");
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
  const publish = () => setDraft({ ...draft, source: model.source() });
  const external = bundleScalar(draft.source, "promptFile");
  return <SettingsCard title={t("modes.settings.promptTitle")} caption={t("modes.settings.modePromptsScope")}>
    <div className="modes-settings-tab-field settings-stack" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) onEditorBlur();
    }}>
      {fields.map(({ key, text }) => <div key={key}>
        <Field label={t("modes.settings.promptFieldName")}><Input defaultValue={key} disabled={disabled}
          aria-label={t("modes.settings.renamePromptField", { name: key })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") event.currentTarget.value = key;
            if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); }
          }} onBlur={(event) => {
            const next = event.currentTarget.value;
            if (next === key) return;
            if (!model.canRename(key, next)) {
              event.currentTarget.value = key;
              event.stopPropagation(); // Do not also announce a successful check of the unchanged draft.
              showToast(t("modes.settings.invalidPromptName"), { variant: "error" });
              return;
            }
            model.rename(key, next); publish();
          }} /></Field>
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
      <Button size="sm" disabled={disabled || !model.canAdd(name)} onClick={() => {
        model.add(name); publish(); setName("");
      }}>{t("modes.settings.addPromptField")}</Button>
    </div>
  </SettingsCard>;
}
