import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { isSubagentExtensionSelected, type SubagentExtensionLoading, type SubagentPrivateSkill } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteClient } from "../../lib/client-surface";
import { useAppStore } from "../../stores/app-store";
import { IconChevronDown, IconX } from "../icons";
import { Button, Checkbox, Input, SegmentedControl, SettingsToggle, TooltipButton } from "../ui";
import { matchesCapabilitySearch } from "./AgentCapabilityLayout";
import { AnchoredMenu } from "./AnchoredMenu";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import {
  SUBAGENT_EXTENSION_CATEGORIES,
  SUBAGENT_EXTENSION_MODES,
  defaultSubagentExtensionMode,
  setSubagentExtensionSelected,
  useSubagentExtensionCatalog,
  type ExtensionCatalogEntry,
  type ExtensionCatalogResult,
  type ExtensionCategory,
  type ExtensionRule,
} from "./subagent-extension-settings";

const PAGE_SIZE = 8;
const EMPTY_ITEMS: ExtensionCatalogEntry[] = [];
const IMPORT_KINDS = ["file", "dir"] as const;
type SkillImportKind = typeof IMPORT_KINDS[number];
type SkillImportStatus = "idle" | "pending" | "error" | "duplicate";

type PrivateSkillCatalog = {
  saved: readonly SubagentPrivateSkill[];
  pending: readonly SubagentPrivateSkill[];
  status: SkillImportStatus;
  onImport: (sourceKind: SkillImportKind) => void;
  onDiscard: (id: string) => void;
};

type LoadingModeProps = { inheritTools: boolean; editing: boolean };

export function SubagentExtensionSummary({ inheritTools, editing, value }: LoadingModeProps & {
  value?: SubagentExtensionLoading;
}) {
  const { t } = useTranslation();
  return <>{SUBAGENT_EXTENSION_CATEGORIES.map((category) => {
    const mode = value?.[category]?.mode ?? defaultSubagentExtensionMode(category, inheritTools, editing);
    return t("extensions.subagents.extensionLoading.summaryItem", {
      category: t(`extensions.subagents.extensionLoading.${category}`),
      mode: t(`extensions.subagents.extensionLoading.short.${mode}`),
    });
  }).join(" · ")}</>;
}

