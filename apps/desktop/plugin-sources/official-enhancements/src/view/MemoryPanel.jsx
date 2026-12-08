import React from "react";
import { memoryCopy, memoryError } from "./memory-copy.js";
import { Icon } from "./icons.jsx";
import { Badge, Card, Empty, Field, Notice, Row, Segmented, Switch } from "./components.jsx";

const { useCallback, useEffect, useRef, useState } = React;
const SCOPES = ["user", "project"];
const EMPTY_DRAFT = { id: null, title: "", content: "", revision: null };

function contextKey(context) {
  return JSON.stringify([context?.sessionId ?? null, context?.projectKey ?? null]);
}

/**
 * A settings surface for memory, on the same primitives as the capability
 * pages: switches on rows, filled fields, one tonal card per concern. The list
 * and the editor sit side by side so a long list never pushes the editor out of
 * view, which a single column did as soon as more than a few entries existed.
 *
 * It is still a standalone component: with no `bridge` prop it reads appearance
 * from the panel bridge itself, so the page can be opened on its own.
 */
export function MemoryPanel({ bridge, disabled = false, locale: panelLocale, onProposalCount }) {
  const [snapshot, setSnapshot] = useState(null);
  const [standaloneLocale, setLocale] = useState("en");
  const locale = panelLocale ?? standaloneLocale;
  const [scope, setScope] = useState("user");
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [query, setQuery] = useState("");
  const [deleting, setDeleting] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  const live = useRef(false);
  const sequence = useRef(0);
  const latest = useRef(null);
  const writing = useRef(false);
  const refreshPending = useRef(false);
  const editor = useRef(null);
  const copy = memoryCopy(locale);

  const accept = useCallback((next) => {
    const changed = latest.current && contextKey(latest.current.context) !== contextKey(next.context);
    latest.current = next;
    setSnapshot(next);
    if (changed) {
      setScope("user");
      setDraft(EMPTY_DRAFT);
      setDeleting(null);
      setQuery("");
      setNotice({ kind: "status", key: "contextChanged" });
    }
    return changed;
  }, []);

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

  const mutate = useCallback(async (channel, payload, success, clearDraft = false) => {
    if (disabled || writing.current || !live.current) return;
    writing.current = true;
    const request = ++sequence.current;
    setSaving(true);
    setNotice(null);
    try {
      const next = await bridge.invoke(channel, payload);
      if (!live.current || request !== sequence.current) return;
      if (!next || next.ok === false) throw next ?? {};
      const changed = accept(next);
      if (clearDraft) {
        setDraft(EMPTY_DRAFT);
        setDeleting(null);
      }
      if (!changed) setNotice({ kind: "status", key: success });
    } catch (error) {
      if (live.current && request === sequence.current) {
        setNotice({ kind: "alert", error });
      }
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

  const proposals = snapshot?.proposals ?? [];
  useEffect(() => {
    onProposalCount?.(proposals.length);
  }, [proposals.length, onProposalCount]);

  const busy = disabled || loading || saving;
  const settings = snapshot?.settings;
  const available = { user: true, project: Boolean(snapshot?.context?.projectKey) };
  const maxChars = snapshot?.limits?.[scope]?.contentChars ?? 2000;
  const valid = draft.content.trim().length > 0 && draft.content.length <= maxChars;
  const scoped = (snapshot?.entries ?? []).filter((entry) => entry.scope === scope);
  const filtered = scoped.filter((entry) => entry.content.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const setOption = (key) => void mutate("memory.settings", { partial: { [key]: !settings[key] } }, "settingsSaved");
  const saveDraft = (event) => {
    event.preventDefault();
    if (!valid || !available[scope]) return;
    void mutate("memory.save", {
      context: snapshot.context,
      scope,
      title: draft.title,
      content: draft.content,
      ...(draft.id ? { id: draft.id, expectedRevision: draft.revision } : {}),
    }, "saved", true);
  };
  const startEdit = (entry) => {
    setDraft({ id: entry.id, title: entry.title ?? "", content: entry.content, revision: entry.revision });
    setDeleting(null);
    editor.current?.focus();
  };

  if (!settings && disabled) {
    return (
      <Card>
        <Notice tone="warn">{copy.unavailable}</Notice>
      </Card>
    );
  }

  return (
    <div className="oe-stack" lang={locale}>
      {notice ? (
        <Notice tone={notice.kind === "alert" ? "error" : "info"} role={notice.kind === "alert" ? "alert" : "status"}>
          {notice.kind === "alert" ? memoryError(locale, notice.error) : copy[notice.key]}
        </Notice>
      ) : null}
      {loading && !settings ? <p className="oe-hint">{copy.loading}</p> : null}

      {settings ? (
        <>
          {snapshot.toolAvailable === false ? <Notice tone="warn">{copy.toolsUnavailable}</Notice> : null}

          <Card title={copy.title} caption={copy.description}>
            <Row
              title={copy.enabled}
              hint={!settings.enabled ? copy.disabledHint : null}
              control={
                <Switch
                  checked={settings.enabled}
                  label={copy.enabled}
                  disabled={busy}
                  onChange={() => setOption("enabled")}
                />
              }
            />
            <Row
              title={copy.scopeHeading}
              control={
                <Segmented
                  label={copy.scopeHeading}
                  value={[settings.userEnabled, settings.projectEnabled].filter(Boolean).length === 2 ? "both" : settings.projectEnabled ? "project" : settings.userEnabled ? "user" : "none"}
                  disabled={busy}
                  options={[
                    { value: "user", label: copy.user },
                    { value: "project", label: copy.project },
                    { value: "both", label: copy.both },
                    { value: "none", label: copy.none },
                  ]}
                  onChange={(value) =>
                    void mutate("memory.settings", {
                      partial: { userEnabled: value === "user" || value === "both", projectEnabled: value === "project" || value === "both" },
                    }, "settingsSaved")
                  }
                />
              }
            />
            <p className="oe-hint">
              {copy.userHint} {copy.projectHint}
            </p>
            <hr className="oe-separator" />
            <Row
              title={copy.aiReadEnabled}
              hint={copy.aiReadHint}
              control={
                <Switch
                  checked={settings.aiReadEnabled}
                  label={copy.aiReadEnabled}
                  disabled={busy || snapshot.toolAvailable === false}
                  onChange={() => setOption("aiReadEnabled")}
                />
              }
            />
            <Row
              title={copy.aiWriteEnabled}
              hint={copy.aiWriteHint}
              control={
                <Switch
                  checked={settings.aiWriteEnabled}
                  label={copy.aiWriteEnabled}
                  disabled={busy || snapshot.toolAvailable === false}
                  onChange={() => setOption("aiWriteEnabled")}
                />
              }
            />
            <p className="oe-footer-note">{copy.privacy}</p>
          </Card>

          <Card
            title={copy.proposals}
            caption={copy.proposalHint}
            action={<Badge tone={proposals.length ? "accent" : "off"}>{proposals.length}</Badge>}
          >
            {proposals.length === 0 ? (
              <Empty icon="check">{copy.proposalNone}</Empty>
            ) : (
              <ul className="oe-proposal-list">
                {proposals.map((proposal) => (
                  <li key={proposal.id} className="oe-proposal">
                    {proposal.title ? <p className="oe-entry-title">{proposal.title}</p> : null}
                    <p className="oe-proposal-body">{proposal.content}</p>
                    <div className="oe-editor-actions">
                      <button
                        className="oe-btn oe-btn-primary"
                        type="button"
                        disabled={busy}
                        onClick={() => void mutate("memory.acceptProposal", { id: proposal.id }, "proposalAccepted")}
                      >
                        {copy.proposalAccept}
                      </button>
                      <button
                        type="button"
                        className="oe-btn oe-btn-ghost"
                        disabled={busy}
                        onClick={() => void mutate("memory.rejectProposal", { id: proposal.id }, "proposalRejected")}
                      >
                        {copy.proposalReject}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card
            title={copy.manage}
            caption={scope === "project" && snapshot.context.projectKey
              ? `${copy.currentProject}: ${snapshot.context.projectLabel || snapshot.context.projectKey}`
              : copy.count(scoped.length)}
            action={
              <button type="button" className="oe-icon-btn" disabled={busy} title={copy.refresh} aria-label={copy.refresh} onClick={() => void load()}>
                <Icon name="refresh" />
              </button>
            }
            flush
          >
            <Row
              plain
              title={copy.scope}
              control={
                <Segmented
                  label={copy.scope}
                  value={scope}
                  disabled={busy}
                  options={SCOPES.map((level) => ({
                    value: level,
                    label: available[level] ? copy[level] : `${copy[level]} · ${copy.noProject}`,
                  }))}
                  onChange={(value) => {
                    if (!available[value]) return;
                    setScope(value);
                    setDraft(EMPTY_DRAFT);
                    setDeleting(null);
                    setQuery("");
                  }}
                />
              }
            />

            {/* Two panes: the list and the editor keep their own scroll, so a
                long list cannot push the form out of reach. */}
            <div className="oe-split">
              <div className="oe-pane oe-pane-list">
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
                {filtered.length === 0 ? (
                  <Empty icon="brain">{scoped.length ? copy.noResults : copy.empty}</Empty>
                ) : (
                  <ul className="oe-list">
                    {filtered.map((entry) => (
                      <li key={entry.id} className="oe-entry" data-active={draft.id === entry.id ? "true" : undefined}>
                        <button type="button" className="oe-entry-main" disabled={busy} onClick={() => startEdit(entry)}>
                          {entry.title ? <span className="oe-entry-title">{entry.title}</span> : null}
                          <span className="oe-entry-body">{entry.content}</span>
                        </button>
                        <div className="oe-entry-meta">
                          <Badge tone={entry.source === "ai" ? "accent" : "neutral"}>
                            {entry.source === "ai" ? copy.ai : copy.manual}
                          </Badge>
                          <span>{copy.revision(entry.revision)}</span>
                          <div className="oe-entry-actions" style={{ marginLeft: "auto" }}>
                            <button type="button" className="oe-icon-btn" title={copy.edit} aria-label={copy.edit} disabled={busy} onClick={() => startEdit(entry)}>
                              <Icon name="pencil" />
                            </button>
                            <button
                              type="button"
                              className="oe-icon-btn is-danger"
                              title={copy.remove}
                              aria-label={copy.remove}
                              disabled={busy}
                              onClick={() => setDeleting(entry.id)}
                            >
                              <Icon name="trash" />
                            </button>
                          </div>
                        </div>
                        {deleting === entry.id ? (
                          <div className="oe-entry-confirm" role="group" aria-label={copy.confirmDelete}>
                            <p>{copy.confirmDelete}</p>
                            <div className="oe-editor-actions">
                              <button
                                className="oe-btn oe-btn-secondary"
                                type="button"
                                disabled={busy}
                                onClick={() => void mutate("memory.delete", { context: snapshot.context, scope, id: entry.id, expectedRevision: entry.revision }, "deleted", true)}
                                style={{ color: "var(--oe-error)" }}
                              >
                                {copy.confirm}
                              </button>
                              <button type="button" className="oe-btn oe-btn-ghost" disabled={busy} onClick={() => setDeleting(null)}>
                                {copy.cancel}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <form className="oe-pane oe-pane-editor" onSubmit={saveDraft}>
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
                    rows={6}
                    value={draft.content}
                    maxLength={maxChars}
                    disabled={busy || !available[scope]}
                    onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
                  />
                </Field>
                <div className="oe-editor-actions">
                  {draft.id ? (
                    <button type="button" className="oe-btn oe-btn-ghost" disabled={busy} onClick={() => setDraft(EMPTY_DRAFT)}>
                      {copy.cancel}
                    </button>
                  ) : null}
                  <button className="oe-btn oe-btn-primary" type="submit" disabled={busy || !valid || !available[scope]}>
                    {saving ? copy.saving : draft.id ? copy.update : copy.add}
                  </button>
                </div>
              </form>
            </div>
          </Card>
        </>
      ) : null}
    </div>
  );
}
