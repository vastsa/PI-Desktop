import { useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ModeDefinition, ModeSkillsResult } from "@pi-desktop/shared";
import { Badge, Button, Field, Input, SegmentedControl, Textarea } from "../../components/ui";
import { useArmedDelete } from "../../hooks/use-armed-delete";
import { useAppStore } from "../../stores/app-store";
import { SettingsCard } from "../settings/primitives";
import { DiscardModeDraftDialog } from "./DiscardModeDraftDialog";
import { ModeDiagnostics, modeAdviceText, modeDiagnosticText } from "./ModeDiagnostics";
import { ModeSimulationDialog } from "./ModeSimulationDialog";
import { modesApi } from "./modes-api";
import { ModeEnabledToggle } from "./ModeEnabledToggle";
import {
  hasBuiltinOverride, ModeOverrideBadge, ModeOverrideCompareButton, ModeOverrideDialog, ModeOverrideReminder,
  type OverrideEntry, type OverrideSelection,
} from "./ModeOverrideSettings";
import { setModeCatalog, useModesStore } from "./modes-store";
import { refreshModeCatalog } from "./modes-sync";
import {
  bundleDraftDirty,
  bundleDraftFrom,
  bundleIsVersioned,
  bundleReferenceChange,
  disabledSkillsAfterToggle,
  modeDocumentFormat,
  modeSettingsTabs,
  setBundleList,
  type ModeBundleDraft,
  type ModeDocumentFormat,
  type ModeSettingsTab,
} from "./mode-bundle-model";
import {
  duplicateModeSource,
  labelFromModeId,
  modeEntryDiagnostic,
  modeEntryKey,
  modeSettingsErrorMessage,
  newModeIdProblem,
  rejectedValidation,
  settingsModeEntries,
  type NewModeIdProblem,
} from "./modes-settings-model";
import { ModeTab, SkillsTab, SubagentsTab } from "./ModeBundleTabs";
import { useModeSourceValidation } from "./use-mode-source-validation";
import { MODE_STARTERS, workflowStarterDraft, type ModeStarter } from "./mode-creation-templates";
import { MODE_LABEL_KEYS } from "../chat/composer/model";
import { ModeIcon } from "../chat/composer/ComposerModeIcon";
import "../../styles/modes.css";
import "../../styles/mode-editor.css";

/** Settings → Modes owns the catalog, detail navigation, and shared draft. */

/** The document open in the editor; `saved: false` is a new or duplicated one. */
type OpenDocument = {
  id: string;
  builtin: boolean;
  filePath?: string;
  format: ModeDocumentFormat;
  saved: boolean;
};

type IdForm = { purpose: "new"; value: string; starter: ModeStarter } | { purpose: "duplicate"; value: string };

const ID_PROBLEM_KEYS: Record<NewModeIdProblem, string> = {
  invalid: "modes.settings.idInvalid",
  reserved: "modes.settings.idReserved",
  taken: "modes.settings.idTaken",
};

const TAB_LABEL_KEYS: Record<ModeSettingsTab, string> = {
  mode: "modes.settings.tabMode",
  prompt: "modes.settings.promptTitle",
  subagents: "modes.settings.tabSubagents",
  skills: "modes.settings.tabSkills",
};

