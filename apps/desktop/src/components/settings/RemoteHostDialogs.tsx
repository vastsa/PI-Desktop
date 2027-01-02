/**
 * Pair and Edit modals for RACP-WS remote hosts.
 *
 * The Pair dialog leads with the `aiuo://pair#...` code flow (instant client-side
 * preview, expiry check, one-click clipboard paste, and auto-suggested name) and
 * progressively reveals the token field only when a loopback URL is entered.
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RemoteHostSummary } from "@pi-desktop/shared";
import {
  Button,
  Field,
  Input,
  OverlayBackdrop,
  TooltipButton,
  portalOverlay,
} from "../ui";
import {
  IconClipboard,
  IconClose,
  IconLink,
  IconPencil,
  IconShield,
  IconTriangleAlert,
} from "../icons";

const PAIRING_PREFIX = "aiuo://pair#";

type ParsedPairingCode = {
  endpoints: string[];
  hostId: string;
  hostPublicKey: string;
  pairingToken: string;
  expiresAt: string;
};

function decodeBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const raw = atob(padded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function parsePairingUri(uri: string): ParsedPairingCode | null {
  if (!uri.startsWith(PAIRING_PREFIX)) return null;
  const payload = decodeBase64Url(uri.slice(PAIRING_PREFIX.length));
  if (!payload) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    const { endpoints, hostId, hostPublicKey, pairingToken, expiresAt } = value;
    const keyBytes = typeof hostPublicKey === "string" ? decodeBase64Url(hostPublicKey) : null;
    if (
      value.v !== 1
      || !Array.isArray(endpoints)
      || endpoints.length === 0
      || !endpoints.every((url) => typeof url === "string" && /^wss?:\/\//.test(url))
      || typeof hostId !== "string"
      || !keyBytes
      || keyBytes.length !== 32
      || typeof pairingToken !== "string"
      || typeof expiresAt !== "string"
    ) {
      return null;
    }
    return {
      endpoints: endpoints as string[],
      hostId,
      hostPublicKey: hostPublicKey as string,
      pairingToken,
      expiresAt,
    };
  } catch {
    return null;
  }
}

export function extractPairingCode(value: string): ParsedPairingCode | null {
  const match = /aiuo:\/\/pair#[A-Za-z0-9_-]+/.exec(value);
  return match ? parsePairingUri(match[0]) : null;
}

export function displayEndpoint(url: string): string {
  return url.replace(/^ws:\/\//i, "").replace(/\/v1\/racp\/ws$/i, "");
}

function defaultLabelForEndpoint(url: string): string {
  try {
    const { hostname } = new URL(url);
    return hostname || "";
  } catch {
    return "";
  }
}

export type PairDialogSubmit = {
  url: string;
  pairingToken: string;
  label: string;
};

export function RemoteHostPairDialog({
  initialManual = false,
  initialCode = "",
  busy,
  onClose,
  onSubmit,
}: {
  initialManual?: boolean;
  initialCode?: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (payload: PairDialogSubmit) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [url, setUrl] = useState(initialCode);
  const [pairingToken, setPairingToken] = useState("");
  const [label, setLabel] = useState("");
  const [labelTouched, setLabelTouched] = useState(false);
  const [manual, setManual] = useState(initialManual);
  const [clipboardError, setClipboardError] = useState(false);

  const parsedCode = useMemo(() => extractPairingCode(url), [url]);
  const expired = parsedCode ? Date.parse(parsedCode.expiresAt) <= Date.now() : false;
  const looksLikeUrl = !parsedCode && /^wss?:\/\//i.test(url.trim());
  const showTokenField = manual || looksLikeUrl;
  const trimmed = url.trim();
  const unrecognized = Boolean(trimmed) && !parsedCode && !showTokenField;

  // Auto-suggest a sensible host name from the parsed address until the user types their own.
  const suggestedLabel = useMemo(() => {
    const target = parsedCode?.endpoints[0] ?? (looksLikeUrl ? trimmed : "");
    return target ? defaultLabelForEndpoint(target) : "";
  }, [parsedCode, looksLikeUrl, trimmed]);

  const effectiveLabel = labelTouched ? label : (label || suggestedLabel);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const pasteFromClipboard = async () => {
    setClipboardError(false);
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) return;
      setUrl(text);
      if (extractPairingCode(text)) setManual(false);
    } catch {
      setClipboardError(true);
    }
  };

  const canSubmit = !busy
    && Boolean(effectiveLabel.trim())
    && (parsedCode ? !expired : Boolean(trimmed && pairingToken.trim()));

  return portalOverlay(
    <OverlayBackdrop
      className="overlay settings-remote-host-add-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="dialog settings-remote-host-add-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-remote-host-add-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-remote-host-dialog-head">
          <div className="settings-remote-host-dialog-heading">
            <span className="settings-remote-host-dialog-icon" aria-hidden="true">
              <IconLink size={17} />
            </span>
            <h3
              id="settings-remote-host-add-dialog-title"
              className="settings-remote-host-add-dialog-title"
            >
              {t("settings.remoteHosts.pairDialogTitle")}
            </h3>
          </div>
          <TooltipButton
            type="button"
            className="settings-remote-host-dialog-close"
            tooltip={t("common.cancel")}
            ariaLabel={t("common.cancel")}
            disabled={busy}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>

        <form
          id="remote-host-add-panel-pair"
          aria-labelledby="settings-remote-host-add-dialog-title"
          className="settings-remote-host-form settings-remote-host-add-panel"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            void onSubmit({
              url: trimmed,
              pairingToken: parsedCode ? "" : pairingToken.trim(),
              label: effectiveLabel.trim(),
            });
          }}
        >
          <Field label={t(showTokenField ? "settings.remoteHosts.fieldUrl" : "settings.remoteHosts.fieldCode")}>
            <div className="settings-remote-host-code-row">
              <Input
                value={url}
                autoFocus
                onChange={(event) => {
                  setUrl(event.target.value);
                  setClipboardError(false);
                }}
                placeholder={t(showTokenField ? "settings.remoteHosts.fieldManualUrlPlaceholder" : "settings.remoteHosts.fieldUrlPlaceholder")}
                aria-label={t("settings.remoteHosts.fieldUrl")}
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={busy}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void pasteFromClipboard()}
              >
                <IconClipboard size={14} aria-hidden="true" />
                {t("settings.remoteHosts.paste")}
              </Button>
            </div>
          </Field>

          {parsedCode ? (
            <div
              className={expired ? "settings-remote-host-code-preview is-expired" : "settings-remote-host-code-preview"}
              role={expired ? "alert" : "status"}
            >
              {expired ? <IconTriangleAlert size={15} aria-hidden="true" /> : <IconShield size={15} aria-hidden="true" />}
              <div className="settings-remote-host-code-preview-copy">
                <span className="settings-remote-host-code-preview-endpoint">
                  {displayEndpoint(parsedCode.endpoints[0] ?? "")}
                  {parsedCode.endpoints.length > 1 ? ` (+${parsedCode.endpoints.length - 1})` : ""}
                </span>
                <span className="settings-remote-host-code-preview-note">
                  {t(expired ? "settings.remoteHosts.codeExpired" : "settings.remoteHosts.codeVerified")}
                </span>
              </div>
            </div>
          ) : unrecognized ? (
            <p className="settings-remote-host-inline-error" role="alert">
              {t("settings.remoteHosts.codeInvalid")}
            </p>
          ) : clipboardError ? (
            <p className="settings-remote-host-inline-error" role="alert">
              {t("settings.remoteHosts.clipboardUnavailable")}
            </p>
          ) : null}

          {showTokenField ? (
            <Field label={t("settings.remoteHosts.fieldPairingToken")}>
              <Input
                value={pairingToken}
                onChange={(event) => setPairingToken(event.target.value)}
                placeholder={t("settings.remoteHosts.fieldPairingTokenPlaceholder")}
                aria-label={t("settings.remoteHosts.fieldPairingToken")}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                type="password"
                disabled={busy}
              />
            </Field>
          ) : null}

          <Field label={t("settings.remoteHosts.fieldLabel")}>
            <Input
              value={effectiveLabel}
              onChange={(event) => {
                setLabelTouched(true);
                setLabel(event.target.value);
              }}
              placeholder={t("settings.remoteHosts.fieldLabelPlaceholder")}
              aria-label={t("settings.remoteHosts.fieldLabel")}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </Field>

          <div className="settings-remote-host-form-footer">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setManual((prev) => !prev)}
            >
              {t(showTokenField ? "settings.remoteHosts.usePairingCode" : "settings.remoteHosts.useManualUrl")}
            </Button>
            <div className="settings-remote-host-form-actions">
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={!canSubmit}>
                {busy ? t("settings.remoteHosts.pairing") : t("settings.remoteHosts.pair")}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </OverlayBackdrop>,
  );
}

export function RemoteHostEditDialog({
  host,
  busy,
  onClose,
  onSubmit,
}: {
  host: RemoteHostSummary;
  busy: boolean;
  onClose: () => void;
  onSubmit: (payload: { hostKey: string; label: string; endpoint: string }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(host.label);
  const [endpoint, setEndpoint] = useState(displayEndpoint(host.url));

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const canSubmit = !busy && Boolean(label.trim()) && Boolean(endpoint.trim());

  return portalOverlay(
    <OverlayBackdrop
      className="overlay settings-remote-host-add-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="dialog settings-remote-host-add-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-remote-host-edit-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-remote-host-dialog-head">
          <div className="settings-remote-host-dialog-heading">
            <span className="settings-remote-host-dialog-icon" aria-hidden="true">
              <IconPencil size={16} />
            </span>
            <h3
              id="settings-remote-host-edit-dialog-title"
              className="settings-remote-host-add-dialog-title"
            >
              {t("settings.remoteHosts.editTitle")}
            </h3>
          </div>
          <TooltipButton
            type="button"
            className="settings-remote-host-dialog-close"
            tooltip={t("common.cancel")}
            ariaLabel={t("common.cancel")}
            disabled={busy}
            onClick={onClose}
          >
            <IconClose size={16} />
          </TooltipButton>
        </div>

        <form
          id="remote-host-edit-panel"
          aria-labelledby="settings-remote-host-edit-dialog-title"
          className="settings-remote-host-form settings-remote-host-add-panel"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            void onSubmit({ hostKey: host.hostKey, label: label.trim(), endpoint: endpoint.trim() });
          }}
        >
          <div className="settings-remote-host-form-row">
            <Field label={t("settings.remoteHosts.fieldLabel")}>
              <Input
                value={label}
                autoFocus
                onChange={(event) => setLabel(event.target.value)}
                aria-label={t("settings.remoteHosts.fieldLabel")}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
            </Field>
            <Field label={t("settings.remoteHosts.fieldAddress")}>
              <Input
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                aria-label={t("settings.remoteHosts.fieldAddress")}
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={busy}
              />
            </Field>
          </div>
          <div className="settings-remote-host-code-preview">
            <IconShield size={15} aria-hidden="true" />
            <span className="settings-remote-host-code-preview-note">
              {t("settings.remoteHosts.editPinHint")}
            </span>
          </div>
          <div className="settings-remote-host-form-actions">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {busy ? t("settings.remoteHosts.saving") : t("common.save")}
            </Button>
          </div>
        </form>
      </div>
    </OverlayBackdrop>,
  );
}
