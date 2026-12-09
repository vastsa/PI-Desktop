import React from "react";
import { memoryCopy, memoryError } from "./memory-copy.js";
import { Icon } from "./icons.jsx";
import { Badge, Empty, Field, Notice, Segmented, Switch } from "./components.jsx";

const { useCallback, useEffect, useRef, useState } = React;
const SCOPES = ["user", "project"];
const EMPTY_DRAFT = { id: null, title: "", content: "", revision: null };

function contextKey(context) {
  return JSON.stringify([context?.sessionId ?? null, context?.projectKey ?? null]);
}

/**
 * One threshold field.
 *
 * The number is committed on blur or Enter, never per keystroke: every commit is
 * a settings write, and clamping mid-typing would fight what the user is typing.
 * `min` is the only bound the host and this page agree on — the upper bound
 * belongs to the compaction model's input budget, which the page can only
 * describe.
 */
function NumberField({ label, value, min, disabled, onCommit }) {
  const [draft, setDraft] = useState(String(value ?? ""));
  useEffect(() => setDraft(String(value ?? "")), [value]);
  const commit = () => {
    const number = Number.parseInt(draft, 10);
    if (!Number.isSafeInteger(number) || number === value) {
      setDraft(String(value ?? ""));
      return;
    }
    onCommit(number);
  };
  return (
    <input
      className="oe-input oe-number"
      type="number"
      inputMode="numeric"
      min={min}
      aria-label={label}
      disabled={disabled}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.currentTarget.blur();
      }}
    />
  );
}

/**
 * The memory workspace.
 *
 * Settings and records are separated, because they answer different questions
 * and are visited at different rates: the switches are read once, the records
 * are read every time. So the switches fold into a disclosure whose summary
 * states all four of them at a glance — opened by default while memory is off,
 * which is the one moment they must be seen — and the rest of the page is a
 * list beside the record it shows.
 *
 * A record is read before it is edited: clicking a row shows the full text with
 * its own actions, and only "Edit" turns the row into a form. Nothing waits for
 * a confirmation on the way in either — a memory the assistant wrote is already
 * in force — so the surface has no queue, no accept, and no reject.
 *
 * It is still a standalone component: with no `bridge` prop it reads appearance
 * from the panel bridge itself, so the page can be opened on its own.
 */