export function ModesSettingsPage() {
  const { t } = useTranslation();
  const catalog = useModesStore((state) => state.catalog);
  const showToast = useAppStore((state) => state.showToast);
  const [open, setOpen] = useState<OpenDocument | null>(null);
  const [tab, setTab] = useState<ModeSettingsTab>("mode");
  const [idForm, setIdForm] = useState<IdForm | null>(null);
  const [discardRequest, setDiscardRequest] = useState<{ ticket: number; proceed: () => void } | null>(null);
  const [simulation, setSimulation] = useState<ModeDefinition | null>(null);
  const [simulationBusy, setSimulationBusy] = useState(false);
  const [busyModeId, setBusyModeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [roleSelection, setRoleSelection] = useState<string | null>(null);
  const [skills, setSkills] = useState<ModeSkillsResult | null>(null);
  const [compareId, setCompareId] = useState<string | null>(null);
  const [reminderDeferred, setReminderDeferred] = useState(false);

  // A legacy document is one Markdown source; a bundle is a map plus the
  // documents it names. They are separate drafts so neither tab shows the
  // other's text.
  const [legacyDraft, setLegacyDraft] = useState("");
  const [legacySaved, setLegacySaved] = useState("");
  const [bundleDraft, setBundleDraft] = useState<ModeBundleDraft | null>(null);
  const [bundleSaved, setBundleSaved] = useState<ModeBundleDraft | null>(null);

  const readTicket = useRef(0);
  const saveInFlight = useRef(false);
  const selectionInFlight = useRef(false);
  const skillsTicket = useRef(0);
  const tabsId = useId();
  const legacyDiagnosticsId = useId();
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const { armed, setArmed } = useArmedDelete();
  const entries = settingsModeEntries(catalog);
  const openEntryInfo = entries.find((entry) => entry.id === open?.id);
  const readOnly = !!open?.builtin && (!open.filePath || openEntryInfo?.override?.selection !== "legacy"
    || openEntryInfo.override.status !== "valid");
  const removable = !!open?.saved && !open.builtin;
  const overrideEntries = entries.filter(hasBuiltinOverride);
  const compareEntry = overrideEntries.find((entry) => entry.id === compareId);
  const openOverride = overrideEntries.find((entry) => entry.id === open?.id);

  const tabs = modeSettingsTabs(open?.format ?? "bundle");
  const activeTab: ModeSettingsTab = tabs.includes(tab) ? tab : "mode";
  const isBundle = open?.format === "bundle";
  const savedVersioned = bundleSaved ? bundleIsVersioned(bundleSaved.source) : undefined;
  const draftVersioned = bundleDraft ? bundleIsVersioned(bundleDraft.source) : undefined;
  const legacyBundle = isBundle && savedVersioned === false;
  const formatChanged = isBundle && savedVersioned !== undefined && draftVersioned !== undefined
    && savedVersioned !== draftVersioned;

  const busy = busyModeId !== null;
  const controlsDisabled = busy || loading;
  const dirty = !!open && (!open.saved || (isBundle
    ? bundleDraftDirty(bundleDraft, bundleSaved)
    : legacyDraft !== legacySaved));
  const draft = isBundle ? bundleDraft : legacyDraft;
  const changed = dirty && bundleDraft && draftVersioned !== undefined ? bundleReferenceChange(bundleDraft, bundleSaved) : null;
  const fixed = [changed?.promptFile && "promptFile", changed?.subagents && "subagents"].filter(Boolean);
  const localProblem = formatChanged ? t("modes.settings.legacyDefinitionNote")
    : fixed.length ? `${fixed.join(" / ")}: ${t("modes.settings.referencesFixed")}` : undefined;
  const { check, validation, pending, record } = useModeSourceValidation(readOnly ? null : open, draft, !dirty && (!isBundle || legacyBundle), localProblem);

  const onEditorBlur = async () => {
    if (!dirty || controlsDisabled || saveInFlight.current) return;
    const ticket = readTicket.current;
    try {
      const result = await check(true);
      if (!result || ticket !== readTicket.current || saveInFlight.current) return;
      const error = result.errors[0];
      const warning = result.warnings[0] ?? (result.advice?.[0] && modeAdviceText(t, result.advice[0]));
      const detail = error ?? warning;
      showToast(detail ? modeDiagnosticText(t, detail) : t(result.ok ? "modes.settings.valid" : "modes.errors.definitionInvalid"),
        { variant: !result.ok ? "error" : detail ? "warning" : "success" });
    } catch (error) {
      if (ticket === readTicket.current && !saveInFlight.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    }
  };

  useEffect(() => {
    void refreshModeCatalog().catch((error: unknown) => {
      console.warn("[modes] catalog load failed", error);
    });
    return () => { readTicket.current += 1; };
  }, []);

  const openId = open?.id;
  const formOpen = idForm !== null;
  useEffect(() => {
    if (!formOpen) pageHeading.current?.focus();
  }, [openId, formOpen]);
  const afterDiscard = (proceed: () => void) => {
    if (discardRequest) return;
    if (dirty) setDiscardRequest({ ticket: readTicket.current, proceed });
    else proceed();
  };

  /** Read one mode's documents, tagged so a stale answer is dropped. */
  const loadMode = async (id: string): Promise<boolean> => {
    const ticket = ++readTicket.current;
    setLoading(true);
    setIdForm(null);
    setArmed(null);
    try {
      const document = await modesApi.read(id);
      if (ticket !== readTicket.current) return false;
      if (document.builtin && !document.filePath) return false;
      const format = modeDocumentFormat(document);
      const draft = format === "bundle" ? bundleDraftFrom(await modesApi.readBundle(id)) : null;
      if (ticket !== readTicket.current) return false;

      setBundleDraft(draft);
      setBundleSaved(draft);
      setLegacyDraft(draft ? "" : document.source);
      setLegacySaved(draft ? "" : document.source);
      setSkills(null);
      setRoleSelection(null);
      setOpen({
        id: document.id,
        builtin: document.builtin,
        format,
        saved: true,
        ...(document.filePath ? { filePath: document.filePath } : {}),
      });
      setTab("mode");
      if (draft) void loadSkills(id, ticket);
      return true;
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
      return false;
    } finally {
      if (ticket === readTicket.current) setLoading(false);
    }
  };

  /** The mode's skills folder and its rows; guarded by the same read ticket. */
  const loadSkills = async (id: string, ticket: number) => {
    const request = ++skillsTicket.current;
    const current = () => ticket === readTicket.current && request === skillsTicket.current;
    try {
      const state = await modesApi.skills(id);
      if (current() && state.modeId === id) setSkills(state);
    } catch (error) {
      if (current()) {
        console.warn("[modes] skills load failed", error);
        setSkills(null);
      }
    }
  };

  const openEntry = (modeId: string) => {
    if (modeId !== busyModeId) afterDiscard(() => void loadMode(modeId));
  };

  const closeEditor = () => {
    readTicket.current += 1;
    setLoading(false);
    setIdForm(null);
    setOpen(null);
    setLegacyDraft("");
    setLegacySaved("");
    setBundleDraft(null);
    setBundleSaved(null);
    setRoleSelection(null);
    setSkills(null);
    setArmed(null);
  };
  const backToCatalog = () => afterDiscard(closeEditor);

  const selectOverride = async (entry: OverrideEntry, selection: OverrideSelection) => {
    if (controlsDisabled || selectionInFlight.current || (selection === "legacy" && entry.override.status !== "valid")) return;
    selectionInFlight.current = true;
    const ticket = readTicket.current;
    setBusyModeId(entry.id);
    try {
      const next = await modesApi.selectBuiltin(entry.id, selection, entry.override.fingerprint);
      setModeCatalog(next);
      if (ticket !== readTicket.current) return;
      setCompareId(null);
      if (open?.id === entry.id && selection !== entry.override.selection) closeEditor();
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
      void refreshModeCatalog().catch((loadError: unknown) => console.warn("[modes] catalog reload failed", loadError));
    } finally {
      selectionInFlight.current = false;
      setBusyModeId(null);
    }
  };

  const idProblem = idForm ? newModeIdProblem(idForm.value.trim(), catalog) : null;

  // New modes are YAML bundles. Only legacy duplication starts another draft;
  // a saved bundle's Duplicate goes through the host's file-copy boundary.
  const submitIdForm = () => {
    if (!idForm || idProblem || controlsDisabled) return;
    const id = idForm.value.trim();
    if (idForm.purpose === "duplicate") {
      duplicateMode(id);
      return;
    }
    const { starter } = idForm;
    afterDiscard(() => {
      readTicket.current += 1;
      setOpen({ id, builtin: false, format: "bundle", saved: false });
      setBundleDraft(workflowStarterDraft(starter, { id, label: labelFromModeId(id) }));
      setBundleSaved(null);
      setLegacyDraft("");
      setLegacySaved("");
      setRoleSelection(null);
      setSkills(null);
      setTab("mode");
      setIdForm(null);
    });
  };

  const duplicateMode = (id: string) => {
    if (!open || readOnly) return;
    if (!isBundle) duplicateLegacy(id);
    else if (open.saved) afterDiscard(() => void copySavedMode(open.id, id));
  };

  /** Copy the saved bundle through the host, then open it if still selected. */
  const copySavedMode = async (fromId: string, id: string) => {
    const ticket = readTicket.current;
    setBusyModeId(fromId);
    try {
      const next = await modesApi.copy({ fromId, toId: id });
      if (next) setModeCatalog(next);
      if (ticket === readTicket.current && (await loadMode(id))) {
        showToast(t("modes.settings.duplicated", { id }), { variant: "success" });
      }
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      setBusyModeId(null);
    }
  };

  const duplicateLegacy = (id: string) => {
    readTicket.current += 1;
    const source = duplicateModeSource(legacyDraft, id);
    setOpen({ id, builtin: false, format: "legacy", saved: false });
    setLegacyDraft(source);
    setLegacySaved("");
    setBundleDraft(null);
    setBundleSaved(null);
    setIdForm(null);
    setTab("mode");
  };

  const simulate = async () => {
    if (!open || readOnly || !bundleDraft || controlsDisabled || simulationBusy || saveInFlight.current) return;
    const ticket = readTicket.current;
    setSimulationBusy(true);
    try {
      const checked = await check();
      if (!checked || ticket !== readTicket.current || saveInFlight.current) return;
      if (!checked.ok || checked.errors.length) {
        const detail = checked.errors[0];
        showToast(detail ? modeDiagnosticText(t, detail) : t("modes.errors.definitionInvalid"), { variant: "error" });
        setTab("mode");
        return;
      }
      if (checked.simulation) setSimulation(checked.simulation);
      else showToast(t("modes.editor.simulationUnavailable"), { variant: "warning" });
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      setSimulationBusy(false);
    }
  };

  const save = async () => {
    if (!open || readOnly || draft === null || controlsDisabled || saveInFlight.current || !dirty || saveBlocked) return;
    const ticket = readTicket.current;
    saveInFlight.current = true;
    setBusyModeId(open.id);
    try {
      const checked = await check();
      if (!checked || ticket !== readTicket.current) return;
      if (!checked.ok || checked.errors.length) {
        const detail = checked.errors[0];
        showToast(detail ? modeDiagnosticText(t, detail) : t("modes.errors.definitionInvalid"), { variant: "error" });
        setTab("mode");
        return;
      }
      if (open.format === "bundle") {
        if (!bundleDraft) return;
        const next = await modesApi.writeBundle({
          id: open.id,
          ...(!open.saved ? { createOnly: true } : {}),
          source: bundleDraft.source,
          prompt: bundleDraft.prompt,
          agents: bundleDraft.agents,
        });
        if (ticket !== readTicket.current) return;
        if (next) setModeCatalog(next);
        const filePath = next?.modes.find((entry) => entry.id === open.id && !entry.reserved)?.filePath;
        setBundleSaved(bundleDraft);
        setOpen((current) =>
          current?.id === open.id ? { ...current, saved: true, ...(filePath ? { filePath } : {}) } : current,
        );
        void loadSkills(open.id, ticket);
      } else {
        const source = legacyDraft;
        const next = await modesApi.write({ id: open.id, source, format: "legacy", ...(!open.saved ? { createOnly: true } : {}) });
        if (ticket !== readTicket.current) return;
        if (next) setModeCatalog(next);
        const filePath = next?.modes.find((entry) => entry.id === open.id && !entry.reserved)?.filePath;
        setLegacySaved(source);
        setOpen((current) =>
          current?.id === open.id ? { ...current, saved: true, ...(filePath ? { filePath } : {}) } : current,
        );
      }
      showToast(t("modes.settings.saved"), { variant: "success" });
    } catch (error) {
      if (ticket !== readTicket.current) return;
      const rejected = rejectedValidation(error);
      if (rejected?.errors.length) {
        record(rejected);
        setTab("mode");
      }
      showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      saveInFlight.current = false;
      setBusyModeId(null);
    }
  };

  const saveSkill = async (id: string, enabled: boolean) => {
    if (!open?.saved || readOnly || controlsDisabled || !bundleSaved || !bundleDraft || skills?.modeId !== open.id) return;
    const ticket = readTicket.current;
    const disabledSkills = disabledSkillsAfterToggle(bundleSaved.source, id, enabled);
    setBusyModeId(open.id);
    try {
      const next = await modesApi.saveBundleSettings({ id: open.id, disabledSkills });
      if (next) setModeCatalog(next);
      if (ticket !== readTicket.current) return;
      // The host saved only this setting; do not replace unsaved text in the other tabs.
      const contents = bundleDraftFrom(await modesApi.readBundle(open.id));
      if (ticket !== readTicket.current) return;
      setBundleSaved(contents);
      setBundleDraft({
        source: bundleDraft.source === bundleSaved.source ? contents.source : setBundleList(
          bundleDraft.source, "disabledSkills", disabledSkillsAfterToggle(bundleDraft.source, id, enabled),
        ),
        prompt: bundleDraft.prompt === bundleSaved.prompt ? contents.prompt : bundleDraft.prompt,
        agents: bundleDraft.agents === bundleSaved.agents ? contents.agents : bundleDraft.agents,
      });
      await loadSkills(open.id, ticket);
      if (ticket === readTicket.current) showToast(t("modes.settings.saved"), { variant: "success" });
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      setBusyModeId(null);
    }
  };

  const openSkills = async () => {
    if (!open?.saved || readOnly || controlsDisabled) return;
    const ticket = readTicket.current;
    setBusyModeId(open.id);
    try {
      await modesApi.openSkillsDirectory(open.id);
      if (ticket === readTicket.current) await loadSkills(open.id, ticket);
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      setBusyModeId(null);
    }
  };

  const remove = async () => {
    if (!open || !removable || controlsDisabled) return;
    if (armed !== open.id) {
      setArmed(open.id);
      return;
    }
    setArmed(null);
    const ticket = readTicket.current;
    setBusyModeId(open.id);
    try {
      const next = await modesApi.remove(open.id);
      if (next) setModeCatalog(next);
      if (ticket !== readTicket.current) return;
      closeEditor();
      showToast(t("modes.settings.deleted"), { variant: "success" });
    } catch (error) {
      if (ticket === readTicket.current) showToast(modeSettingsErrorMessage(t, error), { variant: "error" });
    } finally {
      setBusyModeId(null);
    }
  };

  const openLabel = open ? openEntryInfo?.label || labelFromModeId(open.id) : "";
  const saveBlocked = readOnly || validation?.ok === false || formatChanged;
  const tabOptions = tabs.map((value) => ({
    value,
    label: t(TAB_LABEL_KEYS[value]),
    id: `${tabsId}-tab-${value}`,
    controls: `${tabsId}-panel-${value}`,
  }));

  return (
    <div className="settings-stack modes-settings-page" data-testid="modes-settings"
      inert={discardRequest !== null || simulation !== null || !!compareEntry}>
      {idForm ? (
        <>
          <div className="modes-settings-breadcrumb">
            <Button size="sm" variant="ghost" onClick={backToCatalog}>
              <ChevronLeft size={14} aria-hidden="true" />
              {t("modes.settings.listTitle")}
            </Button>
          </div>
        <SettingsCard title={t(idForm.purpose === "new" ? "modes.settings.newMode" : "modes.settings.duplicate")}>
          <ModeIdForm
            t={t}
            form={idForm}
            problem={idForm.value.trim() ? idProblem : null}
            disabled={controlsDisabled}
            onChange={(value) => setIdForm({ ...idForm, value })}
            onStarter={(starter) => setIdForm((current) => current?.purpose === "new" ? { ...current, starter } : current)}
            onSubmit={() => void submitIdForm()}
            onCancel={() => { setIdForm(null); }}
          />
        </SettingsCard>
        </>
      ) : !open ? (
        <>
          <div className="modes-settings-page-head">
            <h2 ref={pageHeading} tabIndex={-1}>{t("modes.settings.listTitle")}</h2>
            <Button size="sm" variant="primary" disabled={controlsDisabled} onClick={() => setIdForm({ purpose: "new", value: "", starter: "blank" })}>
              {t("modes.settings.newMode")}
            </Button>
          </div>
          {!reminderDeferred && <ModeOverrideReminder entries={overrideEntries.filter((entry) => entry.override.notice)}
            disabled={controlsDisabled} onKeep={(entry) => void selectOverride(entry, "legacy")}
            onCompare={(entry) => setCompareId(entry.id)} onLater={() => setReminderDeferred(true)} />}
          {(["builtin", "user"] as const).map((source) => {
            const group = entries.filter((entry) => entry.source === source);
            if (!group.length) return null;
            const title = t(source === "builtin" ? "modes.settings.builtin" : "modes.settings.user");
            return (
              <SettingsCard key={source} title={title}>
                <div className="modes-settings-list" role="list" aria-label={title}>
                  {group.map((entry) => {
                    const diagnostic = modeEntryDiagnostic(catalog, entry);
                    const stageBadge = entry.hasStageTransition ? <Badge>{t("modes.settings.staged")}</Badge> : null;
                    const override = hasBuiltinOverride(entry) ? entry : null;
                    const legacyActive = override?.override.selection === "legacy" && override.override.status === "valid";
                    const overrideBadge = override ? <ModeOverrideBadge entry={override} /> : null;
                    return (
                      <div role="listitem" className="flex items-center gap-2" key={modeEntryKey(entry)}>
                        {(entry.source === "builtin" ? !legacyActive : entry.readOnly) ? (
                          <div className="modes-settings-row" data-mode-id={entry.id} title={diagnostic.errors[0]}>
                            <span aria-hidden="true" className="shrink-0"><ModeIcon mode={entry.id} staged={entry.staged} icon={entry.icon} /></span>
                            <span className="modes-settings-row-copy">{entry.label || entry.id}</span>
                            {overrideBadge}
                            {stageBadge}
                          </div>
                        ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          className="modes-settings-row"
                          aria-disabled={entry.reserved || busyModeId === entry.id || undefined}
                          title={diagnostic.errors[0] ?? (entry.reserved ? t("modes.settings.reservedHint") : undefined)}
                          data-mode-id={entry.id}
                          onClick={() => { if (!entry.reserved) openEntry(entry.id); }}
                        >
                          <span aria-hidden="true" className="shrink-0"><ModeIcon mode={entry.id} staged={entry.staged} icon={entry.icon} /></span>
                          <span className="modes-settings-row-copy">{entry.label || entry.id}</span>
                          {overrideBadge ?? (entry.customized && <Badge>{t("modes.settings.customized")}</Badge>)}
                          {stageBadge}
                          {entry.reserved ? <Badge tone="warning">{t("modes.settings.reserved")}</Badge>
                            : !entry.available ? <Badge tone="error">{t("modes.settings.unavailable")}</Badge> : null}
                          <ChevronRight size={14} aria-hidden="true" />
                        </Button>
                        )}
                        {override && <ModeOverrideCompareButton entry={override} disabled={controlsDisabled}
                          onClick={() => setCompareId(entry.id)} />}
                        {!entry.reserved && catalog?.diagnostics.some((item) =>
                          item.modeId === entry.id && item.errors.includes("MODE_PREFERENCE_INVALID")) && (
                          <Badge tone="error">{t("modes.errors.preferenceInvalid")}</Badge>
                        )}
                        {!entry.reserved && <ModeEnabledToggle entry={entry} disabled={controlsDisabled} />}
                      </div>
                    );
                  })}
                </div>
              </SettingsCard>
            );
          })}
          {catalog?.directory && <div className="modes-settings-path" data-testid="modes-directory">{catalog.directory}</div>}
        </>
      ) : (
        <>
          <div className="modes-settings-breadcrumb">
            <Button size="sm" variant="ghost" onClick={backToCatalog}>
              <ChevronLeft size={14} aria-hidden="true" />
              {t("modes.settings.listTitle")}
            </Button>
          </div>
          <div className="modes-settings-page-head">
            <h2 ref={pageHeading} tabIndex={-1}>{openLabel}{openOverride && <> <ModeOverrideBadge entry={openOverride} /></>}</h2>
            <div className="modes-settings-editor-actions">
              {openOverride && <ModeOverrideCompareButton entry={openOverride} disabled={controlsDisabled}
                onClick={() => setCompareId(openOverride.id)} />}
              <Button size="sm" variant="ghost" disabled={controlsDisabled || readOnly || (isBundle && !open.saved)} onClick={() => setIdForm({ purpose: "duplicate", value: "" })}>
                {t("modes.settings.duplicate")}
              </Button>
              {removable && (
                <Button size="sm" variant="ghost" disabled={controlsDisabled} onClick={() => void remove()}>
                  {t(armed === open.id ? "modes.settings.deleteConfirm" : "modes.settings.delete")}
                </Button>
              )}
              {isBundle && !readOnly && (draftVersioned ?? savedVersioned ?? !open.saved) && (
                <Button type="button" size="sm" variant="secondary" disabled={controlsDisabled}
                  aria-disabled={simulationBusy || undefined} onClick={() => void simulate()}>
                  {t("modes.editor.simulate")}
                </Button>
              )}
              <Button size="sm" variant="primary" disabled={controlsDisabled || !dirty || saveBlocked} onClick={() => void save()}>
                {busy ? t("modes.settings.saving") : t("modes.settings.save")}
              </Button>
            </div>
          </div>
          <div className="modes-settings-tabs" data-testid="modes-tabs" data-mode-id={open.id}>
            <SegmentedControl
              value={activeTab}
              onChange={(next) => { setTab(next); setRoleSelection(null); }}
              options={tabOptions}
              label={openLabel}
              disabled={loading}
              role="tablist"
            />
          </div>
          {tabOptions.map(({ value, id, controls }) => (
        <div
          key={value}
          id={controls}
          role="tabpanel"
          aria-labelledby={id}
          hidden={activeTab !== value}
          className={activeTab === value ? "settings-stack" : undefined}
        >
          {value === activeTab && (value === "mode" || value === "prompt") && (isBundle ? (
            bundleDraft && <ModeTab
              key={open.id}
              draft={bundleDraft}
              setDraft={setBundleDraft}
              section={value}
              validation={validation}
              pending={pending || simulationBusy}
              legacy={open.saved && (legacyBundle || formatChanged)}
              onEditorBlur={onEditorBlur}
              versioned={draftVersioned ?? savedVersioned ?? !open.saved}
              workflowLocked={readOnly}
              disabled={controlsDisabled || readOnly}
            />
          ) : (
            <SettingsCard title={t("modes.settings.tabMode")}>
              <div className="modes-settings-tab-field">
                <Textarea
                  className="modes-settings-source"
                  value={legacyDraft}
                  aria-label={t("modes.settings.source")}
                  aria-invalid={!!validation?.errors.length || undefined}
                  aria-describedby={legacyDiagnosticsId}
                  disabled={controlsDisabled || readOnly}
                  onChange={(event) => setLegacyDraft(event.target.value)}
                  onBlur={onEditorBlur}
                />
                <ModeDiagnostics id={legacyDiagnosticsId} validation={validation} legacy pending={pending} />
              </div>
            </SettingsCard>
          ))}
          {value === activeTab && value === "subagents" && bundleDraft && (
            <SubagentsTab
              draft={bundleDraft}
              setDraft={setBundleDraft}
              selected={roleSelection}
              onSelect={setRoleSelection}
              disabled={controlsDisabled || readOnly}
            />
          )}
          {value === activeTab && value === "skills" && (
            <SkillsTab
              state={skills}
              busy={controlsDisabled || !open.saved || readOnly}
              onOpen={() => void openSkills()}
              onToggle={(id, enabled) => void saveSkill(id, enabled)}
            />
          )}
        </div>
          ))}
        </>
      )}
      {simulation && <ModeSimulationDialog definition={simulation} onClose={() => setSimulation(null)} />}
      {compareEntry && <ModeOverrideDialog
        key={JSON.stringify([compareEntry.id, compareEntry.override.fingerprint, compareEntry.override.selection, compareEntry.override.status])}
        entry={compareEntry} errors={modeEntryDiagnostic(catalog, compareEntry).errors}
        dirty={open?.id === compareEntry.id && dirty} busy={busy}
        onClose={() => setCompareId(null)} onSelect={(entry, selection) => void selectOverride(entry, selection)} />}
      {discardRequest && <DiscardModeDraftDialog
        onCancel={() => setDiscardRequest(null)}
        onDiscard={() => {
          setDiscardRequest(null);
          if (discardRequest.ticket === readTicket.current) discardRequest.proceed();
        }}
      />}
    </div>
  );
}

function ModeIdForm({
  t,
  form,
  problem,
  disabled,
  onChange,
  onStarter,
  onSubmit,
  onCancel,
}: {
  t: (key: string) => string;
  form: IdForm;
  problem: NewModeIdProblem | null;
  disabled: boolean;
  onChange: (value: string) => void;
  onStarter: (value: ModeStarter) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const empty = !form.value.trim();
  return (
    <form
      className="modes-settings-new"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <Field label={t("modes.settings.newModeId")}>
        <Input
          value={form.value}
          autoFocus
          disabled={disabled}
          maxLength={40}
          aria-invalid={problem ? true : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      {form.purpose === "new" ? (
        <SegmentedControl value={form.starter} onChange={onStarter} disabled={disabled}
          label={t("modes.settings.starterKind")}
          options={MODE_STARTERS.map((value) => ({ value, label: t(value === "blank" ? "modes.settings.starterBlank" : MODE_LABEL_KEYS[value]) }))} />
      ) : null}
      <Button type="submit" size="sm" variant="primary" disabled={disabled || empty || !!problem}>
        {t(form.purpose === "new" ? "modes.settings.create" : "modes.settings.duplicate")}
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>
        {t("modes.settings.cancel")}
      </Button>
      {problem ? (
        <span className="modes-settings-validation-errors" role="alert">
          {t(ID_PROBLEM_KEYS[problem])}
        </span>
      ) : null}
    </form>
  );
}
