import {
  isValidProviderRetryRules,
  MAX_PROVIDER_RETRY_KEYWORD_LENGTH,
  MAX_PROVIDER_RETRY_RULES,
  type AppSettings,
  type ProviderRetryRule,
} from "@pi-desktop/shared";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown } from "../../../components/icons";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { Button, Input } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { SettingsCard, SettingsRow } from "../primitives";

type Props = {
  rules: ProviderRetryRule[];
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
};

export function ProviderRetrySettings(props: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { rules } = props;
  return (
    <SettingsCard>
      <SettingsRow
        title={t("settings.providerRetryRules")}
        detail={rules.length ? `${rules.length} / ${MAX_PROVIDER_RETRY_RULES}` : t("settings.retryRulesOff")}
      >
        <Button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t("settings.advanced")}
          <IconChevronDown size={14} aria-hidden className={expanded ? "rotate-180" : undefined} />
        </Button>
      </SettingsRow>
      {/* Discard index-based drafts if another settings surface replaces the rules. */}
      {expanded && <RuleList key={JSON.stringify(rules)} {...props} />}
    </SettingsCard>
  );
}

type Draft = { index: number; providerId: string; status: string; keyword: string };

function RuleList({ rules, saveSettings }: Props) {
  const { t } = useTranslation();
  const providers = useAppStore((s) => s.providers);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = !!draft || deleting !== null || saving;
  const options = providers.map(({ id, name }) => ({
    id,
    label: name && providers.some((p) => p.id !== id && p.name === name) ? `${name} · ${id}` : name || id,
  }));

  function edit(index: number) {
    const rule = rules[index];
    setDraft({
      index,
      providerId: rule?.providerId ?? "",
      status: rule?.statusCode?.toString() ?? "",
      keyword: rule?.keyword ?? "",
    });
  }

  function cancel() {
    setDraft(null);
    setDeleting(null);
    setFailed(false);
  }

  async function persist(next: ProviderRetryRule[]) {
    setSaving(true);
    setFailed(false);
    try {
      await saveSettings({ providerRetryRules: next });
      cancel();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  function editor(value: Draft) {
    const { providerId, status, keyword, index } = value;
    const invalidStatus = !!status && !/^[45]\d{2}$/.test(status);
    const trimmed = keyword.trim();
    const invalidKeyword = !!keyword && (!trimmed || trimmed.length > MAX_PROVIDER_RETRY_KEYWORD_LENGTH);
    const next = [...rules];
    next[index] = {
      providerId,
      ...(status ? { statusCode: Number(status) } : {}),
      ...(keyword ? { keyword: trimmed } : {}),
    };
    const valid = options.some((option) => option.id === providerId) && !invalidStatus && isValidProviderRetryRules(next);
    const missingProvider = !!providerId && !options.some((option) => option.id === providerId);
    return (
      <>
        <SettingsRow nested title={t("settings.retryProvider")}>
          <SettingsMenuSelect
            label={t("settings.retryProvider")}
            value={providerId}
            options={[
              { id: "", label: t("settings.retryChooseProvider"), disabled: true },
              ...options,
              ...(missingProvider ? [{ id: providerId, label: t("settings.retryProviderMissing"), disabled: true }] : []),
            ]}
            disabled={saving}
            onChange={(id) => setDraft({ ...value, providerId: id })}
          />
        </SettingsRow>
        <SettingsRow nested title={t("settings.retryStatusCode")} detail="400–599">
          <Input
            aria-label={t("settings.retryStatusCode")}
            aria-invalid={invalidStatus}
            inputMode="numeric"
            disabled={saving}
            value={status}
            onChange={(event) => setDraft({ ...value, status: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow nested title={t("settings.retryKeyword")} detail={`${trimmed.length} / ${MAX_PROVIDER_RETRY_KEYWORD_LENGTH}`}>
          <Input
            aria-label={t("settings.retryKeyword")}
            aria-invalid={invalidKeyword}
            disabled={saving}
            value={keyword}
            onChange={(event) => setDraft({ ...value, keyword: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow nested title={t("settings.retryConditions")} detail={failed && error}>
          <Button variant="ghost" disabled={saving} onClick={cancel}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={!valid || saving} onClick={() => void persist(next)}>
            {t(saving ? "common.saving" : "common.save")}
          </Button>
        </SettingsRow>
      </>
    );
  }

  const error = <span role="alert">{t("settings.retrySaveFailed")}</span>;
  return (
    <>
      {rules.map((rule, index) => {
        if (draft?.index === index) return <Fragment key={index}>{editor(draft)}</Fragment>;
        const option = options.find((item) => item.id === rule.providerId);
        const label = option?.label ?? rule.providerId;
        return (
          <SettingsRow
            nested key={index} title={label}
            detail={
              <>
                {!option && (
                  <>
                    <span className="text-error" role="alert">{t("settings.retryProviderMissing")}</span>
                    {" · "}
                  </>
                )}
                <span className="break-all">{[rule.statusCode && `HTTP ${rule.statusCode}`, rule.keyword].filter(Boolean).join(" · ")}</span>
                {deleting === index && failed && error}
              </>
            }
          >
            {deleting === index ? (
              <>
                <Button disabled={saving} onClick={() => void persist(rules.filter((_, i) => i !== index))}>
                  {t("settings.deleteConfirm")}
                </Button>
                <Button variant="ghost" disabled={saving} onClick={cancel}>{t("common.cancel")}</Button>
              </>
            ) : (
              <>
                <Button variant="ghost" disabled={busy} onClick={() => edit(index)}>{t("settings.retryEdit")}</Button>
                <Button variant="ghost" disabled={busy} onClick={() => setDeleting(index)}>{t("settings.delete")}</Button>
              </>
            )}
          </SettingsRow>
        );
      })}
      {draft?.index === rules.length && editor(draft)}
      {!busy && (
        <SettingsRow nested title={t("settings.providerRetryRulesDesc")} detail={!providers.length && t("settings.noProviders")}>
          <Button disabled={!providers.length || rules.length >= MAX_PROVIDER_RETRY_RULES} onClick={() => edit(rules.length)}>
            {t("settings.retryRuleAdd")}
          </Button>
        </SettingsRow>
      )}
    </>
  );
}
