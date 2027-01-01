/**
 * Settings destination for paired RACP-WS Hosts (another PI-Desktop or a
 * headless `pi-host`).
 *
 * Inventory of `<dataDir>/remote-hosts.json` plus direct RACP-WS pairing
 * (`aiuo://pair#...` Noise pairing code, or a loopback RACP URL + token),
 * host editing (label / endpoint address while preserving the pinned Host key),
 * reconnection, project opening, and removal.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RemoteHostSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteClient } from "../../lib/client-surface";
import { remoteHostErrorKey } from "../../lib/remote-host-errors";
import { useAppStore } from "../../stores/app-store";
import {
  OverlayBackdrop,
  Badge,
  Button,
  Field,
  Input,
  cx,
  portalOverlay,
} from "../ui";
import { IconLink } from "../icons";

type PairForm = {
  url: string;
  pairingToken: string;
  label: string;
};

type EditForm = {
  hostKey: string;
  label: string;
  endpoint: string;
};

/** A code from PI-Desktop or `pi-host pair` already holds the endpoints, Host key, and token. */
const isPairingCode = (value: string) => /aiuo:\/\/pair#[A-Za-z0-9_-]+/.test(value);

const EMPTY_FORM: PairForm = { url: "", pairingToken: "", label: "" };

function remoteHostStatusKey(host: RemoteHostSummary) {
  if (host.status === "connecting") return "settings.remoteHosts.statusConnecting";
  if (host.status === "reconnecting") return "settings.remoteHosts.statusReconnecting";
  if (host.status === "action-required") return "settings.remoteHosts.statusActionRequired";
  return host.connected ? "settings.remoteHosts.statusOnline" : "settings.remoteHosts.statusOffline";
}