function PrivateSkillImportMenu({ busy, onImport }: { busy: boolean; onImport: PrivateSkillCatalog["onImport"] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t("settings.importSkill");
  const privacy = t("extensions.subagents.extensionLoading.privateSkill");
  return (
    <AnchoredMenu
      open={open}
      onClose={() => setOpen(false)}
      menuClassName="agent-capability-menu"
      label={`${label} · ${privacy}`}
      role="menu"
      align="end"
      trigger={(ref) => (
        <Button ref={ref} type="button" size="sm" aria-haspopup="menu" aria-expanded={open}
          aria-disabled={busy} title={privacy} onClick={() => { if (!busy) setOpen(!open); }}>
          {label}<IconChevronDown size={12} aria-hidden="true" />
        </Button>
      )}
    >
      <p className="ext-subagent-private-skill-menu-label" role="presentation">{privacy}</p>
      {IMPORT_KINDS.map((kind) => (
        <Button key={kind} type="button" variant="ghost" role="menuitem"
          onClick={() => { setOpen(false); onImport(kind); }}>
          {t(kind === "file" ? "settings.importSkillFile" : "settings.importSkillDir")}
        </Button>
      ))}
    </AnchoredMenu>
  );
}

function SubagentExtensionCategory({ rule, setRule, result, retry, privateSkills }: {
  rule: ExtensionRule;
  setRule: (value: ExtensionRule) => void;
  result: ExtensionCatalogResult | undefined;
  retry: () => void;
  privateSkills?: PrivateSkillCatalog;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [requestedPage, setPage] = useState(1);
  // During this edit, retain historical IDs across both representations even
  // if they aren't present in the current catalog.
  const [rememberedIds, setRememberedIds] = useState<ReadonlySet<string>>(() => new Set());
  const saved = privateSkills?.saved;
  const pending = privateSkills?.pending;
  const privateById = useMemo(() => new Map<string, { skill: SubagentPrivateSkill; pending: boolean }>([
    ...(pending ?? []).map((skill) => [skill.id, { skill, pending: true }] as const),
    ...(saved ?? []).map((skill) => [skill.id, { skill, pending: false }] as const),
  ]), [saved, pending]);
  const items = useMemo(() => {
    const publicItems = result && "items" in result ? result.items : EMPTY_ITEMS;
    if (!privateById.size) return publicItems;
    return [...Array.from(privateById.values(), ({ skill }) => skill), ...publicItems.filter(({ id }) => !privateById.has(id))];
  }, [result, privateById]);
  const catalogReady = result !== undefined && "items" in result;
  const off = rule.mode === "off";
  const importing = privateSkills?.status === "pending";
  const canEditSelection = catalogReady && !off && !importing;
  const autoInclude = rule.include === undefined;
  const autoIncludeLabel = t("extensions.subagents.extensionLoading.includeAll");
  const catalogIds = useMemo(() => new Set(items.map(({ id }) => id)), [items]);
  const policyIds = useMemo(() => new Set([...rememberedIds, ...(rule.include ?? []), ...(rule.exclude ?? [])]),
    [rememberedIds, rule.include, rule.exclude]);
  const knownIds = useMemo(() => new Set([...catalogIds, ...policyIds]), [catalogIds, policyIds]);
  const selected = useMemo(() => {
    const selection = { include: rule.include && new Set(rule.include), exclude: new Set(rule.exclude) };
    return new Set([...knownIds].filter((id) => isSubagentExtensionSelected(selection, id)));
  }, [knownIds, rule.include, rule.exclude]);
  const unavailable = useMemo(() => catalogReady ? [...selected].filter((id) => !catalogIds.has(id)) : [],
    [catalogIds, catalogReady, selected]);
  const matching = useMemo(() => items.filter(({ id, name, description }) => (
    matchesCapabilitySearch(query, name, description, id)
  )), [items, query]);
  const matchingSelectionScope = onlySelected ? matching.filter(({ id }) => selected.has(id)) : matching;
  const matchedSelections = matchingSelectionScope.filter(({ id }) => selected.has(id)).length;
  const allMatchingSelected = matchingSelectionScope.length > 0 && matchedSelections === matchingSelectionScope.length;
  const missingLabel = t("extensions.subagents.extensionLoading.unavailable");
  const visible = [
    ...matchingSelectionScope,
    ...unavailable.filter((id) => matchesCapabilitySearch(query, id, missingLabel))
      .map((id) => ({ id, name: id, description: missingLabel })),
  ];
  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);

  function toggle(ids: readonly string[], checked: boolean) {
    if (!canEditSelection) return;
    if (ids.some((id) => !catalogIds.has(id))) setRememberedIds(policyIds);
    setRule(setSubagentExtensionSelected(rule, ids, checked));
    setPage(page);
  }

  function discardPreview(id: string) {
    if (!privateSkills || importing) return;
    setRememberedIds(new Set([...rememberedIds].filter(value => value !== id)));
    // Drop the ticket from either list, not just from the visible selection.
    if (rule.include || rule.exclude?.includes(id)) {
      setRule(setSubagentExtensionSelected(rule, [id], autoInclude));
    }
    privateSkills.onDiscard(id);
  }

  function toggleAutoInclude() {
    if (!canEditSelection) return;
    setRememberedIds(policyIds);
    if (autoInclude) {
      setRule({ mode: rule.mode, include: [...selected] });
    } else {
      const exclude = [...knownIds].filter((id) => !selected.has(id));
      setRule(exclude.length ? { mode: rule.mode, exclude } : { mode: rule.mode });
    }
  }

  return (
    <div className="ext-field-group ext-subagent-extension-category">
      <SettingsMenuSelect
        disabled={importing}
        label={t("extensions.subagents.extensionLoading.mode")}
        value={rule.mode}
        options={SUBAGENT_EXTENSION_MODES.map((mode) => ({ id: mode, label: t(`extensions.subagents.extensionLoading.modeLabel.${mode}`) }))}
        onChange={(value) => {
          const mode = SUBAGENT_EXTENSION_MODES.find((candidate) => candidate === value);
          if (mode) setRule({ ...rule, mode });
        }}
      />
      <p className="ext-subagent-extension-muted">{off && privateById.size
        ? t("extensions.subagents.extensionLoading.privateSkillEnableHint")
        : t(`extensions.subagents.extensionLoading.hint.${rule.mode}`)}</p>
      <div className="ext-subagent-extension-search">
        <Input
          type="search"
          aria-label={t("extensions.subagents.extensionLoading.search")}
          placeholder={t("extensions.subagents.extensionLoading.search")}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setPage(1); }}
        />
        {privateSkills && !isRemoteClient() ? <PrivateSkillImportMenu busy={importing} onImport={privateSkills.onImport} /> : null}
      </div>
      <div className="ext-subagent-extension-controls">
        <Checkbox
          label={t("extensions.subagents.extensionLoading.selectMatches")}
          checked={allMatchingSelected}
          indeterminate={!allMatchingSelected && matchedSelections > 0}
          disabled={!canEditSelection || !matchingSelectionScope.length}
          onChange={(event) => toggle(matchingSelectionScope.map(({ id }) => id), event.target.checked)}
        />
        <Checkbox
          label={t("extensions.subagents.extensionLoading.selectedOnly")}
          checked={onlySelected}
          onChange={(event) => { setOnlySelected(event.target.checked); setPage(1); }}
        />
        <div className="ext-subagent-extension-auto-include">
          <span className="ext-subagent-extension-muted" title={autoIncludeLabel}>{autoIncludeLabel}</span>
          <SettingsToggle checked={autoInclude} label={autoIncludeLabel} disabled={!canEditSelection} onChange={toggleAutoInclude} />
        </div>
      </div>
      <div className="ext-subagent-extension-results" key={JSON.stringify([query, onlySelected, page])}>
        {privateSkills?.status === "error" || privateSkills?.status === "duplicate" ? (
          <p className="ext-sheet-error" role="alert">
            {t(privateSkills.status === "duplicate" ? "extensions.subagents.extensionLoading.privateSkillDuplicate"
              : "extensions.subagents.extensionLoading.privateSkillImportError")}
          </p>
        ) : null}
        {!result ? (
          <p className="ext-subagent-extension-muted" role="status">{t("settings.loadingCapabilities")}</p>
        ) : !catalogReady ? (
          <div className="ext-subagent-extension-controls">
            <p className="ext-subagent-extension-muted" role="alert">{t("extensions.subagents.extensionLoading.catalogError")}</p>
            <Button variant="ghost" onClick={retry}>{t("errors.action.retry")}</Button>
          </div>
        ) : null}
        {visible.length ? (
          <ul className="ext-subagent-extension-list">
            {visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ id, name, description }) => {
              const privateEntry = privateById.get(id);
              const details = privateEntry ? [
                t("extensions.subagents.extensionLoading.privateSkill"),
                privateEntry.pending ? t("extensions.subagents.extensionLoading.privateSkillPending") : null,
                description,
              ].filter(Boolean).join(" · ") : description;
              return (
                <li key={id} title={details ? [name, details].join("\n") : name}>
                  <Checkbox
                    checked={selected.has(id)}
                    disabled={!canEditSelection}
                    label={<>
                      <span className="ext-subagent-extension-item-name">{name}</span>
                      {details ? <span className="ext-subagent-extension-muted">{details}</span> : null}
                    </>}
                    onChange={(event) => toggle([id], event.target.checked)}
                  />
                  {privateEntry?.pending && <TooltipButton
                    type="button" disabled={importing}
                    ariaLabel={t("extensions.subagents.extensionLoading.discardPreview", { name })}
                    tooltip={t("extensions.subagents.extensionLoading.discardPreview", { name })}
                    onClick={() => discardPreview(id)}
                  >
                    <IconX size={14} />
                  </TooltipButton>}
                </li>
              );
            })}
          </ul>
        ) : catalogReady ? (
          <p className="ext-subagent-extension-muted">{t("settings.capabilityNoMatches")}</p>
        ) : null}
      </div>
      <div className="ext-subagent-extension-controls ext-subagent-extension-pagination">
        {!off && (catalogReady || rule.include !== undefined) ? (
          <span className="ext-subagent-extension-muted" aria-live="polite">
            {t("extensions.subagents.extensionLoading.selected", { count: selected.size })}
          </span>
        ) : null}
        <div className="ext-subagent-extension-controls" aria-label={t("extensions.subagents.extensionLoading.pages")} role="group">
          <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("extensions.subagents.extensionLoading.previous")}</Button>
          <span className="ext-subagent-extension-muted">
            {t("extensions.subagents.extensionLoading.page", { page, total: totalPages })}
          </span>
          <Button variant="ghost" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>{t("extensions.subagents.extensionLoading.next")}</Button>
        </div>
      </div>
    </div>
  );
}

