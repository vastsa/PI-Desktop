import { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { FsChatRefResolveResult, FsIndexEntry } from "@pi-desktop/shared";
import { ComposerAutocomplete } from "../../apps/desktop/src/components/ComposerAutocomplete";
import { ComposerInput } from "../../apps/desktop/src/features/chat/composer/ComposerInput";
import { useComposerCompletions } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerCompletions";
import type { ComposerFileReference } from "../../apps/desktop/src/features/chat/composer/model";
import { api } from "../../apps/desktop/src/lib/api";
import { slotRegistry } from "../../apps/desktop/src/plugins/renderer-slots/registry";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const root = createRoot(document.body.appendChild(document.createElement("div")));
const i18n = createInstance();
const noop = () => {};
let query = "@composer";
let setQuery: (value: string) => void = noop;
let accepted: ComposerFileReference[] = [];
let sends = 0;
let searches = 0;
let indexes = 0;
let truncated = false;
let setNarrow: (value: boolean) => void = noop;
let setComposing: (value: boolean) => void = noop;
let hasMore = false;
let setAgentMode: (mode: string) => void = noop;
let pendingDirectory: (() => void) | null = null;
let disposePlugin: (() => void) | null = null;
const directoryPath = "apps/desktop/src/features/chat/composer";
const target = "apps/desktop/src/features/chat/composer/hooks/useComposerCompletions.ts";

function Fixture() {
  const [value, setValue] = useState(query);
  const [narrow, setNarrowState] = useState(false);
  setNarrow = setNarrowState;
  const [agentMode, setAgentModeState] = useState("agent");
  setAgentMode = setAgentModeState;
  const [cursor, setCursor] = useState(query.length);
  const [composing, setComposingState] = useState(false);
  setComposing = setComposingState;
  const references = useRef<ComposerFileReference[]>([]);
  const inputRef = useRef<HTMLDivElement>(null);
  const update = (text: string, caret = text.length) => { query = text; setValue(text); setCursor(caret); return text; };

  const completion = useComposerCompletions({
    value, cursor, composing, enabled: true, agentMode, referenceSessionId: "fixture",
    fileReferencesRef: references, applyEditorDraft: (text, refs, caret) => {
      references.current = refs; accepted = refs; update(text, caret);
    }, handleInput: update, invalidateComposerTransforms: noop,
  });
  setQuery = text => { completion.handleInput(text, text.length); };
  hasMore = completion.ac.fileLoad?.hasMore ?? false;
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.textContent = value;
    input.focus();
    const selection = window.getSelection();
    selection?.selectAllChildren(input);
    selection?.collapseToEnd();
  }, [value]);
  return <div style={{ position: "absolute", width: narrow ? 320 : 640, left: 80, top: 520 }}>
    <ComposerInput inputRef={inputRef} value={value} placeholderText="" placeholderKey="fixture"
      inputBlocked={false} pasting={false} enterToSend runActive={false} composerAc={completion.ac}
      onAcceptCompletion={completion.acceptCompletion} onSubmit={() => { sends++; }}
      onCopy={noop} onPaste={noop} onInsertNewline={noop} onInput={completion.handleInput}
      onHistoryNavigate={() => false} onCompositionStart={noop} onCompositionEnd={noop}
      onSettledInput={noop} onFocus={noop} onBlur={noop} />
    <ComposerAutocomplete anchorRef={inputRef} ac={completion.ac} onAccept={completion.acceptCompletion} />
  </div>;
}

const settle = async () => {
  await document.fonts.ready;
  await new Promise(resolve => setTimeout(resolve, 45));
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};

