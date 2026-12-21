import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PUBLIC_WEBUI_MIN_PASSWORD, type PublicWebUiAction, type PublicWebUiView } from "@pi-desktop/shared";
import { IconWifi } from "../../components/icons";
import { Button, Field, Input, PasswordInput, SettingsToggle } from "../../components/ui";
import { SettingsCard, SettingsRow } from "../settings/primitives";
import { LanDialog } from "./LanDialog";
import { CopyButton } from "./LanPairDialog";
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

export function PublicWebUiSection({ view, busy, run }: PublicProps) {
  const { t } = useTranslation("lan");
  const [editing, setEditing] = useState(false);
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
        <SettingsRow title={t("publicPassword")} description={t("publicRotateHint")}>
          <Button type="button" size="sm" disabled={busy} onClick={() => setEditing(true)}>{t("publicChange")}</Button>
        </SettingsRow>
        {view.devices.length > 0 && <WebUiDevices devices={view.devices} busy={busy} label={t("publicTitle")}
          revoke={(id) => void run({ kind: "public", action: "revoke", id })}
          setApprovals={(id, enabled) => void run({ kind: "public", action: "setToolApprovals", id, enabled })} />}
      </>}
      {view.error && !editing && <p className="lan-error" role="alert">{t(`lan:errors.${view.error}`, { defaultValue: t("lan:errors.FAILED"), min: PUBLIC_WEBUI_MIN_PASSWORD })}</p>}
      {view.enabled && !view.running && <Button type="button" size="sm" disabled={busy} onClick={() => void run({ kind: "public", action: "retry" })}>{t("retry")}</Button>}
      {editing && <PasswordDialog view={view} busy={busy} run={run} close={() => setEditing(false)} />}
    </SettingsCard>
  );
}