export function MemoryPanel({ bridge, disabled = false, locale: panelLocale, onEnabled }) {
  const [snapshot, setSnapshot] = useState(null);
  const [standaloneLocale, setLocale] = useState("en");
  const locale = panelLocale ?? standaloneLocale;
  const copy = memoryCopy(locale);
  const [scope, setScope] = useState("user");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(null);
  const [draft, setDraft] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  const live = useRef(false);
  const sequence = useRef(0);
  const latest = useRef(null);
  const writing = useRef(false);
  const refreshPending = useRef(false);
  const editor = useRef(null);

  const reset = useCallback(() => {
    setSelected(null);
    setDraft(null);
    setDeleting(false);
    setQuery("");
  }, []);

  const accept = useCallback((next) => {
    const changed = latest.current && contextKey(latest.current.context) !== contextKey(next.context);
    latest.current = next;
    setSnapshot(next);
    if (changed) {
      setScope("user");
      reset();
      setNotice({ kind: "status", key: "contextChanged" });
    }
    return changed;
  }, [reset]);

  const load = useCallback(async () => {
    if (disabled || !live.current) return;
    if (writing.current) {
      refreshPending.current = true;
      return;
    }
    const request = ++sequence.current;
    setLoading(true);
    try {
      const next = await bridge.invoke("memory.state", {});
      if (!live.current || request !== sequence.current) return;
      if (!next || next.ok === false) throw next ?? {};
      setNotice(null);
      accept(next);
    } catch (error) {
      if (live.current && request === sequence.current) {
        setNotice({ kind: "alert", error });
      }
    } finally {
      if (live.current && request === sequence.current) setLoading(false);
    }
  }, [bridge, disabled, accept]);

  useEffect(() => {
    live.current = true;
    const onFocus = () => void load();
    let localeEventSeen = false;
    const onAppearance = (appearance) => {
      localeEventSeen = true;
      if (live.current) setLocale(appearance?.locale || "en");
    };
    const unsubscribe = panelLocale == null ? bridge?.on?.("appearance:changed", onAppearance) : null;
    if (panelLocale == null) {
      bridge.invoke("app.getAppearance", {}).then((appearance) => {
        if (!localeEventSeen && live.current) setLocale(appearance?.locale || "en");
      }).catch(() => { /* Keep the English fallback when appearance is unavailable. */ });
    }
    window.addEventListener("focus", onFocus);
    void load();
    return () => {
      live.current = false;
      sequence.current += 1;
      window.removeEventListener("focus", onFocus);
      if (typeof unsubscribe === "function") unsubscribe();
      else if (panelLocale == null) bridge?.off?.("appearance:changed", onAppearance);
    };
  }, [bridge, load, panelLocale == null]);

  /** One write at a time; the newest snapshot wins and a stale answer is dropped. */
  const mutate = useCallback(async (channel, payload, success) => {
    if (disabled || writing.current || !live.current) return null;
    writing.current = true;
    const request = ++sequence.current;
    setSaving(true);
    setNotice(null);
    try {
      const next = await bridge.invoke(channel, payload);
      if (!live.current || request !== sequence.current) return null;
      if (!next || next.ok === false) throw next ?? {};
      const changed = accept(next);
      if (!changed) setNotice({ kind: "status", key: success });
      return next;
    } catch (error) {
      if (live.current && request === sequence.current) {
        setNotice({ kind: "alert", error });
      }
      return null;
    } finally {
      writing.current = false;
      if (live.current && request === sequence.current) {
        setSaving(false);
        if (refreshPending.current) {
          refreshPending.current = false;
          void load();
        }
      }
    }
  }, [bridge, disabled, accept, load]);
  const settings = snapshot?.settings;
  const models = snapshot?.models ?? [];
  const minimums = snapshot?.limits?.minimums ?? {};
  const limitRows = settings ? [
    {
      scope: "user",
      label: copy.user,
      fields: [
        ["userContentChars", copy.thresholdContent],
        ["userEntries", copy.thresholdEntries],
        ["userTotalChars", copy.thresholdTotal],
      ],
    },
    {
      scope: "project",
      label: copy.project,
      fields: [
        ["projectContentChars", copy.thresholdContent],
        ["projectEntries", copy.thresholdEntries],
        ["projectTotalChars", copy.thresholdTotal],
      ],
    },
  ] : [];
  useEffect(() => {
    if (settings) onEnabled?.(settings.enabled === true);
  }, [settings?.enabled, onEnabled]);
  const entries = snapshot?.entries ?? [];
  // Settings start open while memory is off, which is the one moment they must
  // be seen; from then on the disclosure keeps whatever the user chose.
  useEffect(() => {
    if (!snapshot?.settings) return;
    setSettingsOpen((current) => current ?? !snapshot.settings.enabled);
  }, [snapshot?.settings?.enabled]);

  const available = { user: true, project: Boolean(snapshot?.context?.projectKey) };
  const busy = disabled || loading || saving;
  const maxChars = snapshot?.limits?.[scope]?.contentChars ?? 2000;
  const scoped = entries.filter((entry) => entry.scope === scope);
  const needle = query.trim().toLocaleLowerCase();
  const listed = needle
    ? scoped.filter((entry) => `${entry.title ?? ""}\n${entry.content}`.toLocaleLowerCase().includes(needle))
    : scoped;
  const record = selected ? entries.find((entry) => entry.id === selected) ?? null : null;
  const valid = Boolean(draft) && draft.content.trim().length > 0 && draft.content.length <= maxChars;
  const openSettings = settingsOpen ?? false;
  const levelName = (level) => (available[level] ? copy[level] : `${copy[level]} · ${copy.noProject}`);
  const activeLevels = settings
    ? [settings.userEnabled, settings.projectEnabled].filter(Boolean).length === 2
      ? copy.levelsBoth
      : settings.projectEnabled
        ? copy.scopeProject
        : settings.userEnabled
          ? copy.scopeUser
          : copy.levelsNone
    : "";

  const formatDate = (value) => {
    try {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) return "";
      return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
    } catch {
      return "";
    }
  };

  const setOption = (key) => void mutate("memory.settings", { partial: { [key]: !settings[key] } }, "settingsSaved");
  const pickScope = (value) => {
    if (!available[value]) return;
    setScope(value);
    reset();
  };
  const openRecord = (entry) => {
    setSelected(entry.id);
    setDraft(null);
    setDeleting(false);
  };
  const startCreate = () => {
    setSelected(null);
    setDeleting(false);
    setDraft({ ...EMPTY_DRAFT });
    window.setTimeout(() => editor.current?.focus(), 0);
  };
  const startEdit = (entry) => {
    setDeleting(false);
    setDraft({ id: entry.id, title: entry.title ?? "", content: entry.content, revision: entry.revision });
    window.setTimeout(() => editor.current?.focus(), 0);
  };
  const saveDraft = async (event) => {
    event.preventDefault();
    if (!valid || !available[scope]) return;
    const pending = draft;
    const next = await mutate("memory.save", {
      context: snapshot.context,
      scope,
      title: pending.title,
      content: pending.content,
      ...(pending.id ? { id: pending.id, expectedRevision: pending.revision } : {}),
    }, "saved");
    if (!next) return;
    setDraft(null);
    const written = (next.entries ?? []).find((entry) => entry.scope === scope
      && entry.content === pending.content.trim());
    setSelected(written?.id ?? null);
    // A full level is compressed before the write lands, so say so: the list on
    // the left is not the list the user was looking at a moment ago.
    if (next.compressed) setNotice({ kind: "status", key: "compressed" });
  };
  const removeRecord = async (entry) => {
    const next = await mutate("memory.delete", {
      context: snapshot.context,
      scope,
      id: entry.id,
      expectedRevision: entry.revision,
    }, "deleted");
    if (!next) return;
    setSelected(null);
    setDraft(null);
    setDeleting(false);
  };

  if (!settings) {
    return (
      <div className="oe-stack" lang={locale}>
        {notice ? (
          <Notice tone={notice.kind === "alert" ? "error" : "info"} role={notice.kind === "alert" ? "alert" : "status"}>
            {notice.kind === "alert" ? memoryError(locale, notice.error) : copy[notice.key]}
          </Notice>
        ) : null}
        <p className="oe-hint">{loading || !disabled ? copy.loading : copy.unavailable}</p>
      </div>
    );
  }

  return (
    <div className="oe-memory" lang={locale}>
      {notice ? (
        <Notice tone={notice.kind === "alert" ? "error" : "info"} role={notice.kind === "alert" ? "alert" : "status"}>
          {notice.kind === "alert" ? memoryError(locale, notice.error) : copy[notice.key]}
        </Notice>
      ) : null}
      {snapshot.toolAvailable === false ? <Notice tone="warn">{copy.toolsUnavailable}</Notice> : null}

      {/* Settings answer "how does memory behave"; the records answer "what is
          in it". The disclosure keeps the second question in view. */}
      <details
        className="oe-disclosure"
        open={openSettings}
        onToggle={(event) => setSettingsOpen(event.currentTarget.open)}
      >
        <summary>
          <span className="oe-summary-line">
            <Icon name="sliders" />
            <span>{copy.settings}</span>
          </span>
          <span className="oe-summary-line">
            <span>
              {copy.settingsSummary({
                enabled: settings.enabled,
                levels: activeLevels,
                read: settings.aiReadEnabled,
                write: settings.aiWriteEnabled,
              })}
            </span>
            <Icon name="chevron" className="oe-disclosure-caret" />
          </span>
        </summary>
        <div className="oe-disclosure-body">
          <div className="oe-row">
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.enabled}</span>
              {!settings.enabled ? <span className="oe-row-hint">{copy.disabledHint}</span> : null}
            </div>
            <div className="oe-row-control">
              <Switch checked={settings.enabled} label={copy.enabled} disabled={busy} onChange={() => setOption("enabled")} />
            </div>
          </div>
          <div className="oe-row">
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.scopeHeading}</span>
            </div>
            <div className="oe-row-control">
              <Segmented
                label={copy.scopeHeading}
                value={[settings.userEnabled, settings.projectEnabled].filter(Boolean).length === 2
                  ? "both"
                  : settings.projectEnabled ? "project" : settings.userEnabled ? "user" : "none"}
                disabled={busy}
                options={[
                  { value: "user", label: copy.user },
                  { value: "project", label: copy.project },
                  { value: "both", label: copy.both },
                  { value: "none", label: copy.none },
                ]}
                onChange={(value) => void mutate("memory.settings", {
                  partial: { userEnabled: value === "user" || value === "both", projectEnabled: value === "project" || value === "both" },
                }, "settingsSaved")}
              />
            </div>
          </div>
          <p className="oe-hint">{copy.userHint} {copy.projectHint}</p>
          <div className="oe-row">
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.aiReadEnabled}</span>
              <span className="oe-row-hint">{copy.aiReadHint}</span>
            </div>
            <div className="oe-row-control">
              <Switch
                checked={settings.aiReadEnabled}
                label={copy.aiReadEnabled}
                disabled={busy || snapshot.toolAvailable === false}
                onChange={() => setOption("aiReadEnabled")}
              />
            </div>
          </div>
          <div className="oe-row">
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.aiWriteEnabled}</span>
              <span className="oe-row-hint">{copy.aiWriteHint}</span>
            </div>
            <div className="oe-row-control">
              <Switch
                checked={settings.aiWriteEnabled}
                label={copy.aiWriteEnabled}
                disabled={busy || snapshot.toolAvailable === false}
                onChange={() => setOption("aiWriteEnabled")}
              />
            </div>
          </div>
          <div className="oe-row">
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.compactionModel}</span>
              <span className="oe-row-hint">{copy.compactionModelHint}</span>
            </div>
            <div className="oe-row-control">
              <select
                className="oe-select"
                aria-label={copy.compactionModel}
                disabled={busy || !models.length}
                value={settings.compactionModelKey ?? ""}
                onChange={(event) => void mutate("memory.settings", {
                  partial: { compactionModelKey: event.target.value },
                }, "settingsSaved")}
              >
                <option value="">{copy.compactionModelFollow}</option>
                {models.map((model) => (
                  <option key={model.key} value={model.key}>{model.label || model.key}</option>
                ))}
              </select>
            </div>
          </div>
          {/* Minimums are the only bound this page enforces. The maximum belongs
              to the compaction model's input budget, which the panel cannot read,
              so the hint states the rule instead of inventing a number. */}
          <section className="oe-limits" aria-label={copy.thresholds}>
            <div className="oe-row-text">
              <span className="oe-row-title">{copy.thresholds}</span>
              <span className="oe-row-hint">{copy.thresholdsHint}</span>
            </div>
            {limitRows.map((row) => (
              <div className="oe-limit-row" key={row.scope}>
                <span className="oe-limit-level">{row.label}</span>
                {row.fields.map(([key, label]) => (
                  <label className="oe-limit-field" key={key}>
                    <span className="oe-limit-label">{label}</span>
                    <NumberField
                      label={`${row.label} ${label}`}
                      value={settings.limits?.[key]}
                      min={minimums[key]}
                      disabled={busy}
                      onCommit={(number) => void mutate("memory.settings", {
                        partial: { limits: { [key]: number } },
                      }, "settingsSaved")}
                    />
                    <span className="oe-limit-min">{copy.minimumNote(minimums[key])}</span>
                  </label>
                ))}
              </div>
            ))}
          </section>
          <p className="oe-footer-note">{copy.privacy}</p>
        </div>
      </details>

      <section className="oe-workspace" aria-label={copy.manage}>
        <header className="oe-workspace-head">
          <div className="oe-workspace-heading">
            <h3 className="oe-card-title">{copy.manage}</h3>
            <p className="oe-card-caption">
              {scope === "project" && snapshot.context.projectKey
                ? `${copy.currentProject}: ${snapshot.context.projectLabel || snapshot.context.projectKey}`
                : copy.count(scoped.length)}
            </p>
          </div>
          <div className="oe-workspace-actions">
            <button
              type="button"
              className="oe-btn oe-btn-secondary"
              disabled={busy || !available[scope]}
              onClick={startCreate}
            >
              <Icon name="plus" />
              {copy.newEntry}
            </button>
            <button
              type="button"
              className="oe-icon-btn"
              title={copy.refresh}
              aria-label={copy.refresh}
              disabled={busy}
              onClick={() => void load()}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </header>

        <div className="oe-toolbar">
          <Segmented
            label={copy.scope}
            value={scope}
            disabled={busy}
            options={SCOPES.map((level) => ({
              value: level,
              label: levelName(level),
              // A level with no project behind it stays visible and unusable.
              disabled: !available[level],
            }))}
            onChange={pickScope}
          />
          <label className="oe-search">
            <Icon name="search" />
            <input
              type="search"
              value={query}
              disabled={busy}
              placeholder={copy.search}
              aria-label={copy.search}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <span className="oe-toolbar-count">{copy.count(listed.length)}</span>
        </div>

        {/* Two panes with their own scroll: a long list never pushes the record
            out of reach, and the record never has to be clipped to fit. */}
        <div className="oe-split">
          <div className="oe-pane oe-pane-list" role="list">
            {listed.length === 0 ? (
              <Empty icon="brain">{scoped.length ? copy.noResults : copy.empty}</Empty>
            ) : (
              listed.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="listitem"
                  className="oe-entry"
                  data-active={record?.id === entry.id ? "true" : undefined}
                  aria-current={record?.id === entry.id ? "true" : undefined}
                  disabled={busy}
                  onClick={() => openRecord(entry)}
                >
                  <span className="oe-entry-head">
                    <span className="oe-entry-title">{entry.title || copy.untitled}</span>
                    <Badge tone={entry.source === "ai" ? "accent" : "neutral"}>
                      {entry.source === "ai" ? copy.ai : copy.manual}
                    </Badge>
                  </span>
                  <span className="oe-entry-body">{entry.content}</span>
                  <span className="oe-entry-meta">{copy.updated(formatDate(entry.updatedAt))}</span>
                </button>
              ))
            )}
          </div>

          <div className="oe-pane oe-pane-detail">
            {draft ? (
              <form className="oe-detail-form" onSubmit={saveDraft}>
                <Field label={copy.titleLabel} htmlFor="memory-title" hint={copy.titleHint}>
                  <input
                    id="memory-title"
                    type="text"
                    className="oe-input"
                    value={draft.title}
                    disabled={busy || !available[scope]}
                    onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))}
                  />
                </Field>
                <Field
                  label={copy.content}
                  htmlFor="memory-content"
                  count={`${draft.content.length} / ${maxChars}`}
                  hint={!valid && draft.content.length > 0 ? copy.invalidContent : null}
                >
                  <textarea
                    id="memory-content"
                    ref={editor}
                    className="oe-textarea"
                    rows={8}
                    value={draft.content}
                    maxLength={maxChars}
                    disabled={busy || !available[scope]}
                    onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
                  />
                </Field>
                <div className="oe-editor-actions">
                  <button type="button" className="oe-btn oe-btn-ghost" disabled={busy} onClick={() => setDraft(null)}>
                    {copy.cancel}
                  </button>
                  <button className="oe-btn oe-btn-primary" type="submit" disabled={busy || !valid || !available[scope]}>
                    {saving ? copy.saving : draft.id ? copy.update : copy.add}
                  </button>
                </div>
              </form>
            ) : record ? (
              <article className="oe-detail">
                <header className="oe-detail-head">
                  <h4 className="oe-detail-title">{record.title || copy.untitled}</h4>
                  <div className="oe-detail-actions">
                    <button
                      type="button"
                      className="oe-icon-btn"
                      title={copy.edit}
                      aria-label={copy.edit}
                      disabled={busy}
                      onClick={() => startEdit(record)}
                    >
                      <Icon name="pencil" />
                    </button>
                    <button
                      type="button"
                      className="oe-icon-btn is-danger"
                      title={copy.remove}
                      aria-label={copy.remove}
                      disabled={busy}
                      onClick={() => setDeleting(true)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                </header>
                <p className="oe-detail-body">{record.content}</p>
                <footer className="oe-detail-meta">
                  <Badge tone={record.source === "ai" ? "accent" : "neutral"}>
                    {record.source === "ai" ? copy.ai : copy.manual}
                  </Badge>
                  <span>{copy.revision(record.revision)}</span>
                  <span>{copy.updated(formatDate(record.updatedAt))}</span>
                </footer>
                {deleting ? (
                  <div className="oe-entry-confirm" role="group" aria-label={copy.confirmDelete}>
                    <p>{copy.confirmDelete}</p>
                    <div className="oe-editor-actions">
                      <button type="button" className="oe-btn oe-btn-ghost" disabled={busy} onClick={() => setDeleting(false)}>
                        {copy.cancel}
                      </button>
                      <button
                        type="button"
                        className="oe-btn oe-btn-danger"
                        disabled={busy}
                        onClick={() => void removeRecord(record)}
                      >
                        {copy.confirm}
                      </button>
                    </div>
                  </div>
                ) : null}
              </article>
            ) : (
              <Empty icon="book">{copy.selectHint}</Empty>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
