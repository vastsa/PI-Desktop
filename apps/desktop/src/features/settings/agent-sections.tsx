import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  MAX_MAX_GLOBAL_INSTRUCTION_BYTES,
  MIN_MAX_GLOBAL_INSTRUCTION_BYTES,
  normalizeMaxGlobalInstructionBytes,
  type AgentInstructionFile,
  type AppSettings,
  type UpdateChannel,
  type UpdatePreference,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useUpdateState } from "../../hooks/use-update-state";
import { Button, Input } from "../../components/ui";
import {
  IconCheck,
  IconCircleCheck,
  IconDownload,
  IconFileText,
  IconRefresh,
} from "../../components/icons";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import {
  persistUpdateChannel,
  persistUpdatePreference,
} from "./update-preference";
import { SettingsCard, SettingsRow } from "./primitives";
import { PreviewProgramDialog } from "./PreviewProgramDialog";

const ReleaseNotesDialog = lazy(() =>
  import("../../components/ReleaseNotesDialog").then((module) => ({
    default: module.ReleaseNotesDialog,
  })),
);

function MaxGlobalInstructionBytesRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const current = normalizeMaxGlobalInstructionBytes(
    settings.maxGlobalInstructionBytes,
  );
  const [draft, setDraft] = useState(String(current));
  const showToast = useAppStore((state) => state.showToast);

  useEffect(() => {
    setDraft(String(current));
  }, [current]);

  const commit = async () => {
    const parsed = Number(draft.trim());
    const next =
      Number.isInteger(parsed) &&
      parsed >= MIN_MAX_GLOBAL_INSTRUCTION_BYTES &&
      parsed <= MAX_MAX_GLOBAL_INSTRUCTION_BYTES
        ? parsed
        : current;
    setDraft(String(next));
    if (next === current) return;
    try {
      await saveSettings({ maxGlobalInstructionBytes: next });
    } catch {
      setDraft(String(current));
      showToast(t("settings.maxGlobalInstructionBytesSaveError"), {
        variant: "error",
      });
    }
  };

  return (
    <SettingsRow
      title={t("settings.maxGlobalInstructionBytes")}
      description={t("settings.maxGlobalInstructionBytesDesc")}
    >
      <div className="settings-number-control">
        <Input
          type="number"
          min={MIN_MAX_GLOBAL_INSTRUCTION_BYTES}
          max={MAX_MAX_GLOBAL_INSTRUCTION_BYTES}
          step={1}
          inputMode="numeric"
          value={draft}
          aria-label={t("settings.maxGlobalInstructionBytes")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
    </SettingsRow>
  );
}

