import {
  isValidProviderRetryRules,
  MAX_PROVIDER_RETRY_KEYWORD_LENGTH,
  MAX_PROVIDER_RETRY_RULES,
  type AppSettings,
  type ProviderRetryRule,
} from "@pi-desktop/shared";
import { Fragment, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconClose } from "../../../components/icons";
import { SettingsMenuSelect } from "../../../components/settings/SettingsMenuSelect";
import { Button, Input, OverlayBackdrop, portalOverlay, TooltipButton } from "../../../components/ui";
import { ModalLayer } from "../../../lib/portal-visibility";
import { useModalDialog } from "../../../lib/use-modal-dialog";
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
        <Button aria-expanded={expanded} aria-haspopup="dialog" onClick={() => setExpanded(true)}>
          {t("settings.advanced")}
        </Button>
      </SettingsRow>
      {expanded && <RetryRulesDialog {...props} onClose={() => setExpanded(false)} />}
    </SettingsCard>
  );
}

function RetryRulesDialog({ onClose, ...props }: Props & { onClose: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const close = () => { if (!saving) onClose(); };
  const restoreFocus = useCallback(() => search.current?.focus({ preventScroll: true }), []);
  useModalDialog(dialog, { onClose: close, initialFocusRef: search });
  return portalOverlay(
    <ModalLayer>
      <OverlayBackdrop className="overlay retry-rules-dialog-overlay" onClick={close}>
        <div
          ref={dialog}
          className="dialog retry-rules-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.providerRetryRules")}
        >
          <header>
            <h2>{t("settings.providerRetryRules")}</h2>
            <TooltipButton
              type="button"
              className="icon-btn"
              tooltip={t("common.close")}
              disabled={saving}
              onClick={close}
            >
              <IconClose size={16} />
            </TooltipButton>
          </header>
          <Input
            ref={search}
            type="search"
            aria-label={t("settings.retryRulesSearch")}
            placeholder={t("settings.retryRulesSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="retry-rules-dialog-scroll">
            <SettingsCard>
              {/* Discard index-based drafts if another settings surface replaces the rules. */}
              <RuleList
                key={JSON.stringify(props.rules)}
                {...props}
                query={query}
                saving={saving}
                setSaving={setSaving}
                restoreFocus={restoreFocus}
              />
            </SettingsCard>
          </div>
        </div>
      </OverlayBackdrop>
    </ModalLayer>,
  );
}

type Draft = { index: number; providerId: string; status: string; keyword: string };

function RuleList({ rules, saveSettings, query, saving, setSaving, restoreFocus }: Props & {
  query: string;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  restoreFocus: () => void;
}) {
  const { t } = useTranslation();
  const providers = useAppStore((s) => s.providers);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const statusInput = useRef<HTMLInputElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const editingIndex = draft?.index;
  useLayoutEffect(() => {
    // Replacing a row with its editor or confirmation removes the focused button.
    // Keep keyboard focus within the topmost dialog, including when rules refresh.
    if (editingIndex !== undefined) statusInput.current?.focus();
    else if (deleting !== null) cancelDelete.current?.focus();
    else if (document.activeElement === document.body) restoreFocus();
  }, [editingIndex, deleting, restoreFocus]);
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
    restoreFocus();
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
    return (
      <>
        <SettingsRow nested title={t("settings.retryProvider")}>
          <SettingsMenuSelect
            label={t("settings.retryProvider")}
            value={providerId}
            options={[{ id: "", label: t("settings.retryChooseProvider"), disabled: true }, ...options]}
            disabled={saving}
            onChange={(id) => setDraft({ ...value, providerId: id })}
          />
        </SettingsRow>
        <SettingsRow nested title={t("settings.retryStatusCode")} detail="400–599">
          <Input
            ref={statusInput}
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

  const term = query.trim().toLocaleLowerCase();
  const matches = rules.map((rule, index) => {
    const label = options.find((option) => option.id === rule.providerId)?.label ?? rule.providerId;
    // Filtering affects visibility only. An in-progress edit/confirmation remains visible.
    return !term || index === editingIndex || index === deleting ||
      [label, rule.providerId, rule.statusCode ? `HTTP ${rule.statusCode}` : "", rule.keyword]
        .some((part) => part?.toLocaleLowerCase().includes(term));
  });
  const error = <span role="alert">{t("settings.retrySaveFailed")}</span>;
  return (
    <>
      {rules.map((rule, index) => {
        if (!matches[index]) return null;
        if (draft?.index === index) return <Fragment key={index}>{editor(draft)}</Fragment>;
        const label = options.find((option) => option.id === rule.providerId)?.label ?? rule.providerId;
        return (
          <SettingsRow
            nested key={index} title={label}
            detail={
              <>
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
                <Button ref={cancelDelete} variant="ghost" disabled={saving} onClick={cancel}>{t("common.cancel")}</Button>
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
      {term && !matches.some(Boolean) && !draft && <p className="retry-rules-no-results" role="status">{t("settings.retryRulesNoResults")}</p>}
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