export function SubagentExtensionsPage({
  inheritTools, editing, value, privateSkills = EMPTY_ITEMS, pendingPrivateSkills = EMPTY_ITEMS, onCancel, onDone,
}: LoadingModeProps & {
  value?: SubagentExtensionLoading;
  privateSkills?: readonly SubagentPrivateSkill[];
  pendingPrivateSkills?: readonly SubagentPrivateSkill[];
  onCancel: () => void;
  onDone: (value: SubagentExtensionLoading | undefined, imports: readonly SubagentPrivateSkill[]) => void;
}) {
  const { t } = useTranslation();
  const projectPath = useAppStore((state) => state.workspace?.path ?? null);
  const sessionId = useAppStore((state) => state.sessions.find((session) =>
    session.id === state.activeSessionId && session.source !== "remote")?.id);
  const id = useId();
  const [category, setCategory] = useState<ExtensionCategory>("skills");
  const [draft, setDraft] = useState(value);
  const [pendingSkills, setPendingSkills] = useState(pendingPrivateSkills);
  const [importStatus, setImportStatus] = useState<SkillImportStatus>("idle");
  const importRequest = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setImportStatus("idle");
    return () => { importRequest.current = undefined; };
  }, [projectPath, sessionId]);

  function discardSkill(id: string) {
    setPendingSkills(current => current.filter(skill => skill.id !== id));
    setImportStatus("idle");
  }

  async function importSkill(sourceKind: SkillImportKind) {
    if (importRequest.current) return;
    const request = Symbol();
    importRequest.current = request;
    setImportStatus("pending");
    try {
      const preview = await api.previewSubagentSkill(sourceKind);
      if (importRequest.current !== request) return;
      if ("skill" in preview) {
        const { skill } = preview;
        const nameKey = skill.name.toLowerCase();
        if ([...privateSkills, ...pendingSkills].some(({ id, name }) => id === skill.id || name.toLowerCase() === nameKey)) {
          setImportStatus("duplicate");
          return;
        }
        setPendingSkills((current) => [skill, ...current]);
        setDraft((current) => {
          // Implicit and dynamic selections already include a fresh preview ID.
          if (!current?.skills?.include) return current;
          return { ...current, skills: setSubagentExtensionSelected(current.skills, [skill.id], true) };
        });
      }
      setImportStatus("idle");
    } catch {
      if (importRequest.current === request) setImportStatus("error");
    } finally {
      if (importRequest.current === request) importRequest.current = undefined;
    }
  }

  const catalogs = {
    skills: useSubagentExtensionCatalog("skills", projectPath, sessionId),
    mcp: useSubagentExtensionCatalog("mcp", projectPath, sessionId),
    plugins: useSubagentExtensionCatalog("plugins", projectPath, sessionId),
  };
  const tabsRef = useRef<HTMLDivElement>(null);

  // SegmentedControl does not expose per-tab tabIndex. Keep roving focus
  // local to this tablist instead of changing other Settings controls.
  useLayoutEffect(() => {
    tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]').forEach((tab) => {
      tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
    });
  }, [category]);

  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabs = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const current = tabs.findIndex((tab) => tab === event.target);
    if (current < 0) return;
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      case "ArrowLeft": next = (current + (rtl ? 1 : -1) + tabs.length) % tabs.length; break;
      case "ArrowRight": next = (current + (rtl ? -1 : 1) + tabs.length) % tabs.length; break;
      default: return;
    }
    const button = tabs[next];
    const nextCategory = SUBAGENT_EXTENSION_CATEGORIES[next];
    if (!button || !nextCategory) return;
    event.preventDefault();
    setCategory(nextCategory);
    button.focus();
  }

  const tab = (kind: ExtensionCategory) => `${id}-${kind}-tab`;
  const panel = (kind: ExtensionCategory) => `${id}-${kind}-panel`;

  return (
    <>
      <div className="ext-sheet-body ext-subagent-extensions-page">
        <div className="ext-subagent-extension-tabs" ref={tabsRef} onKeyDown={navigateTabs}>
          <SegmentedControl
            role="tablist"
            label={t("extensions.subagents.extensionLoading.label")}
            value={category}
            onChange={setCategory}
            options={SUBAGENT_EXTENSION_CATEGORIES.map((kind) => {
              const { result } = catalogs[kind];
              const name = t(`extensions.subagents.extensionLoading.${kind}`);
              return { value: kind, id: tab(kind), controls: panel(kind), label: result && "items" in result
                ? t("extensions.subagents.extensionLoading.tabCount", {
                  name, count: result.items.length + (kind === "skills" ? privateSkills.length + pendingSkills.length : 0),
                })
                : name };
            })}
          />
        </div>
        {SUBAGENT_EXTENSION_CATEGORIES.map((kind) => (
          <div key={kind} id={panel(kind)} aria-labelledby={tab(kind)} role="tabpanel" hidden={category !== kind}>
            <SubagentExtensionCategory
              rule={draft?.[kind] ?? { mode: defaultSubagentExtensionMode(kind, inheritTools, editing) }}
              setRule={(next) => setDraft((previous) => ({ ...previous, [kind]: next }))}
              privateSkills={kind === "skills" ? {
                saved: privateSkills, pending: pendingSkills, status: importStatus,
                onImport: importSkill, onDiscard: discardSkill,
              } : undefined}
              {...catalogs[kind]}
            />
          </div>
        ))}
      </div>
      <div className="ext-sheet-actions">
        <div className="ext-sheet-actions-end">
          <Button variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={importStatus === "pending"} onClick={() => onDone(draft, pendingSkills)}>
            {t("extensions.subagents.extensionLoading.done")}
          </Button>
        </div>
      </div>
    </>
  );
}