export function AgentInstructionsSection({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [global, setGlobal] = useState<AgentInstructionFile | null>(null);
  const [globalDraft, setGlobalDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api.getAgentInstructions().then((result) => {
      if (cancelled) return;
      setGlobal(result.global);
      setGlobalDraft(result.global.content);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const result = await api.saveAgentInstructions("global", globalDraft);
      setGlobal(result.file);
    } finally {
      setSaving(false);
    }
  };

  const globalDirty = global !== null && globalDraft !== global.content;
  return (
    <div className="settings-stack">
      <SettingsCard
        title={t("settings.instructionsGlobal")}
        description={t("settings.instructionsGlobalDesc")}
      >
        <div className="settings-form-grid">
          <div className="settings-row-copy">
            <div className="settings-instruction-path">{global?.path ?? ""}</div>
          </div>
          <textarea
            className="field-textarea settings-instruction-editor"
            value={globalDraft}
            onChange={(event) => setGlobalDraft(event.target.value)}
            aria-label={t("settings.instructionsGlobal")}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
          />
        </div>
        <div className="settings-panel-actions">
          <Button
            variant="primary"
            disabled={!globalDirty || saving}
            onClick={() => void save()}
          >
            {saving ? t("settings.saving") : t("settings.instructionsSave")}
          </Button>
        </div>
      </SettingsCard>
      <SettingsCard title={t("settings.instructionLimits")}>
        <MaxGlobalInstructionBytesRow
          settings={settings}
          saveSettings={saveSettings}
        />
      </SettingsCard>
    </div>
  );
}

export function UpdatesRow({
  currentVersion,
  settings,
  saveSettings,
}: {
  currentVersion?: string;
  settings: AppSettings | null;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const update = useUpdateState();
  const showToast = useAppStore((state) => state.showToast);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [preferenceSaving, setPreferenceSaving] = useState(false);
  const selectedPreference: UpdatePreference =
    update?.automaticSupported === false
      ? "manual"
      : settings?.updatePreference ??
        update?.preference ??
        update?.defaultPreference ??
        "manual";
  const savePreference = useCallback(async (value: string) => {
    if (value !== "automatic" && value !== "manual") return;
    setPreferenceSaving(true);
    try {
      await persistUpdatePreference(value, saveSettings);
    } catch {
      if (useAppStore.getState().settings?.updatePreference !== value) {
        showToast(t("updates.preferenceSaveFailed"), { variant: "error" });
      }
    } finally {
      setPreferenceSaving(false);
    }
  }, [saveSettings, showToast, t]);
  // The preview program is the user-facing form of the beta update channel:
  // joining persists `updateChannel = "beta"`, leaving restores `"stable"`.
  const [programDialog, setProgramDialog] = useState<"join" | "leave" | null>(
    null,
  );
  const [programBusy, setProgramBusy] = useState(false);
  const [programError, setProgramError] = useState<string | null>(null);
  const currentChannel: UpdateChannel =
    settings?.updateChannel ?? update?.channel ?? "stable";
  const joinedProgram = currentChannel === "beta";
  const openProgramDialog = useCallback((mode: "join" | "leave") => {
    setProgramError(null);
    setProgramDialog(mode);
  }, []);
  const closeProgramDialog = useCallback(() => {
    setProgramError(null);
    setProgramDialog(null);
  }, []);
  const confirmProgram = useCallback(async () => {
    const target: UpdateChannel = programDialog === "leave" ? "stable" : "beta";
    setProgramBusy(true);
    setProgramError(null);
    try {
      await persistUpdateChannel(target, saveSettings);
      setProgramDialog(null);
    } catch {
      setProgramError(t("updates.programSaveFailed"));
    } finally {
      setProgramBusy(false);
    }
  }, [programDialog, saveSettings, t]);
  const closeReleaseNotes = useCallback(() => setReleaseNotesOpen(false), []);
  const disabled = !update || update.mode === "disabled";
  const busy = update?.status === "checking" || update?.status === "downloading";
  const preferenceLocked =
    !update ||
    update.mode === "disabled" ||
    !settings;

  let action: ReactNode;
  if (update?.status === "downloaded") {
    action = (
      <Button
        variant="primary"
        onClick={() => void api.updatesInstall().catch(() => undefined)}
      >
        {t("updates.restart")}
      </Button>
    );
  } else if (update?.status === "available" && update.mode === "in-app") {
    action = (
      <Button
        variant="primary"
        onClick={() => void api.updatesDownload().catch(() => undefined)}
      >
        {t("updates.download")}
      </Button>
    );
  } else if (update?.status === "available" && update.mode === "manual") {
    action = (
      <Button
        variant="secondary"
        onClick={() => void api.updatesOpenReleases().catch(() => undefined)}
      >
        {t("updates.viewRelease")}
      </Button>
    );
  } else {
    // A failed check flips the primary action into an explicit retry; while a
    // check or download runs the button stays visible but inert.
    action = (
      <Button
        variant="secondary"
        disabled={disabled || busy}
        onClick={() => void api.updatesCheck().catch(() => undefined)}
      >
        {update?.status === "error" ? (
          <IconRefresh size={14} />
        ) : (
          <IconCheck size={14} />
        )}
        {update?.status === "error"
          ? t("updates.retry")
          : update?.status === "checking"
            ? t("updates.checking")
            : t("updates.check")}
      </Button>
    );
  }

  const progress = Math.max(0, Math.min(100, update?.progressPercent ?? 0));

  let statusBody: ReactNode = null;
  if (disabled) {
    statusBody = (
      <div className="about-update-status">{t("updates.devDisabled")}</div>
    );
  } else if (update) {
    switch (update.status) {
      case "checking":
        statusBody = (
          <div className="about-update-status">{t("updates.checking")}</div>
        );
        break;
      case "up-to-date":
        statusBody = (
          <div className="about-update-status is-ready">
            {t("updates.upToDate")}
          </div>
        );
        break;
      case "available":
        statusBody = (
          <div className="about-update-status">
            {t("updates.available", { version: update.availableVersion })}
            {update.mode === "manual" ? ` ${t("updates.manualHint")}` : ""}
          </div>
        );
        break;
      case "downloading":
        statusBody = (
          <div className="about-update-download">
            <div
              className="about-update-progress"
              role="progressbar"
              aria-label={t("updates.downloading", { percent: progress })}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress)}
            >
              <span style={{ width: `${progress}%` }} />
            </div>
            <div className="about-update-progress-meta">
              <span>{t("updates.backgroundLabel")}</span>
              <span>{Math.round(progress)}%</span>
            </div>
            <div className="about-update-hint">
              {t("updates.backgroundHint")}
            </div>
          </div>
        );
        break;
      case "downloaded":
        statusBody = (
          <div className="about-update-status is-ready">
            {t("updates.downloaded", { version: update.availableVersion })}
          </div>
        );
        break;
      case "error":
        statusBody = (
          <div className="about-update-status is-error">
            {t("updates.error", { message: update.error ?? "" })}
          </div>
        );
        break;
      default:
        break;
    }
  }

  const notes = update?.releaseNotes?.trim() || null;
  const showNotes =
    notes &&
    (update?.status === "available" ||
      update?.status === "downloading" ||
      update?.status === "downloaded");

  return (
    <>
      {/*
        App-update card: icon + title + description on the left, actions on
        the right, live status (progress bar, error, readiness) below.
      */}
      <section className="settings-card-block">
        <div className="settings-panel about-update-panel">
          <div className="about-update-header">
            <div className="about-update-icon" aria-hidden="true">
              <IconDownload size={18} />
            </div>
            <div className="about-update-copy">
              <div className="about-update-title">{t("updates.title")}</div>
              <div className="about-update-desc">{t("updates.cardDesc")}</div>
            </div>
            <div className="about-update-actions">
              <Button
                variant="secondary"
                onClick={() => setReleaseNotesOpen(true)}
              >
                <IconFileText size={14} />
                {t("updates.releaseNotes")}
              </Button>
              {action}
            </div>
          </div>
          {statusBody}
          {showNotes ? (
            <div className="update-settings-notes about-update-notes">
              <div className="update-settings-notes-label">
                {t("updates.whatsNew")}
              </div>
              <pre className="update-settings-notes-body">{notes}</pre>
            </div>
          ) : null}
        </div>
      </section>
      <SettingsCard>
        <SettingsRow
          title={t("updates.programTitle")}
          description={
            joinedProgram ? t("updates.programJoined") : t("updates.programDesc")
          }
        >
          <div className="flex flex-col items-end gap-1.5">
            {joinedProgram ? (
              <span className="preview-program-status">
                <IconCircleCheck size={14} aria-hidden />
                {t("updates.programJoinedBadge")}
              </span>
            ) : null}
            <Button
              variant={joinedProgram ? "secondary" : "primary"}
              disabled={preferenceLocked}
              onClick={() => openProgramDialog(joinedProgram ? "leave" : "join")}
            >
              {joinedProgram
                ? t("updates.programLeave")
                : t("updates.programJoin")}
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow
          title={t("updates.preferenceTitle")}
          description={t("updates.preferenceDesc")}
        >
          <div className="flex flex-col items-end gap-1.5">
            <SettingsMenuSelect
              label={t("updates.preferenceTitle")}
              value={selectedPreference}
              options={[
                {
                  id: "automatic",
                  label: t("updates.automatic"),
                  disabled:
                    update?.automaticSupported !== true || preferenceLocked,
                },
                {
                  id: "manual",
                  label: t("updates.manual"),
                  disabled: preferenceLocked,
                },
              ]}
              disabled={preferenceLocked}
              busy={preferenceSaving}
              onChange={(value) => void savePreference(value)}
            />
            {update?.automaticSupported === false ? (
              <div className="text-right text-xs-plus text-text-muted">
                {t("updates.automaticUnsupported")}
              </div>
            ) : null}
            {update?.automaticSupported && update.defaultPreference === "manual" ? (
              <div className="text-right text-xs-plus text-text-muted">
                {t("updates.automaticPortableWarning")}
              </div>
            ) : null}
          </div>
        </SettingsRow>
      </SettingsCard>
      {releaseNotesOpen ? (
          <Suspense
            fallback={
              <div
                className="route-pending"
                role="status"
                aria-label={t("app.loadingView")}
              >
                <span className="route-pending-indicator" aria-hidden />
              </div>
            }
          >
            <ReleaseNotesDialog
              currentVersion={update?.currentVersion ?? currentVersion}
              availableVersion={update?.availableVersion}
              onClose={closeReleaseNotes}
            />
          </Suspense>
        ) : null}
      {programDialog ? (
        <PreviewProgramDialog
          mode={programDialog}
          busy={programBusy}
          error={programError}
          onClose={closeProgramDialog}
          onConfirm={() => void confirmProgram()}
        />
      ) : null}
    </>
  );
}