function displayEndpoint(url: string): string {
  return url.replace(/^ws:\/\//, "").replace(/\/v1\/racp\/ws$/, "");
}

function hostMetaLine(host: RemoteHostSummary, legacyHint: string): string {
  if (host.legacySsh) return legacyHint;
  const parts = [displayEndpoint(host.url)];
  if (host.serverVersion) parts.push(`v${host.serverVersion.replace(/^v/, "")}`);
  return parts.join(" · ");
}

export function RemoteHostsPage() {
  const { t } = useTranslation();
  const { t: remoteT } = useTranslation("remote");
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const alive = useRef(true);
  const refreshGeneration = useRef(0);
  const showToast = useAppStore((state) => state.showToast);
  const openProject = useAppStore((state) => state.openProject);
  const [hosts, setHosts] = useState<RemoteHostSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<PairForm>(EMPTY_FORM);
  const [pairing, setPairing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const pairAddActionRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef<HTMLButtonElement | null>(null);

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    try {
      const result = await api.listRemoteHosts();
      if (!alive.current || generation !== refreshGeneration.current) return;
      setHosts(result.hosts);
      setError(null);
    } catch (caught) {
      if (!alive.current || generation !== refreshGeneration.current) return;
      const message = t(remoteHostErrorKey(caught));
      setError(message);
    }
  }, [t]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const unsubscribe = api.onSessionsChanged(() => void refresh());
    return () => { alive.current = false; refreshGeneration.current++; unsubscribe(); };
  }, [refresh]);

  const closePairDialog = useCallback(() => {
    pendingFocus.current = pairAddActionRef.current;
    setPairOpen(false);
    setForm(EMPTY_FORM);
  }, []);

  const closeEditDialog = useCallback(() => {
    setEditForm(null);
  }, []);

  const reconnect = async (host: RemoteHostSummary) => {
    if (reconnecting) return;
    setReconnecting(host.hostKey);
    setError(null);
    try {
      await api.reconnectRemoteHost(host.hostKey);
      if (alive.current) await refresh();
    } catch (caught) {
      if (alive.current) setError(t(remoteHostErrorKey(caught)));
    } finally {
      if (alive.current) setReconnecting(null);
    }
  };

  const submitPair = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const url = form.url.trim();
      const pairingToken = form.pairingToken.trim();
      const label = form.label.trim();
      if (!url || (!pairingToken && !isPairingCode(url)) || !label) return;
      setPairing(true);
      try {
        const result = await api.pairRemoteHost({ url, pairingToken, label });
        showToast(t("settings.remoteHosts.pairSucceeded", { label: result.host.label }), {
          variant: "info",
        });
        closePairDialog();
        await refresh();
      } catch (caught) {
        const message = t(remoteHostErrorKey(caught));
        showToast(t("settings.remoteHosts.pairFailed", { message }), { variant: "error" });
      } finally {
        setPairing(false);
      }
    },
    [closePairDialog, form, refresh, showToast, t],
  );

  const submitEdit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!editForm) return;
      const label = editForm.label.trim();
      const endpoint = editForm.endpoint.trim();
      if (!label || !endpoint) return;
      setSavingEdit(true);
      try {
        const result = await api.updateRemoteHost({
          hostKey: editForm.hostKey,
          label,
          endpoint,
        });
        showToast(t("settings.remoteHosts.updated", { label: result.host.label }), {
          variant: "info",
        });
        closeEditDialog();
        await refresh();
      } catch (caught) {
        const message = t(remoteHostErrorKey(caught));
        showToast(t("settings.remoteHosts.updateFailed", { message }), { variant: "error" });
      } finally {
        setSavingEdit(false);
      }
    },
    [closeEditDialog, editForm, refresh, showToast, t],
  );

  const remove = useCallback(
    async (host: RemoteHostSummary) => {
      setRemoving(host.hostKey);
      try {
        await api.removeRemoteHost(host.hostKey);
        showToast(t("settings.remoteHosts.removed", { label: host.label }), {
          variant: "info",
        });
        await refresh();
      } catch (caught) {
        const message = t(remoteHostErrorKey(caught));
        showToast(t("settings.remoteHosts.removeFailed", { message }), { variant: "error" });
      } finally {
        setRemoving(null);
      }
    },
    [refresh, showToast, t],
  );

  const busy = pairing || savingEdit;

  useEffect(() => {
    if (pairOpen || busy) return;
    const trigger = pendingFocus.current;
    if (!trigger) return;
    pendingFocus.current = null;
    trigger.focus();
  }, [pairOpen, busy]);

  useEffect(() => {
    if (!pairOpen && !editForm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      if (editForm) closeEditDialog();
      else if (pairOpen) closePairDialog();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pairOpen, editForm, busy, closeEditDialog, closePairDialog]);

  const pairSubmitDisabled =
    pairing || !form.url.trim() || (!form.pairingToken.trim() && !isPairingCode(form.url)) || !form.label.trim();
  const editSubmitDisabled =
    savingEdit || !editForm?.label.trim() || !editForm?.endpoint.trim();

  return (
    <div className="settings-stack">
      {error && hosts !== null && <p role="alert">{error}</p>}
      <section className="settings-card-block">
        <div className="settings-card-heading-row settings-remote-host-add-heading">
          <h3 className="settings-card-heading">{t("settings.remoteHosts.addTitle")}</h3>
          <div className="settings-remote-host-add-actions">
            <Button
              ref={pairAddActionRef}
              id="remote-host-add-pair"
              type="button"
              variant="primary"
              aria-haspopup="dialog"
              onClick={() => setPairOpen(true)}
              disabled={busy}
            >
              <span className="settings-remote-host-add-button-content">
                <IconLink size={14} />
                <span>{t("settings.remoteHosts.addPair")}</span>
              </span>
            </Button>
          </div>
        </div>
      </section>
      <div
        className="settings-remote-host-list"
        role="list"
        aria-busy={hosts === null || removing !== null}
      >
        {error && hosts === null ? (
          <div className="settings-remote-host-empty" role="alert">
            {t("settings.remoteHosts.listError")}
            <span className="settings-remote-host-empty-detail">{error}</span>
          </div>
        ) : hosts === null ? (
          <div className="settings-remote-host-empty" role="status">
            {t("settings.remoteHosts.loading")}
          </div>
        ) : hosts.length === 0 ? (
          <div className="settings-remote-host-empty" role="status">
            {t("settings.remoteHosts.empty")}
          </div>
        ) : (
          hosts.map((host) => (
            <article key={host.hostKey} className="settings-remote-host-card" role="listitem">
              <span
                className={cx(
                  "settings-remote-host-pulse",
                  host.connected && "is-online",
                )}
                aria-hidden="true"
              />
              <div className="settings-remote-host-copy">
                <div className="settings-remote-host-name">{host.label}</div>
                <div className="settings-remote-host-meta">
                  {hostMetaLine(host, t("settings.remoteHosts.legacySshNotice"))}
                </div>
              </div>
              <span className="settings-remote-host-card-actions">
                <Badge tone={host.connected ? "success" : host.status === "action-required" ? "warning" : "neutral"}>
                  {t(remoteHostStatusKey(host))}
                </Badge>
                {!host.legacySsh && !isRemoteClient() ? (
                  <Button variant="secondary" onClick={() => void openProject({ remoteHostKey: host.hostKey })}>
                    {remoteT("newProject")}
                  </Button>
                ) : null}
                {!host.legacySsh ? (
                  <Button
                    variant="ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => setEditForm({ hostKey: host.hostKey, label: host.label, endpoint: displayEndpoint(host.url) })}
                  >
                    {t("settings.remoteHosts.edit")}
                  </Button>
                ) : null}
                {!host.legacySsh ? (
                  <Button variant="ghost" disabled={reconnecting !== null} onClick={() => void reconnect(host)}>
                    {reconnecting === host.hostKey ? remoteT("loading") : remoteT("reconnect")}
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  type="button"
                  disabled={removing === host.hostKey}
                  onClick={() => void remove(host)}
                >
                  {removing === host.hostKey
                    ? t("settings.remoteHosts.removing")
                    : t("settings.remoteHosts.remove")}
                </Button>
              </span>
            </article>
          ))
        )}
      </div>

      {pairOpen &&
        portalOverlay(
          <OverlayBackdrop
            className="overlay settings-remote-host-add-overlay"
            role="presentation"
            onClick={(event) => {
              if (event.target === event.currentTarget && !busy) closePairDialog();
            }}
          >
            <div
              className="dialog settings-remote-host-add-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="settings-remote-host-add-dialog-title"
              onClick={(event) => event.stopPropagation()}
            >
              <h3
                id="settings-remote-host-add-dialog-title"
                className="settings-remote-host-add-dialog-title"
              >
                {t("settings.remoteHosts.addTitle")} · {t("settings.remoteHosts.addPair")}
              </h3>
              <form
                id="remote-host-add-panel-pair"
                aria-labelledby="settings-remote-host-add-dialog-title"
                className="settings-remote-host-form settings-remote-host-add-panel"
                onSubmit={submitPair}
              >
                <div className="settings-remote-host-form-row">
                  <Field label={t("settings.remoteHosts.fieldLabel")}>
                    <Input
                      value={form.label}
                      autoFocus
                      onChange={(event) =>
                        setForm((prev) => ({ ...prev, label: event.target.value }))
                      }
                      placeholder={t("settings.remoteHosts.fieldLabelPlaceholder")}
                      aria-label={t("settings.remoteHosts.fieldLabel")}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={pairing}
                    />
                  </Field>
                  <Field label={t("settings.remoteHosts.fieldUrl")}>
                    <Input
                      value={form.url}
                      onChange={(event) =>
                        setForm((prev) => ({ ...prev, url: event.target.value }))
                      }
                      placeholder={t("settings.remoteHosts.fieldUrlPlaceholder")}
                      aria-label={t("settings.remoteHosts.fieldUrl")}
                      inputMode="url"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      disabled={pairing}
                    />
                  </Field>
                </div>
                {isPairingCode(form.url) ? null : (
                  <Field label={t("settings.remoteHosts.fieldPairingToken")}>
                    <Input
                      value={form.pairingToken}
                      onChange={(event) =>
                        setForm((prev) => ({ ...prev, pairingToken: event.target.value }))
                      }
                      placeholder={t("settings.remoteHosts.fieldPairingTokenPlaceholder")}
                      aria-label={t("settings.remoteHosts.fieldPairingToken")}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      type="password"
                      disabled={pairing}
                    />
                  </Field>
                )}
                <div className="settings-remote-host-form-actions">
                  <Button type="button" variant="ghost" disabled={pairing} onClick={closePairDialog}>
                    {t("common.cancel")}
                  </Button>
                  <Button type="submit" variant="primary" disabled={pairSubmitDisabled}>
                    {pairing
                      ? t("settings.remoteHosts.pairing")
                      : t("settings.remoteHosts.pair")}
                  </Button>
                </div>
              </form>
            </div>
          </OverlayBackdrop>,
        )}

      {editForm &&
        portalOverlay(
          <OverlayBackdrop
            className="overlay settings-remote-host-add-overlay"
            role="presentation"
            onClick={(event) => {
              if (event.target === event.currentTarget && !busy) closeEditDialog();
            }}
          >
            <div
              className="dialog settings-remote-host-add-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="settings-remote-host-edit-dialog-title"
              onClick={(event) => event.stopPropagation()}
            >
              <h3
                id="settings-remote-host-edit-dialog-title"
                className="settings-remote-host-add-dialog-title"
              >
                {t("settings.remoteHosts.editTitle")}
              </h3>
              <form
                id="remote-host-edit-panel"
                aria-labelledby="settings-remote-host-edit-dialog-title"
                className="settings-remote-host-form settings-remote-host-add-panel"
                onSubmit={submitEdit}
              >
                <div className="settings-remote-host-form-row">
                  <Field label={t("settings.remoteHosts.fieldLabel")}>
                    <Input
                      value={editForm.label}
                      autoFocus
                      onChange={(event) =>
                        setEditForm((prev) => (prev ? { ...prev, label: event.target.value } : prev))
                      }
                      aria-label={t("settings.remoteHosts.fieldLabel")}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={savingEdit}
                    />
                  </Field>
                  <Field label={t("settings.remoteHosts.fieldAddress")}>
                    <Input
                      value={editForm.endpoint}
                      onChange={(event) =>
                        setEditForm((prev) => (prev ? { ...prev, endpoint: event.target.value } : prev))
                      }
                      aria-label={t("settings.remoteHosts.fieldAddress")}
                      inputMode="url"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      disabled={savingEdit}
                    />
                  </Field>
                </div>
                <div className="settings-remote-host-form-actions">
                  <Button type="button" variant="ghost" disabled={savingEdit} onClick={closeEditDialog}>
                    {t("common.cancel")}
                  </Button>
                  <Button type="submit" variant="primary" disabled={editSubmitDisabled}>
                    {savingEdit
                      ? t("settings.remoteHosts.saving")
                      : t("common.save")}
                  </Button>
                </div>
              </form>
            </div>
          </OverlayBackdrop>,
        )}
    </div>
  );
}
