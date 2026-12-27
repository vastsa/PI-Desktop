import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { isSubagentExtensionSelected, type SubagentExtensionLoading } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { Button, Checkbox, Input, SegmentedControl, SettingsToggle } from "../ui";
import { matchesCapabilitySearch } from "./AgentCapabilityLayout";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import {
  SUBAGENT_EXTENSION_CATEGORIES,
  SUBAGENT_EXTENSION_MODES,
  defaultSubagentExtensionMode,
  useSubagentExtensionCatalog,
  type ExtensionCatalogEntry,
  type ExtensionCatalogResult,
  type ExtensionCategory,
  type ExtensionRule,
} from "./subagent-extension-settings";

const PAGE_SIZE = 8;
const EMPTY_ITEMS: ExtensionCatalogEntry[] = [];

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

function SubagentExtensionCategory({ rule, setRule, result, retry }: {
  rule: ExtensionRule;
  setRule: (value: ExtensionRule) => void;
  result: ExtensionCatalogResult | undefined;
  retry: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [requestedPage, setPage] = useState(1);
  // During this edit, retain historical IDs across both representations even
  // if they aren't present in the current catalog.
  const [rememberedIds, setRememberedIds] = useState<ReadonlySet<string>>(() => new Set());
  const items = result && "items" in result ? result.items : EMPTY_ITEMS;
  const catalogReady = result !== undefined && "items" in result;
  const off = rule.mode === "off";
  const canEditSelection = catalogReady && !off;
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
    const next = new Set(autoInclude ? rule.exclude : rule.include);
    for (const id of ids) {
      if (checked !== autoInclude) next.add(id);
      else next.delete(id);
    }
    setRule(autoInclude
      ? (next.size ? { mode: rule.mode, exclude: [...next] } : { mode: rule.mode })
      : { mode: rule.mode, include: [...next] });
    setPage(page);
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
        label={t("extensions.subagents.extensionLoading.mode")}
        value={rule.mode}
        options={SUBAGENT_EXTENSION_MODES.map((mode) => ({ id: mode, label: t(`extensions.subagents.extensionLoading.modeLabel.${mode}`) }))}
        onChange={(value) => {
          const mode = SUBAGENT_EXTENSION_MODES.find((candidate) => candidate === value);
          if (mode) setRule({ ...rule, mode });
        }}
      />
      <p className="ext-subagent-extension-muted">{t(`extensions.subagents.extensionLoading.hint.${rule.mode}`)}</p>
      <Input
        type="search"
        aria-label={t("extensions.subagents.extensionLoading.search")}
        placeholder={t("extensions.subagents.extensionLoading.search")}
        value={query}
        onChange={(event) => { setQuery(event.target.value); setPage(1); }}
      />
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
        {!result ? (
          <p className="ext-subagent-extension-muted" role="status">{t("settings.loadingCapabilities")}</p>
        ) : !catalogReady ? (
          <div className="ext-subagent-extension-controls">
            <p className="ext-subagent-extension-muted" role="alert">{t("extensions.subagents.extensionLoading.catalogError")}</p>
            <Button variant="ghost" onClick={retry}>{t("errors.action.retry")}</Button>
          </div>
        ) : visible.length ? (
          <ul className="ext-subagent-extension-list">
            {visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ id, name, description }) => (
              <li key={id} title={description ? [name, description].join("\n") : name}>
                <Checkbox
                  checked={selected.has(id)}
                  disabled={!canEditSelection}
                  label={<>
                    <span className="ext-subagent-extension-item-name">{name}</span>
                    {description ? <span className="ext-subagent-extension-muted">{description}</span> : null}
                  </>}
                  onChange={(event) => toggle([id], event.target.checked)}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="ext-subagent-extension-muted">{t("settings.capabilityNoMatches")}</p>
        )}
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

export function SubagentExtensionsPage({ inheritTools, editing, value, onCancel, onDone }: LoadingModeProps & {
  value?: SubagentExtensionLoading;
  onCancel: () => void;
  onDone: (value: SubagentExtensionLoading | undefined) => void;
}) {
  const { t } = useTranslation();
  const projectPath = useAppStore((state) => state.workspace?.path ?? null);
  const sessionId = useAppStore((state) => state.sessions.find((session) =>
    session.id === state.activeSessionId && session.source !== "remote")?.id);
  const id = useId();
  const [category, setCategory] = useState<ExtensionCategory>("skills");
  const [draft, setDraft] = useState(value);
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
                ? t("extensions.subagents.extensionLoading.tabCount", { name, count: result.items.length })
                : name };
            })}
          />
        </div>
        {SUBAGENT_EXTENSION_CATEGORIES.map((kind) => (
          <div key={kind} id={panel(kind)} aria-labelledby={tab(kind)} role="tabpanel" hidden={category !== kind}>
            <SubagentExtensionCategory
              rule={draft?.[kind] ?? { mode: defaultSubagentExtensionMode(kind, inheritTools, editing) }}
              setRule={(next) => setDraft((previous) => ({ ...previous, [kind]: next }))}
              {...catalogs[kind]}
            />
          </div>
        ))}
      </div>
      <div className="ext-sheet-actions">
        <div className="ext-sheet-actions-end">
          <Button variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
          <Button variant="primary" onClick={() => onDone(draft)}>{t("extensions.subagents.extensionLoading.done")}</Button>
        </div>
      </div>
    </>
  );
}
