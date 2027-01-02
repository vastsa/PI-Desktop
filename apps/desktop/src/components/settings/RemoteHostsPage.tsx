/**
 * Settings destination for paired RACP-WS Hosts (another PI-Desktop or a
 * headless `aiuo-host`).
 *
 * Leads with actionable onboarding when empty (Desktop pairing path + copyable
 * `aiuo-host` command) and rich, scannable host tiles with inline removal
 * confirmation, edit, reconnect, and project launch once paired.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { APP_VERSION, isNewerVersion, type RemoteHostSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteClient } from "../../lib/client-surface";
import { remoteHostErrorKey } from "../../lib/remote-host-errors";
import { useAppStore } from "../../stores/app-store";
import { Badge, Button, TooltipButton, cx } from "../ui";
import {
  IconArrowUpRight,
  IconCheck,
  IconChevronDown,
  IconClipboard,
  IconCopy,
  IconLink,
  IconMonitor,
  IconNewProject,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconServer,
  IconShield,
  IconTrash,
  IconTriangleAlert,
} from "../icons";
import {
  RemoteHostEditDialog,
  RemoteHostPairDialog,
  displayEndpoint,
  extractPairingCode,
  type PairDialogSubmit,
} from "./RemoteHostDialogs";

const AIUO_HOST_COMMAND = "aiuo-host --host 0.0.0.0 --port 9443\naiuo-host pair";
const AIUO_HOST_UPDATE_COMMAND = "curl -fsSL https://raw.githubusercontent.com/vastsa/PI-Desktop/main/scripts/install-aiuo-host.sh | bash";

function isHeadlessHostOutdated(host: RemoteHostSummary): boolean {
  return (
    host.connected &&
    (host.serverKind === "aiuo-host" || host.serverKind === "pi-host") &&
    isNewerVersion(APP_VERSION, host.serverVersion)
  );
}

function remoteHostStatusKey(host: RemoteHostSummary) {
  if (host.status === "connecting") return "settings.remoteHosts.statusConnecting";
  if (host.status === "reconnecting") return "settings.remoteHosts.statusReconnecting";
  if (host.status === "action-required") return "settings.remoteHosts.statusActionRequired";
  return host.connected ? "settings.remoteHosts.statusOnline" : "settings.remoteHosts.statusOffline";
}

function hostKindLabel(host: RemoteHostSummary): string | null {
  if (host.serverKind === "desktop") return "PI-Desktop";
  if (host.serverKind === "aiuo-host" || host.serverKind === "pi-host") return host.serverKind;
  return null;
}

function PairingGuideCards({ onOpenLanSettings }: { onOpenLanSettings: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(AIUO_HOST_COMMAND);
      setCopied(true);
    } catch { /* ignore clipboard denial */ }
  };

  return (
    <div className="settings-remote-host-guides">
      <section className="settings-remote-host-guide-card">
        <div className="settings-remote-host-guide-head">
          <span className="settings-remote-host-guide-icon" aria-hidden="true">
            <IconMonitor size={16} />
          </span>
          <h4 className="settings-remote-host-guide-title">{t("settings.remoteHosts.guideDesktopTitle")}</h4>
        </div>
        <p className="settings-remote-host-guide-path">{t("settings.remoteHosts.guideDesktopSteps")}</p>
        <div className="settings-remote-host-guide-foot">
          <Button type="button" variant="ghost" size="sm" onClick={onOpenLanSettings}>
            <span>{t("settings.remoteHosts.openLanSettings")}</span>
            <IconArrowUpRight size={13} aria-hidden="true" />
          </Button>
        </div>
      </section>

      <section className="settings-remote-host-guide-card">
        <div className="settings-remote-host-guide-head">
          <span className="settings-remote-host-guide-icon" aria-hidden="true">
            <IconServer size={16} />
          </span>
          <h4 className="settings-remote-host-guide-title">{t("settings.remoteHosts.guideServerTitle")}</h4>
        </div>
        <div className="settings-remote-host-command">
          <pre><code>{AIUO_HOST_COMMAND}</code></pre>
          <TooltipButton
            type="button"
            className="settings-remote-host-command-copy"
            tooltip={copied ? t("lan:copied") : t("lan:copy")}
            ariaLabel={copied ? t("lan:copied") : t("lan:copy")}
            onClick={() => void copyCommand()}
          >
            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          </TooltipButton>
        </div>
      </section>
    </div>
  );
}