declare global {
  var autocompleteLazyLoadProbe: (action: string, entries?: FsIndexEntry[]) => Promise<unknown>;
}
globalThis.autocompleteLazyLoadProbe = async (action, entries) => {
  if (action === "init") {
    await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
    api.fsIndex = async () => { indexes++; return { entries: [...(entries ?? [])], truncated }; };
    api.fsSearch = async () => { searches++; return { entries: [], truncated: true }; };
    api.fsResolveRef = (path) => new Promise<FsChatRefResolveResult>(resolve => {
      const workspace = useAppStore.getState().workspace?.path;
      pendingDirectory = () => {
        pendingDirectory = null;
        resolve({ match: { root: "workspace", matchedBy: "exact-relative", relativePath: path,
          absolutePath: `${workspace}/${path}`, target: "directory" } });
      };
    });
    useAppStore.setState({ workspace: { path: "/synthetic-project", name: "Autocomplete fixture" }, activeSessionId: null, sessions: [], ready: false });
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><Fixture /></I18nextProvider>));
  } else if (action === "keyboard-50" || action === "keyboard-down" || action === "keyboard-up") {
    const input = document.querySelector("[contenteditable]");
    const count = action === "keyboard-50" ? 50 : 1;
    for (let i = 0; i < count; i++) {
      flushSync(() => input?.dispatchEvent(new KeyboardEvent("keydown", {
        key: action === "keyboard-up" ? "ArrowUp" : "ArrowDown", bubbles: true, cancelable: true,
      })));
    }
  } else if (action === "scroll-top") {
    const list = document.querySelector<HTMLElement>(".composer-ac-list");
    if (list) list.scrollTop = 0;
  } else if (action === "duplicate-tail") {
    const list = document.querySelector<HTMLElement>(".composer-ac-list");
    if (list) {
      list.scrollTop = list.scrollHeight;
      list.dispatchEvent(new Event("scroll"));
      list.dispatchEvent(new Event("scroll"));
    }
  } else if (action === "compose" || action === "end-compose") {
    flushSync(() => setComposing(action === "compose"));
  } else if (action === "reveal") {
    const row = [...document.querySelectorAll<HTMLButtonElement>(".composer-ac-item")].find(item => item.getAttribute("aria-label") === target);
    row?.scrollIntoView({ block: "center" });
    row?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  } else if (action === "workspace") {
    useAppStore.setState({ workspace: { path: "/another-synthetic-project", name: "Other fixture" } });
  } else if (action === "narrow" || action === "wide") {
    flushSync(() => setNarrow(action === "narrow"));
  } else if (action === "truncated") {
    truncated = true;
    useAppStore.setState({ workspace: { path: "/truncated-project", name: "Truncated fixture" } });
    await new Promise(resolve => setTimeout(resolve, 250));
  } else if (action === "remote") {
    truncated = false;
    useAppStore.setState({ workspace: { path: "remote-project:fixture", name: "Remote fixture", remote: { hostKey: "fixture", path: "/remote" } } });
  } else if (action === "plugin") {
    disposePlugin = slotRegistry.register("demo.fixture", { slot: "composerTrigger", trigger: "@", items: () => [{ label: "Fixture plugin action", detail: "Synthetic completion" }, { label: "Second fixture plugin action" }] }, []);
    flushSync(() => setQuery("@composer"));
  } else if (action === "remove-plugin") {
    disposePlugin?.();
    disposePlugin = null;
  } else if (action === "directory") {
    flushSync(() => setQuery("@apps/desktop/src/features/chat/composer/"));
  } else if (action === "accept-directory") {
    const row = [...document.querySelectorAll<HTMLButtonElement>(".composer-ac-item")].find(item => item.getAttribute("aria-label") === directoryPath);
    row?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  } else if (action === "resolve-directory") {
    pendingDirectory?.();
  } else if (action === "clear") {
    flushSync(() => setQuery(""));
  } else if (action === "refresh-index") {
    // Mode change re-runs the production source fetch while preserving fileScope.
    // Advance only the fixture clock past the short TTL and use a new index array.
    const now = Date.now;
    Date.now = () => now() + 20_000;
    try {
      flushSync(() => setAgentMode("ptc"));
      await settle();
    } finally { Date.now = now; }
  } else if (action === "refine") {
    flushSync(() => setQuery("@useComposerCompletions"));
  } else if (action === "reset") {
    flushSync(() => setQuery("@composer"));
  } else if (action === "accept") {
    const row = [...document.querySelectorAll<HTMLButtonElement>(".composer-ac-item")].find(item => item.getAttribute("aria-label") === target);
    row?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  }
  await settle();
  const menu = document.querySelector<HTMLElement>(".composer-autocomplete");
  const options = [...document.querySelectorAll<HTMLButtonElement>(".composer-ac-item")];
  const labelOf = (item: HTMLElement) => item.getAttribute("aria-label") ?? item.querySelector(".composer-ac-name")?.textContent;
  const rows = options.map(labelOf);
  const visiblePoint = (label: string) => {
    const row = options.find(item => labelOf(item) === label);
    const box = row?.getBoundingClientRect();
    if (!row || !box || !box.width || !box.height) return null;
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    const hit = document.elementFromPoint(x, y);
    return hit && row.contains(hit) ? { x, y } : null;
  };
  const list = document.querySelector<HTMLElement>(".composer-ac-list");
  const box = list?.getBoundingClientRect();
  return { rows, query, found: rows.includes(target), hasMore,
    pager: Boolean(document.querySelector('[data-file-page]')),
    visible: !!menu && getComputedStyle(menu).visibility === "visible",
    focused: document.activeElement?.getAttribute("contenteditable") === "true",
    selected: options.find(item => item.getAttribute("aria-selected") === "true") ? labelOf(options.find(item => item.getAttribute("aria-selected") === "true")!) : null,
    directoryPoint: visiblePoint(directoryPath), pluginPoint: visiblePoint("Fixture plugin action"),
    secondPluginPoint: visiblePoint("Second fixture plugin action"),
    accepted: accepted.map(ref => ref.path), indexes, searches, sends, pendingDirectory: Boolean(pendingDirectory),
    menuWidth: menu?.clientWidth, menuContent: menu?.scrollWidth,
    scrollTop: list?.scrollTop ?? 0, scrollHeight: list?.scrollHeight ?? 0, clientHeight: list?.clientHeight ?? 0,
    point: box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : null };
};
