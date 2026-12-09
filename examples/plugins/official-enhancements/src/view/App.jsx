import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyPreferredAppearance, watchAppearance } from "./appearance.js";
import { panelCopy, panelError, panelLocale } from "./copy.js";
import { Icon } from "./icons.jsx";
import { Badge, Card, Disclosure, Field, Notice, Row, Switch } from "./components.jsx";
import { MemoryPanel } from "./MemoryPanel.jsx";

const bridge = window.pluginBridge;
const EXPECTED_API = 5;
/** Long enough that one sentence is one write, short enough to never be lost. */
const PROMPT_SAVE_DELAY_MS = 600;
const PROMPT_KEYS = ["predictionPrompt", "enhancementPrompt", "titlePrompt"];
const PROMPT_FIELD = {
  predictionPrompt: "prediction-prompt",
  enhancementPrompt: "enhancement-prompt",
  titlePrompt: "title-prompt",
};
const promptDraft = (settings) => Object.fromEntries(PROMPT_KEYS.map((key) => [key, settings[key] ?? ""]));

/** One page per capability: path, on/off key, and where its copy lives. */
const CAPABILITIES = [
  { id: "suggestion", toggle: "predictionsEnabled", title: "suggestion", description: "suggestionDescription", icon: "sparkles" },
  { id: "enhancement", toggle: "promptEnhancementEnabled", title: "enhancement", description: "enhancementDescription", icon: "wand" },
  { id: "titles", toggle: "titlesEnabled", title: "titles", description: "titlesDescription", icon: "tag" },
];
const PAGES = ["capabilities", ...CAPABILITIES.map((capability) => capability.id), "memory", "about"];

async function invoke(channel, payload = {}) {
  try {
    const result = await bridge.invoke(channel, payload);
    return result?.ok === false ? { error: result } : { data: result };
  } catch (error) {
    return { error: error ?? {} };
  }
}

function Status({ status, copy }) {
  if (!status) return null;
  const tone = status.error ? "error" : status.muted ? "info" : "ok";
  const text = status.error
    ? panelError(copy, status.error)
    : typeof copy[status.key] === "function"
      ? copy[status.key](status.value)
      : copy[status.key];
  return <Notice tone={tone}>{text}</Notice>;
}

