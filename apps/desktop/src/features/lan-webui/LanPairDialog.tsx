import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LanAdminView } from "@pi-desktop/shared";
import { Button, SegmentedControl, cx } from "../../components/ui";
import { IconCheck, IconCopy, IconRefresh, IconSmartphone } from "../../components/icons";
import { LanDialog } from "./LanDialog";
import { pairingQr, qrPath } from "./pairing-qr";
import { useCountdown } from "./use-lan-webui-admin";

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useTranslation("lan");
  const [feedback, setFeedback] = useState<"copied" | "copyFailed" | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);

  return (
    <Button
      type="button"
      size="sm"
      aria-live="polite"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setFeedback("copied");
        } catch {
          setFeedback("copyFailed");
        }
      }}
    >
      {feedback === "copied" ? <IconCheck size={14} aria-hidden="true" /> : <IconCopy size={14} aria-hidden="true" />}
      {feedback ? t(feedback) : label ?? t("copy")}
    </Button>
  );
}

function QrCode({ qr, label }: { qr: ReturnType<typeof qrPath>; label: string }) {
  return (
    <svg className="lan-pair-qr" role="img" aria-label={label} viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges">
      <rect width={qr.size} height={qr.size} />
      <path d={qr.path} />
    </svg>
  );
}

export type PairTarget = "browser" | "app";

/** The encrypted pairing code for the phone app. Scanning it is the only step. */
export function AppPairing({ pairing, localOnly, busy, error, issue, reset }: {
  pairing: LanAdminView["appPairing"];
  localOnly: boolean;
  busy: boolean;
  error: string | null;
  issue: () => void;
  reset: () => void;
}) {
  const { t } = useTranslation("lan");
  const seconds = useCountdown(pairing?.expiresAt);
  const [confirming, setConfirming] = useState(false);
  const uri = pairing && !busy && seconds > 0 ? pairing.uri : null;
  const qr = useMemo(() => uri ? qrPath(uri) : null, [uri]);
  return (
    <div className="lan-pair-app">
      {qr ? <QrCode qr={qr} label={t("appQrLabel")} /> : null}
      <p>{localOnly ? t("appLocalOnly") : t("appScan")}</p>
      <div className="lan-code-meta">
        <span role={uri ? undefined : "status"}>
          {uri ? t("codeExpiresIn", { seconds }) : busy ? t("codeLoading") : !error ? t("codeExpired") : null}
        </span>
        {uri ? <CopyButton key={uri} text={uri} label={t("copyCode")} /> : null}
        <Button type="button" size="sm" variant="ghost" aria-disabled={busy || undefined} onClick={busy ? undefined : issue}>
          <IconRefresh size={14} aria-hidden="true" />
          {t("newCode")}
        </Button>
      </div>
      <div className="lan-pair-reset">
        <span>{confirming ? t("appResetConfirm") : t("appResetHelp")}</span>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => {
          if (confirming) reset();
          setConfirming(!confirming);
        }}>
          {confirming ? t("appResetNow") : t("appReset")}
        </Button>
      </div>
    </div>
  );
}

export function LanPairDialog({ origin, code, appPairing, target, setTarget, resetApps, busy, error, issueCode, onClose }: {
  origin: string;
  code: LanAdminView["code"];
  appPairing: LanAdminView["appPairing"];
  target: PairTarget;
  setTarget: (target: PairTarget) => void;
  resetApps: () => void;
  busy: boolean;
  error: string | null;
  issueCode: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("lan");
  const seconds = useCountdown(code?.expiresAt);
  const value = code && !busy && seconds > 0 ? code.value : null;
  const qr = useMemo(() => value ? pairingQr(origin, value) : null, [origin, value]);
  const app = target === "app";
  const digits = (value ?? "······").split("");

  return (
    <LanDialog
      id="lan-pair"
      title={t("pairTitle")}
      description={t(app ? "appDescription" : "pairDescription")}
      icon={<IconSmartphone size={18} />}
      onClose={onClose}
      error={error}
      footer={(app ? appPairing : value) ? (
        <p className="lan-pair-waiting" role="status">
          <span className="lan-pair-waiting-dot" aria-hidden="true" />
          {t("waiting")}
        </p>
      ) : null}
    >
      <SegmentedControl<PairTarget>
        label={t("pairTarget")}
        value={target}
        disabled={busy}
        options={[{ value: "browser", label: t("pairBrowser") }, { value: "app", label: t("pairApp") }]}
        onChange={setTarget}
      />
      {app ? (
        <AppPairing pairing={appPairing} localOnly={new URL(origin).hostname === "127.0.0.1"} busy={busy} error={error} issue={issueCode} reset={resetApps} />
      ) : <div className="lan-pair-content">
        {qr ? (
          <div className="lan-pair-scan">
            <QrCode qr={qr} label={t("pairQrLabel")} />
            <p>{t("pairScan")}</p>
          </div>
        ) : null}
        <ol className="lan-pair-steps" role="list">
          <li className="lan-pair-step">
            <span className="lan-pair-step-number" aria-hidden="true">1</span>
            <div className="lan-pair-step-body">
              <p className="lan-pair-step-title">{t("pairStepOpen")}</p>
              <div className="lan-pair-url">
                <code className="lan-pair-url-text">{origin}</code>
                <CopyButton text={origin} />
              </div>
            </div>
          </li>
          <li className="lan-pair-step">
            <span className="lan-pair-step-number" aria-hidden="true">2</span>
            <div className="lan-pair-step-body">
              <p className="lan-pair-step-title">{t("pairStepCode")}</p>
              <span className="sr-only" aria-live="polite">{value ? digits.join(" ") : ""}</span>
              <div className={cx("lan-code", !value && "is-expired")} aria-hidden="true">
                {digits.map((digit, index) => <span key={index} className="lan-code-digit">{digit}</span>)}
              </div>
              <div className="lan-code-meta">
                {value ? <span>{t("codeExpiresIn", { seconds })}</span> : (
                  <span role="status">{busy ? t("codeLoading") : !error ? t("codeExpired") : null}</span>
                )}
                {value ? <CopyButton key={value} text={value} label={t("copyCode")} /> : null}
                <Button type="button" size="sm" variant="ghost" aria-disabled={busy || undefined} onClick={busy ? undefined : issueCode}>
                  <IconRefresh size={14} aria-hidden="true" />
                  {t("newCode")}
                </Button>
              </div>
            </div>
          </li>
        </ol>
      </div>}
    </LanDialog>
  );
}
