import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PUBLIC_WEBUI_MIN_PASSWORD, normalizePublicUrl, type PublicWebUiAction, type PublicWebUiView } from "@pi-desktop/shared";
import { IconSmartphone, IconWifi } from "../../components/icons";
import { Button, Field, Input, PasswordInput, SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "../settings/primitives";
import { LanDialog } from "./LanDialog";
import { AppPairing, CopyButton } from "./LanPairDialog";
import { WebUiDevices } from "./WebUiDevices";

type PublicProps = {
  view: PublicWebUiView;
  busy: boolean;
  run: (action: PublicWebUiAction) => Promise<boolean>;
};

function PasswordDialog({ view, busy, run, close }: PublicProps & { close: () => void }) {
  const { t } = useTranslation("lan");
  const [port, setPort] = useState(String(view.port));
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [validation, setValidation] = useState<string | null>(null);
  const [submittedView, setSubmittedView] = useState<PublicWebUiView | null>(null);
  const changing = view.running;
  const submit = async () => {
    if (busy) return;
    if (!changing && (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)) return setValidation("INVALID_PORT");
    if ([...password.trim()].length < PUBLIC_WEBUI_MIN_PASSWORD) return setValidation("INVALID_PASSWORD");
    if (password !== confirm) return setValidation("PASSWORD_MISMATCH");
    setValidation(null);
    setSubmittedView(view);
    const ok = await run(changing ? { kind: "public", action: "password", password }
      : { kind: "public", action: "start", port: Number(port), password });
    if (ok) close();
  };
  // A state error from an earlier action is stale here; only a result that
  // arrives after this submit (a refreshed view) is shown.
  const error = validation ?? (submittedView && submittedView !== view ? view.error : null);
  return (
    <LanDialog id="public-webui" title={t(changing ? "publicChange" : "publicEnable")} icon={<IconWifi size={18} />}
      description={t(changing ? "publicRotateHint" : "publicWarning")} onClose={() => { if (!busy) close(); }}
      error={error ? t(`lan:errors.${error}`, { defaultValue: t("lan:errors.FAILED"), min: PUBLIC_WEBUI_MIN_PASSWORD }) : null}
      footer={<Button type="submit" form="public-webui-form" variant="primary" disabled={busy}>{t(changing ? "publicSave" : "publicStart")}</Button>}>
      <form className="lan-public-form" id="public-webui-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {!changing && <Field label={t("publicPort")}>
          <Input aria-label={t("publicPort")} inputMode="numeric" value={port} disabled={busy} onChange={(event) => setPort(event.target.value)} />
        </Field>}
        <Field label={t("publicPassword")}>
          <PasswordInput aria-label={t("publicPassword")} value={password} maxLength={256} autoComplete="new-password"
            showLabel={t("publicShow")} hideLabel={t("publicHide")} disabled={busy} onChange={(event) => setPassword(event.target.value)} />
        </Field>
        <Field label={t("publicConfirm")}>
          <PasswordInput aria-label={t("publicConfirm")} value={confirm} maxLength={256} autoComplete="new-password"
            showLabel={t("publicShow")} hideLabel={t("publicHide")} disabled={busy} onChange={(event) => setConfirm(event.target.value)} />
        </Field>
        <p className="lan-address-hint">{t("publicPasswordHint", { min: PUBLIC_WEBUI_MIN_PASSWORD })}</p>
      </form>
    </LanDialog>
  );
}