function ModelPicker({ copy, models, allLevels, prefix, settings, disabled, inheritLabel, hint, onChange }) {
  const value = settings[`${prefix}ModelKey`];
  const thinkingLevel = settings[`${prefix}ThinkingLevel`];
  const selected = models.find((model) => model.key === value);
  const levels = selected ? selected.thinkingLevels ?? [] : allLevels;
  return (
    <div className="oe-grid-2">
      <Field label={copy.model} htmlFor={`${prefix}-model`} hint={!models.length ? copy.noModels : hint}>
        <select
          id={`${prefix}-model`}
          className="oe-select"
          value={value ?? ""}
          disabled={disabled || !models.length}
          onChange={(event) => onChange({ modelKey: event.target.value, thinkingLevel: "" })}
        >
          <option value="">{inheritLabel}</option>
          {models.map((model) => (
            <option key={model.key} value={model.key}>
              {model.providerName ? `${model.label} (${model.providerName})` : model.label}
            </option>
          ))}
        </select>
      </Field>
      <Field
        label={copy.thinking}
        htmlFor={`${prefix}-thinking`}
        hint={selected && !selected.supportsReasoning ? copy.noReasoning : null}
      >
        <select
          id={`${prefix}-thinking`}
          className="oe-select"
          value={thinkingLevel ?? ""}
          disabled={disabled || !levels.length}
          onChange={(event) => onChange({ modelKey: value ?? "", thinkingLevel: event.target.value })}
        >
          <option value="">{copy.thinkingDefault}</option>
          {levels.map((level) => (
            <option key={level} value={level}>
              {copy.levels[level] ?? level}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

/**
 * One instruction prompt.
 *
 * There is no Save button: the editor writes itself a moment after typing
 * stops, and its own hint says so. An emptied field is not written — the plugin
 * would treat an empty instruction as "keep what you had" — so leaving it blank
 * restores the built-in text instead, which is the one thing the old Restore
 * button did.
 */
function PromptEditor({ copy, fieldId, settingKey, label, value, maxChars, hint, disabled, onChange, onBlur }) {
  const blank = value.trim().length === 0;
  return (
    <Field
      label={label}
      htmlFor={fieldId}
      count={copy.promptDisclosure(value.length, maxChars)}
      hint={blank ? copy.promptBlankHint : hint}
    >
      <textarea
        id={fieldId}
        className="oe-textarea"
        value={value}
        rows={6}
        spellCheck={false}
        disabled={disabled}
        maxLength={maxChars}
        onChange={(event) => onChange(settingKey, event.target.value)}
        onBlur={() => onBlur?.(settingKey)}
      />
    </Field>
  );
}

/** The title length accepts a number; the write happens once focus leaves. */
function TitleLength({ copy, limits, value, disabled, onSave }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = async () => {
    const next = draft.trim() === "" ? value : Number(draft);
    const normalized = Number.isFinite(next) ? Math.min(limits.max, Math.max(limits.min, Math.round(next))) : value;
    setDraft(String(normalized));
    if (normalized !== value && (await onSave(normalized)) === false) setDraft(String(value));
  };
  return (
    <Field label={copy.titleLength} htmlFor="title-max-chars" hint={copy.titleLengthHint(limits.min, limits.max)}>
      <input
        id="title-max-chars"
        type="number"
        className="oe-input oe-number"
        min={limits.min}
        max={limits.max}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        onBlur={() => void commit()}
      />
    </Field>
  );
}

function NavItem({ id, icon, label, on, count, current, onSelect }) {
  return (
    <button
      type="button"
      className="oe-nav-item"
      aria-current={current ? "page" : undefined}
      data-on={on ? "true" : undefined}
      onClick={() => onSelect(id)}
    >
      <Icon name={icon} />
      <span className="oe-nav-text">{label}</span>
      {count ? <span className="oe-nav-count">{count}</span> : <span className="oe-nav-dot" aria-hidden="true" />}
    </button>
  );
}

function App() {
  const [locale, setLocale] = useState("en");
  const copy = panelCopy(locale);
  useEffect(
    () =>
      watchAppearance(bridge, (appearance) => {
        const next = panelLocale(appearance?.locale);
        document.documentElement.lang = next;
        document.title = panelCopy(next).title;
        setLocale(next);
      }),
    [],
  );

  const [state, setState] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [pending, setPending] = useState("");
  const writing = useRef(false);
  const [status, setStatus] = useState(null);
  const [prompts, setPrompts] = useState(null);
  const [promptStatus, setPromptStatus] = useState(null);
  const [testResult, setTestResult] = useState(null);
  const [testing, setTesting] = useState(false);
  const [page, setPage] = useState("capabilities");
  const [openPrompts, setOpenPrompts] = useState(false);
  const [memoryOn, setMemoryOn] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await invoke("enhancements.panelState");
    setLoadError(error ?? null);
    if (data) {
      setState(data);
      setPrompts((current) => current ?? promptDraft(data.settings ?? {}));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const settings = state?.settings;
  const stale = (state?.apiVersion ?? 0) < EXPECTED_API;
  const busy = !!pending || stale;
  // Only text that would survive storage counts as pending: a blank editor is
  // turned back into the built-in instruction when focus leaves it.
  const dirtyKeys = prompts && settings
    ? PROMPT_KEYS.filter((key) => prompts[key].trim() && prompts[key] !== (settings[key] ?? ""))
    : [];
  // The signature carries the text itself, not its length: replacing a word with
  // another of the same length must still reschedule the write, or the timer
  // would save the value it was scheduled with.
  const dirtySignature = dirtyKeys.map((key) => `${key}#${prompts[key]}`).join("\u0000");
  /**
   * How many times the same unsaved text has been offered to the plugin.
   *
   * A write can be refused (a host error) or dropped (another write was in
   * flight). Both leave the draft dirty with no state change to reschedule it,
   * so the debounce effect re-arms itself a bounded number of times and then
   * leaves the value on screen and the notice explaining why it did not land.
   */
  const retries = useRef({ signature: "", count: 0 });
  const [retryTick, setRetryTick] = useState(0);
  async function save(partial, isPrompt = false) {
    // `null` means "not attempted": the caller must not read it as a refusal.
    if (!settings || stale || writing.current) return null;

    writing.current = true;
    // What was submitted, so a keystroke that lands while this write is in
    // flight is not replaced by the value the write returns.
    const submitted = isPrompt ? { ...prompts } : null;
    setPending(isPrompt ? "prompts" : "settings");
    const report = isPrompt ? setPromptStatus : setStatus;
    report(null);
    try {
      const { data, error } = await invoke("enhancements.saveSettings", partial);
      if (error) {
        report({ error });
        return false;
      }
      const saved = data?.settings;
      const keys = Object.keys(partial);
      const dropped = keys.filter((key) => !saved || !Object.hasOwn(saved, key));
      if (dropped.length) {
        report({ key: "dropped", value: dropped });
        // The running plugin drops keys it does not know, so these drafts can
        // never be stored. Show what is stored instead of retrying forever, and
        // reload so the window's shape notice takes over.
        if (isPrompt) setPrompts(promptDraft(settings));
        await load();
        return false;
      }
      setState((current) => ({ ...current, settings: saved }));
      if (isPrompt) {
        const stored = promptDraft(saved);
        setPrompts((currentPrompts) => Object.fromEntries(PROMPT_KEYS.map((key) => [
          key,
          submitted && currentPrompts[key] !== submitted[key] ? currentPrompts[key] : stored[key],
        ])));
        report({ key: "promptSaved", value: keys.length });
      } else report({ key: "saved" });
      return true;
    } finally {
      writing.current = false;
      setPending("");
    }
  }

  /**
   * Instruction edits save themselves.
   *
   * The delay is the debounce: a sentence typed over ten seconds is one write,
   * and a window closed straight after typing still lands inside it. Nothing
   * here announces a save button, because there is none to press.
   */
  useEffect(() => {
    if (!dirtyKeys.length || stale) return undefined;
    const timer = window.setTimeout(() => {
      void save(Object.fromEntries(dirtyKeys.map((key) => [key, prompts[key]])), true).then((ok) => {
        if (ok === true) {
          retries.current = { signature: "", count: 0 };
          return;
        }
        // Dropped or refused: offer the same text again, a bounded number of
        // times, because nothing else about this render is going to change.
        const seen = retries.current;
        const count = seen.signature === dirtySignature ? seen.count : 0;
        if (count >= 3) return;
        retries.current = { signature: dirtySignature, count: count + 1 };
        setRetryTick((tick) => tick + 1);
      });
    }, PROMPT_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [dirtySignature, stale, state?.settings, retryTick]);

  // Closing or hiding the window must not drop a write that is still inside the
  // debounce window, so the same save runs once more on the way out.
  useEffect(() => {
    const flush = () => {
      if (!dirtyKeys.length || stale) return;
      void save(Object.fromEntries(dirtyKeys.map((key) => [key, prompts[key]])), true);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [dirtySignature, stale]);

  async function testModel() {
    setTesting(true);
    setTestResult(null);
    const { data, error } = await invoke("enhancements.testModel");
    setTesting(false);
    setTestResult(error ? { error } : { key: "reached", value: data });
  }

  const enabledCount = useMemo(
    () => (settings ? CAPABILITIES.filter((capability) => settings[capability.toggle]).length : 0),
    [settings],
  );

  if (loadError) {
    return (
      <div className="oe-app" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
        <div className="oe-main">
          <Notice tone="error" role="alert">
            {copy.loadError(panelError(copy, loadError))}
          </Notice>
          <div>
            <button type="button" className="oe-btn oe-btn-secondary" onClick={() => void load()}>
              <Icon name="refresh" />
              {copy.retry}
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!settings || !prompts) {
    return (
      <div className="oe-app" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
        <div className="oe-main">
          <p className="oe-hint">{copy.loading}</p>
        </div>
      </div>
    );
  }

  const models = state.models ?? [];
  // What the follow option will actually answer with: the open conversation's
  // model, or — with no conversation open — the model the last one selected.
  const modelLabel = (key) => (key ? models.find((model) => model.key === key)?.label || key : "");
  const sessionLabel = modelLabel(state.sessionModelKey);
  const recentLabel = modelLabel(state.recentModelKey);
  const chainHint = copy.modelChainHint(sessionLabel, recentLabel);
  const current = CAPABILITIES.find((capability) => capability.id === page);
  const on = (capability) => !!settings[capability.toggle];

  const toggle = (key) => () => {
    if (key === "promptEnhancementEnabled") setTestResult(null);
    void save({ [key]: !settings[key] });
  };
  const picker = (prefix, hint) => (
    <ModelPicker
      copy={copy}
      models={models}
      allLevels={state.thinkingLevels ?? []}
      prefix={prefix}
      settings={settings}
      disabled={busy}
      inheritLabel={copy.followSession(sessionLabel)}
      hint={hint ? `${hint} ${chainHint}` : chainHint}
      onChange={({ modelKey, thinkingLevel }) =>
        void save({ [`${prefix}ModelKey`]: modelKey, [`${prefix}ThinkingLevel`]: thinkingLevel })
      }
    />
  );
  const prompt = (key, label, hint) => (
    <PromptEditor
      copy={copy}
      fieldId={PROMPT_FIELD[key]}
      settingKey={key}
      label={label}
      value={prompts[key]}
      maxChars={state.promptMaxChars ?? 8000}
      hint={hint}
      // Only a stale plugin process makes the editor read-only. A write in
      // flight must not disable it: disabling a focused textarea blurs it, and
      // a blur on a blank field would refill it with the built-in text.
      disabled={stale}
      onChange={(settingKey, value) => {
        setPrompts((currentPrompts) => ({ ...currentPrompts, [settingKey]: value }));
        setPromptStatus(null);
      }}
      onBlur={(settingKey) => {
        // A blank instruction is never written. Leaving the field puts the
        // built-in text back instead, and that text is what then saves — which
        // is how a prompt returns to its default without a Restore button.
        setPrompts((currentPrompts) => (currentPrompts[settingKey].trim()
          ? currentPrompts
          : { ...currentPrompts, [settingKey]: state.promptDefaults?.[settingKey] ?? currentPrompts[settingKey] }));
      }}
    />
  );
  const promptSection = (key) => (
    <Disclosure
      title={copy.instructionSection}
      summary={pending === "prompts" ? copy.saving : copy.promptDisclosure(prompts[key].length, state.promptMaxChars ?? 8000)}
      open={openPrompts}
      onToggle={(event) => setOpenPrompts(event.currentTarget.open)}
    >
      {prompt(key, copy.instruction, capabilityPromptHint(current.id))}
    </Disclosure>
  );
  function capabilityPromptHint(id) {
    if (id === "suggestion") return copy.suggestionPromptHint;
    if (id === "enhancement") return copy.enhancementPromptHint;
    return copy.titlePromptHint;
  }

  const nav = (
    <nav className="oe-nav" aria-label={copy.title}>
      <div className="oe-nav-group">
        <span className="oe-nav-label">{copy.navSectionCapabilities}</span>
        <NavItem
          id="capabilities"
          icon="sliders"
          label={copy.navCapabilities}
          current={page === "capabilities"}
          onSelect={setPage}
        />
        {CAPABILITIES.map((capability) => (
          <NavItem
            key={capability.id}
            id={capability.id}
            icon={capability.icon}
            label={copy[capability.title]}
            on={on(capability)}
            current={page === capability.id}
            onSelect={setPage}
          />
        ))}
      </div>
      <div className="oe-nav-group">
        <span className="oe-nav-label">{copy.navSectionWorkspace}</span>
        <NavItem
          id="memory"
          icon="brain"
          label={copy.navMemory}
          on={memoryOn}
          current={page === "memory"}
          onSelect={setPage}
        />
        <NavItem id="about" icon="shield" label={copy.navAbout} current={page === "about"} onSelect={setPage} />
      </div>
      <div className="oe-nav-foot">
        <span className="oe-badge is-on">{copy.statusOn(enabledCount, CAPABILITIES.length)}</span>
        <span className="oe-footer-note">{copy.autoSave}</span>
      </div>
    </nav>
  );

  return (
    <div className="oe-app">
      <div className="oe-shell">{nav}</div>
      <div className="oe-main">
        {/* No Save and no Restore: every value on this page is written as it is
            set, so the header carries the title only. The action capsule the
            host paints in the top-right corner of a detached panel therefore
            has empty space under it too. */}
        <header className="oe-header">
          <div className="oe-header-text">
            <h1 className="oe-title">{copy.title}</h1>
            <p className="oe-subtitle">{copy.intro}</p>
          </div>
        </header>

        {stale ? (
          <Notice tone="error" role="alert" title={copy.staleTitle}>
            {copy.staleHint}
          </Notice>
        ) : null}
        <Status copy={copy} status={status} />

        {page === "capabilities" ? (
          <div className="oe-page">
            <div className="oe-page-head">
              <h2 className="oe-page-title">{copy.navCapabilities}</h2>
              <p className="oe-page-desc">{copy.pageCapabilitiesCaption}</p>
            </div>
            <Card dissolved>
              {CAPABILITIES.map((capability) => (
                <Row
                  key={capability.id}
                  title={
                    <span className="oe-row-heading">
                      <Icon name={capability.icon} />
                      {copy[capability.title]}
                    </span>
                  }
                  hint={copy[capability.description]}
                  control={
                    <>
                      <Badge tone={on(capability) ? "on" : "off"}>
                        {on(capability) ? copy.on : copy.off}
                      </Badge>
                      <Switch
                        checked={on(capability)}
                        label={copy.switchLabel(copy[capability.title], on(capability) ? copy.on : copy.off)}
                        disabled={busy}
                        onChange={toggle(capability.toggle)}
                      />
                    </>
                  }
                />
              ))}
            </Card>
            <p className="oe-footer-note">{copy.privacy}</p>
          </div>
        ) : null}
        {current ? (
          <div className="oe-page">
            <div className="oe-page-head">
              <h2 className="oe-page-title">{copy[current.title]}</h2>
              <p className="oe-page-desc">{copy[current.description]}</p>
            </div>

            <Card
              action={
                <Switch
                  checked={on(current)}
                  label={copy.switchLabel(copy[current.title], on(current) ? copy.on : copy.off)}
                  disabled={busy}
                  onChange={toggle(current.toggle)}
                />
              }
            >
              {on(current) ? (
                <div className="oe-stack">
                  <h3 className="oe-card-title">{copy.modelSection}</h3>
                  {current.id === "suggestion"
                    ? picker("prediction", copy.suggestionHint(state.suggestionsPerMinute ?? 3))
                    : null}
                  {current.id === "enhancement" ? picker("enhancement", null) : null}
                  {current.id === "titles"
                    ? picker("title", copy.titlesHint(state.titlesPerMinute ?? 3))
                    : null}
                </div>
              ) : (
                <p className="oe-hint">{copy.capabilityOffHint}</p>
              )}
            </Card>

            {on(current) && current.id === "suggestion" && state.suggestionSupported === false ? (
              <Notice tone="warn">{copy.suggestionUnsupported}</Notice>
            ) : null}
            {on(current) && current.id === "suggestion" && state.suggestionFailure ? (
              <Notice tone="warn">{copy.suggestionFailure(state.suggestionFailure)}</Notice>
            ) : null}

            {on(current) && current.id === "enhancement" ? (
              <Card title={copy.modelTestSection} caption={copy.modelTestSectionHint}>
                <div className="oe-test-row">
                  <button type="button" className="oe-btn oe-btn-secondary" disabled={testing || busy} onClick={() => void testModel()}>
                    <Icon name="wand" />
                    {testing ? copy.testing : copy.test}
                  </button>
                  {testResult ? <Status copy={copy} status={testResult} /> : <span className="oe-hint">{copy.testIdle}</span>}
                </div>
              </Card>
            ) : null}

            {on(current) && current.id === "titles" ? (
              <Card title={copy.titleLength}>
                <TitleLength
                  copy={copy}
                  limits={state.titleMaxCharsLimit ?? { min: 16, max: 80 }}
                  value={settings.titleMaxChars}
                  // A write in flight must not disable this field either: it
                  // commits on blur, and disabling a focused input blurs it.
                  disabled={stale}
                  onSave={(value) => save({ titleMaxChars: value })}
                />
              </Card>
            ) : null}

            {on(current) ? promptSection(PROMPT_KEYS.find((key) => key.startsWith(current.id === "suggestion" ? "prediction" : current.id === "enhancement" ? "enhancement" : "title"))) : null}
            {on(current) ? <Status copy={copy} status={promptStatus} /> : null}
            <p className="oe-footer-note">{copy.privacy}</p>
          </div>
        ) : null}

        {page === "memory" ? (
          <div className="oe-page">
            <div className="oe-page-head">
              <h2 className="oe-page-title">{copy.navMemory}</h2>
              <p className="oe-page-desc">{copy.pageMemoryCaption}</p>
            </div>
            <MemoryPanel
              bridge={bridge}
              disabled={stale}
              locale={locale}
              onEnabled={setMemoryOn}
            />
          </div>
        ) : null}

        {page === "about" ? (
          <div className="oe-page">
            <div className="oe-page-head">
              <h2 className="oe-page-title">{copy.navAbout}</h2>
              <p className="oe-page-desc">{copy.aboutIntro}</p>
            </div>
            <Card title={copy.aboutStorage}>
              <p className="oe-card-caption">{copy.aboutStorageText}</p>
            </Card>
            <Card title={copy.aboutSends}>
              <p className="oe-card-caption">{copy.aboutSendsText}</p>
            </Card>
            <Card title={copy.aboutPermissions}>
              <ul className="oe-permissions">
                {[
                  ["wand", copy.permissionComplete],
                  ["sliders", copy.permissionComposer],
                  ["sparkles", copy.permissionSuggest],
                  ["book", copy.permissionSession],
                  ["tag", copy.permissionTitle],
                  ["brain", copy.permissionTool],
                  ["book", copy.permissionPrompt],
                ].map(([icon, label]) => (
                  <li key={label} className="oe-permission">
                    <Icon name={icon} />
                    <span>{label}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// The palette this page will most likely settle in is applied before React
// mounts: the host paints the panel's window controls from the colours it can
// sample at document-ready, and a page that switched appearance afterwards left
// them painted for the other theme.
applyPreferredAppearance();
createRoot(document.getElementById("root")).render(<App />);