export function RemoteHostsPage() {
  const { t } = useTranslation();
  const { t: remoteT } = useTranslation("remote");
  const alive = useRef(true);
  const refreshGeneration = useRef(0);
  const showToast = useAppStore((state) => state.showToast);
  const openProject = useAppStore((state) => state.openProject);
  const setSettingsTab = useAppStore((state) => state.setSettingsTab);

  const [hosts, setHosts] = useState<RemoteHostSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [pairDialog, setPairDialog] = useState<{ manual: boolean; code: string } | null>(null);
  const [pairing, setPairing] = useState(false);
  const [editingHost, setEditingHost] = useState<RemoteHostSummary | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  const pairTriggerRef = useRef<HTMLButtonElement>(null);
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
      setError(t(remoteHostErrorKey(caught)));
    }
  }, [t]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const unsubscribe = api.onSessionsChanged(() => void refresh());
    return () => { alive.current = false; refreshGeneration.current++; unsubscribe(); };
  }, [refresh]);

  const busy = pairing || savingEdit;

  useEffect(() => {
    if (pairDialog || busy) return;
    const trigger = pendingFocus.current;
    if (!trigger) return;
    pendingFocus.current = null;
    trigger.focus();
  }, [pairDialog, busy]);

  const openPair = async (manual = false) => {
    let initialCode = "";
    if (!manual) {
      try {
        const clip = (await navigator.clipboard.readText()).trim();
        if (extractPairingCode(clip)) initialCode = clip;
      } catch { /* clipboard read is optional */ }
    }
    setPairDialog({ manual, code: initialCode });
  };

  const closePairDialog = useCallback(() => {
    pendingFocus.current = pairTriggerRef.current;
    setPairDialog(null);
  }, []);

  const submitPair = useCallback(
    async ({ url, pairingToken, label }: PairDialogSubmit) => {
      setPairing(true);
      try {
        const result = await api.pairRemoteHost({ url, pairingToken, label });
        showToast(t("settings.remoteHosts.pairSucceeded", { label: result.host.label }), { variant: "info" });
        closePairDialog();
        await refresh();
      } catch (caught) {
        const message = t(remoteHostErrorKey(caught));
        showToast(t("settings.remoteHosts.pairFailed", { message }), { variant: "error" });
      } finally {
        setPairing(false);
      }
    },
    [closePairDialog, refresh, showToast, t],
  );

  const submitEdit = useCallback(
    async ({ hostKey, label, endpoint }: { hostKey: string; label: string; endpoint: string }) => {
      setSavingEdit(true);
      try {
        const result = await api.updateRemoteHost({ hostKey, label, endpoint });
        showToast(t("settings.remoteHosts.updated", { label: result.host.label }), { variant: "info" });
        setEditingHost(null);
        await refresh();
      } catch (caught) {
        const message = t(remoteHostErrorKey(caught));
        showToast(t("settings.remoteHosts.updateFailed", { message }), { variant: "error" });
      } finally {
        setSavingEdit(false);
      }
    },
    [refresh, showToast, t],
  );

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

  const remove = async (host: RemoteHostSummary) => {
    setRemoving(host.hostKey);
    try {
      await api.removeRemoteHost(host.hostKey);
      setConfirmRemove(null);
      showToast(t("settings.remoteHosts.removed", { label: host.label }), { variant: "info" });
      await refresh();
    } catch (caught) {
      const message = t(remoteHostErrorKey(caught));
      showToast(t("settings.remoteHosts.removeFailed", { message }), { variant: "error" });
    } finally {
      setRemoving(null);
    }
  };

  const copyUpdateCommand = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(AIUO_HOST_UPDATE_COMMAND);
      showToast(t("settings.remoteHosts.updateCommandCopied"), { variant: "info" });
    } catch { /* ignore clipboard denial */ }
  }, [showToast, t]);

  const hasHosts = Boolean(hosts && hosts.length > 0);
  const openLanSettings = () => setSettingsTab("system");

  return (
    <div className="settings-stack settings-remote-hosts-page">
      {error && hosts !== null ? (
        <div className="settings-remote-host-banner is-error" role="alert">
          <IconTriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {hasHosts ? (
        <section className="settings-card-block">
          <div className="settings-card-heading-row settings-remote-host-add-heading">
            <div className="settings-remote-host-section-title">
              <h3 className="settings-card-heading">{t("settings.remoteHosts.pairedTitle")}</h3>
              <span className="settings-remote-host-count">{hosts!.length}</span>
            </div>
            <div className="settings-remote-host-add-actions">
              <Button
                ref={pairTriggerRef}
                id="remote-host-add-pair"
                type="button"
                variant="primary"
                aria-haspopup="dialog"
                onClick={() => void openPair(false)}
                disabled={busy}
              >
                <span className="settings-remote-host-add-button-content">
                  <IconPlus size={14} aria-hidden="true" />
                  <span>{t("settings.remoteHosts.addPair")}</span>
                </span>
              </Button>
            </div>
          </div>
        </section>
      ) : null}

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
          <div className="settings-remote-host-onboarding">
            <div className="settings-remote-host-hero" role="status">
              <div className="settings-remote-host-hero-icons" aria-hidden="true">
                <span className="settings-remote-host-hero-glyph"><IconMonitor size={20} /></span>
                <span className="settings-remote-host-hero-link"><IconLink size={14} /></span>
                <span className="settings-remote-host-hero-glyph"><IconServer size={20} /></span>
              </div>
              <h3 className="settings-remote-host-hero-title">{t("settings.remoteHosts.emptyTitle")}</h3>
              <p className="settings-remote-host-hero-body">{t("settings.remoteHosts.emptySubtitle")}</p>
              <div className="settings-remote-host-hero-actions">
                <Button
                  ref={pairTriggerRef}
                  id="remote-host-add-pair"
                  type="button"
                  variant="primary"
                  aria-haspopup="dialog"
                  onClick={() => void openPair(false)}
                  disabled={busy}
                >
                  <span className="settings-remote-host-add-button-content">
                    <IconClipboard size={14} aria-hidden="true" />
                    <span>{t("settings.remoteHosts.pairWithCode")}</span>
                  </span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  aria-haspopup="dialog"
                  onClick={() => void openPair(true)}
                  disabled={busy}
                >
                  {t("settings.remoteHosts.useManualUrl")}
                </Button>
              </div>
            </div>

            <div className="settings-remote-host-guide-section">
              <h4 className="settings-remote-host-guide-heading">{t("settings.remoteHosts.howToGetCode")}</h4>
              <PairingGuideCards onOpenLanSettings={openLanSettings} />
            </div>
          </div>
        ) : (
          hosts.map((host) => {
            const kind = hostKindLabel(host);
            const extraEndpoints = (host.endpoints?.length ?? 0) > 1 ? host.endpoints!.length - 1 : 0;
            const statusTone = host.connected ? "success" : host.status === "action-required" ? "warning" : "neutral";
            const confirming = confirmRemove === host.hostKey;
            const isRemoving = removing === host.hostKey;
            const isReconnecting = reconnecting === host.hostKey;
            const updateAvailable = isHeadlessHostOutdated(host);
            return (
              <article
                key={host.hostKey}
                className={cx("settings-remote-host-card", host.legacySsh && "is-legacy")}
                role="listitem"
              >
                <div className="settings-remote-host-avatar" aria-hidden="true">
                  {host.legacySsh
                    ? <IconTriangleAlert size={18} />
                    : host.serverKind === "desktop"
                      ? <IconMonitor size={18} />
                      : <IconServer size={18} />}
                  <span
                    className={cx(
                      "settings-remote-host-pulse",
                      host.connected && "is-online",
                      (host.status === "connecting" || host.status === "reconnecting") && "is-connecting",
                      host.status === "action-required" && "is-warning",
                    )}
                  />
                </div>

                <div className="settings-remote-host-copy">
                  <div className="settings-remote-host-title-row">
                    <span className="settings-remote-host-name">{host.label}</span>
                    <Badge tone={statusTone}>{t(remoteHostStatusKey(host))}</Badge>
                    {kind || host.serverVersion ? (
                      <span className="settings-remote-host-version">
                        {[kind, host.serverVersion ? `v${host.serverVersion.replace(/^v/, "")}` : null].filter(Boolean).join(" · ")}
                      </span>
                    ) : null}
                    {updateAvailable ? (
                      <Badge tone="warning">{t("settings.remoteHosts.updateAvailable")}</Badge>
                    ) : null}
                    {host.connected && !host.legacySsh ? (
                      <span className="settings-remote-host-encrypted" title={t("settings.remoteHosts.codeVerified")}>
                        <IconShield size={13} aria-hidden="true" />
                      </span>
                    ) : null}
                  </div>
                  <div className={cx("settings-remote-host-meta", host.legacySsh && "is-warning")}>
                    {host.legacySsh
                      ? t("settings.remoteHosts.legacySshNotice")
                      : `${displayEndpoint(host.url)}${extraEndpoints ? ` · +${extraEndpoints}` : ""}`}
                  </div>
                </div>

                <div className="settings-remote-host-card-actions">
                  {confirming ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isRemoving}
                        onClick={() => setConfirmRemove(null)}
                      >
                        {t("common.cancel")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="settings-remote-host-confirm-danger"
                        disabled={isRemoving}
                        onClick={() => void remove(host)}
                      >
                        {isRemoving ? t("settings.remoteHosts.removing") : t("settings.remoteHosts.confirmRemove")}
                      </Button>
                    </>
                  ) : (
                    <>
                      {!host.legacySsh && !isRemoteClient() ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void openProject({ remoteHostKey: host.hostKey })}
                        >
                          <IconNewProject size={14} aria-hidden="true" />
                          <span>{remoteT("newProject")}</span>
                        </Button>
                      ) : null}
                      {updateAvailable ? (
                        <TooltipButton
                          type="button"
                          className="settings-remote-host-icon-btn"
                          tooltip={t("settings.remoteHosts.copyUpdateCommand")}
                          ariaLabel={t("settings.remoteHosts.copyUpdateCommand")}
                          onClick={() => void copyUpdateCommand()}
                        >
                          <IconCopy size={15} />
                        </TooltipButton>
                      ) : null}
                      {!host.legacySsh ? (
                        <TooltipButton
                          type="button"
                          className="settings-remote-host-icon-btn"
                          tooltip={isReconnecting ? remoteT("loading") : remoteT("reconnect")}
                          ariaLabel={remoteT("reconnect")}
                          disabled={reconnecting !== null}
                          onClick={() => void reconnect(host)}
                        >
                          <IconRefresh size={15} className={cx(isReconnecting && "is-spinning")} />
                        </TooltipButton>
                      ) : null}
                      {!host.legacySsh ? (
                        <TooltipButton
                          type="button"
                          className="settings-remote-host-icon-btn"
                          tooltip={t("settings.remoteHosts.edit")}
                          ariaLabel={t("settings.remoteHosts.edit")}
                          disabled={busy}
                          onClick={() => setEditingHost(host)}
                        >
                          <IconPencil size={15} />
                        </TooltipButton>
                      ) : null}
                      <TooltipButton
                        type="button"
                        className="settings-remote-host-icon-btn is-danger"
                        tooltip={t("settings.remoteHosts.remove")}
                        ariaLabel={t("settings.remoteHosts.remove")}
                        disabled={isRemoving}
                        onClick={() => setConfirmRemove(host.hostKey)}
                      >
                        <IconTrash size={15} />
                      </TooltipButton>
                    </>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>

      {hasHosts ? (
        <div className="settings-remote-host-guide-disclosure">
          <button
            type="button"
            className="settings-remote-host-guide-toggle"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen((prev) => !prev)}
          >
            <span>{t("settings.remoteHosts.howToGetCode")}</span>
            <IconChevronDown size={15} className={cx("settings-remote-host-guide-chevron", guideOpen && "is-open")} aria-hidden="true" />
          </button>
          {guideOpen ? <PairingGuideCards onOpenLanSettings={openLanSettings} /> : null}
        </div>
      ) : null}

      {pairDialog ? (
        <RemoteHostPairDialog
          initialManual={pairDialog.manual}
          initialCode={pairDialog.code}
          busy={pairing}
          onClose={closePairDialog}
          onSubmit={submitPair}
        />
      ) : null}

      {editingHost ? (
        <RemoteHostEditDialog
          host={editingHost}
          busy={savingEdit}
          onClose={() => setEditingHost(null)}
          onSubmit={submitEdit}
        />
      ) : null}
    </div>
  );
}