function PublicAppPairDialog({ view, busy, run, close }: PublicProps & { close: () => void }) {
  const { t } = useTranslation("lan");
  const [publicUrl, setPublicUrl] = useState(view.publicUrl ?? "");
  const [validation, setValidation] = useState<string | null>(null);
  const [submittedView, setSubmittedView] = useState<PublicWebUiView | null>(null);
  const [knownDevices] = useState(() => new Set(view.devices.map((entry) => entry.id)));
  const initialized = useRef(false);
  const paired = !busy && view.appPairing == null && view.devices.some((entry) => entry.kind === "app" && !knownDevices.has(entry.id));

  useEffect(() => {
    if (!view.running || paired) close();
  }, [close, paired, view.running]);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    if (!view.publicUrl) return;
    setSubmittedView(view);
    void run({ kind: "public", action: "issueAppPairing", publicUrl: view.publicUrl });
  }, [run, view]);

  const issue = () => {
    if (busy) return;
    const normalized = normalizePublicUrl(publicUrl);
    if (!normalized) return setValidation("INVALID_PUBLIC_URL");
    setValidation(null);
    setSubmittedView(view);
    void run({ kind: "public", action: "issueAppPairing", publicUrl: normalized });
  };

  const error = validation ?? (submittedView && submittedView !== view ? view.error : null);
  const errorText = error ? t(`lan:errors.${error}`, { defaultValue: t("lan:errors.FAILED") }) : null;

  return (
    <LanDialog
      id="public-app-pair"
      title={t("publicAppPair")}
      description={t("appDescription")}
      icon={<IconSmartphone size={18} />}
      onClose={close}
      error={errorText}
      footer={view.appPairing ? (
        <p className="lan-pair-waiting" role="status">
          <span className="lan-pair-waiting-dot" aria-hidden="true" />
          {t("waiting")}
        </p>
      ) : null}
    >
      <form
        className="lan-public-form"
        onSubmit={(event) => {
          event.preventDefault();
          issue();
        }}
      >
        <Field label={t("publicUrlLabel")}>
          <Input
            aria-label={t("publicUrlLabel")}
            aria-invalid={validation ? "true" : undefined}
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={t("publicUrlPlaceholder")}
            value={publicUrl}
            disabled={busy}
            onChange={(event) => {
              setPublicUrl(event.target.value);
              if (validation) setValidation(null);
            }}
          />
        </Field>
        <p className="lan-address-hint">{t("publicUrlHint")}</p>
        <Button type="submit" size="sm" variant="primary" disabled={busy || !publicUrl.trim()}>
          {t("publicGenerateQr")}
        </Button>
      </form>
      {view.appPairing ? (
        <AppPairing
          pairing={view.appPairing}
          localOnly={false}
          busy={busy}
          error={errorText}
          issue={issue}
          reset={() => void run({ kind: "public", action: "resetAppKey" }).then((done) => { if (done && normalizePublicUrl(publicUrl)) issue(); })}
        />
      ) : null}
    </LanDialog>
  );
}

export function PublicWebUiSection({ view, busy, run }: PublicProps) {
  const { t } = useTranslation("lan");
  const [editing, setEditing] = useState(false);
  const [pairingApp, setPairingApp] = useState(false);
  const upstream = `http://127.0.0.1:${view.port}`;
  return (
    <SettingsCard title={t("publicTitle")} caption={t("publicCaption")}>
      <SettingsRow title={t("publicEnable")} description={t("publicHelp")}
        detail={view.enabled && !view.running ? t("statusNotRunning") : undefined}>
        <SettingsToggle label={t("publicEnable")} checked={view.enabled} busy={busy}
          onChange={() => view.enabled ? void run({ kind: "public", action: "stop" }) : setEditing(true)} />
      </SettingsRow>
      {view.running && <>
        <div className="lan-address">
          <span className="lan-address-icon" aria-hidden="true"><IconWifi size={18} /></span>
          <div className="lan-address-copy">
            <div className="lan-address-label">{t("publicUpstream")}</div>
            <code className="lan-address-url">{upstream}</code>
            <div className="lan-address-hint">{t("publicProxyHint")}</div>
          </div>
          <CopyButton text={upstream} />
        </div>
        <SettingsRow title={t("publicAppPair")} description={t("publicAppPairHelp")}>
          <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => setPairingApp(true)}>
            <IconSmartphone size={14} aria-hidden="true" />
            {t("publicAppPairAction")}
          </Button>
        </SettingsRow>
        <SettingsRow title={t("publicPassword")} description={t("publicRotateHint")}>
          <Button type="button" size="sm" disabled={busy} onClick={() => setEditing(true)}>{t("publicChange")}</Button>
        </SettingsRow>
        {view.devices.length > 0 && <WebUiDevices devices={view.devices} busy={busy} label={t("publicTitle")}
          revoke={(id) => void run({ kind: "public", action: "revoke", id })}
          setRoles={(id, roles) => void run({ kind: "public", action: "setRoles", id, roles })} />}
      </>}
      {view.error && !editing && !pairingApp && <p className="lan-error" role="alert">{t(`lan:errors.${view.error}`, { defaultValue: t("lan:errors.FAILED"), min: PUBLIC_WEBUI_MIN_PASSWORD })}</p>}
      {view.enabled && !view.running && <Button type="button" size="sm" disabled={busy} onClick={() => void run({ kind: "public", action: "retry" })}>{t("retry")}</Button>}
      {editing && <PasswordDialog view={view} busy={busy} run={run} close={() => setEditing(false)} />}
      {pairingApp && view.running && <PublicAppPairDialog view={view} busy={busy} run={run} close={() => setPairingApp(false)} />}
    </SettingsCard>
  );
}
