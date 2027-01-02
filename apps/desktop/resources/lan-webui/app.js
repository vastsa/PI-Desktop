// PI-Desktop LAN WebUI. Plain DOM only: every value is set with textContent.
"use strict";

(() => {
  const { el, icon, copyText, anchor } = window.LanKit;
  const TEMP = "__temporary__";
  const RECENT_LIMIT = 5;
  const PENDING_TTL = 30_000;
  const locales = window.LAN_LOCALES || {};
  const lang = (navigator.languages || [navigator.language || "en"]).find((code) => code && code.toLowerCase().startsWith("zh"))
    ? "zh-CN"
    : "en";
  const copy = { ...locales.en, ...(locales[lang] || {}), errors: { ...(locales.en || {}).errors, ...((locales[lang] || {}).errors || {}) } };
  document.documentElement.lang = lang;
  const t = (key, values) => String(copy[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? ""));
  const errorText = (code) => copy.errors[code] || copy.errors.FAILED;
  const enc = encodeURIComponent;

  const app = document.getElementById("app");
  const toast = document.getElementById("toast");
  const offline = document.getElementById("offline");
  const announcer = document.getElementById("announcer");
  const sheet = document.getElementById("sheet");

  const state = {
    me: null,
    passwordLogin: false,
    route: { view: "home", archived: false },
    online: true,
    drafts: new Map(),
    /** Optimistic user turns per session, shown until the Host records them. */
    pending: new Map(),
    projects: new Map(),
    /** The last unfiltered list of active projects, for the New conversation picker. */
    catalog: null,
    query: { home: "", sessions: "", project: null },
    link: null,
    refreshTimer: null,
    /** Page reads in progress, and whether something changed meanwhile. */
    rendering: 0,
    refreshAgain: false,
    renderToken: 0,
    uploadingSession: null,
    sending: false,
    syncComposer: null,
    /** The project the new-conversation page last used. */
    composeProject: null,
    // Scroll offsets per list route, restored when the browser goes back.
    scroll: new Map(),
    forward: false,
  };
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";

  // ---------- helpers ----------
  // DOM replaceChildren() turns null into the text "null"; drop empty slots first.
  // Re-rendering the same view keeps the focused field, its caret and its draft.
  function show(view, ...nodes) {
    const same = app.dataset.view === view;
    const active = document.activeElement;
    const keep = same && active instanceof HTMLElement && active.id && app.contains(active) ? active.id : "";
    const range = keep && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    app.replaceChildren(...nodes.flat().filter(Boolean));
    app.dataset.view = view;
    if (!sheet.hidden && sheetReturn?.hasAttribute("aria-expanded") && !sheetReturn.isConnected) {
      sheetReturn = same ? document.getElementById(sheetReturn.id) : null;
      if (sheetReturn) sheetReturn.setAttribute("aria-expanded", "true");
      else closeSheet(false);
    }
    trackDock();
    if (!same && view !== "loading") enterPage();
    const next = keep ? document.getElementById(keep) : null;
    if (next) {
      next.focus({ preventScroll: true });
      if (range && typeof next.setSelectionRange === "function") {
        try {
          next.setSelectionRange(range[0], range[1]);
        } catch {
          // Some input types do not expose a selection.
        }
      }
    }
    return !same;
  }
  // Toasts rise above the composer dock, whose height changes as a prompt grows.
  const dockObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(([entry]) => {
        if (!entry?.target.isConnected) return;
        document.documentElement.style.setProperty("--dock", `${Math.round(entry.target.getBoundingClientRect().height)}px`);
        syncViewportInsets();
      })
    : null;
  function trackDock() {
    dockObserver?.disconnect();
    const dock = app.querySelector(".chat-dock");
    if (dock) dockObserver?.observe(dock);
    else document.documentElement.style.removeProperty("--dock");
  }
  /** A new page slides in from the side it was reached from; refreshes never move. */
  let direction = "push";
  function enterPage() {
    app.classList.remove("enter-push", "enter-pop");
    void app.offsetWidth;
    app.classList.add(`enter-${direction}`);
  }
  app.addEventListener("animationend", (event) => {
    if (event.animationName.startsWith("page-")) app.classList.remove("enter-push", "enter-pop");
  });
  // Safari only paints :active feedback once the page listens for touches.
  document.addEventListener("touchstart", () => {}, { passive: true });
  // The bar gains its hairline once content scrolls beneath it. On list pages
  // the compact bar title takes over when the large title passes under the bar.
  function syncScrolled() {
    const root = document.documentElement;
    root.classList.toggle("scrolled", window.scrollY > 2);
    const bar = app.querySelector(".header");
    const large = app.querySelector(".large-title h1");
    root.classList.toggle("collapsed", Boolean(bar && large && large.getBoundingClientRect().bottom <= bar.getBoundingClientRect().bottom + 1));
  }
  let scrollFrame = 0;
  window.addEventListener("scroll", () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      syncScrolled();
      syncJump();
    });
  }, { passive: true });
  let toastTimer = null;
  function notify(message, duration = 4000) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), duration);
  }
  // Clear first so a repeated message (“Copied” twice) is announced again.
  const announce = (message) => {
    if (!message) return;
    announcer.textContent = "";
    setTimeout(() => (announcer.textContent = message), 30);
  };
  function setOffline(lost) {
    state.online = !lost;
    if (lost) offline.replaceChildren(el("span", { class: "dot offline" }), el("span", { text: t("offline") }));
    offline.hidden = !lost;
    // Mutations wait for the connection; drafts stay where they are.
    for (const button of app.querySelectorAll("[data-mutation]")) button.disabled = lost;
    decisions.sync();
    state.syncComposer?.();
  }
  // Safari's keyboard does not resize any layout viewport: the layout viewport
  // keeps the whole page while the visual viewport shrinks and the page scrolls.
  // A plain dvh or sticky bottom would therefore leave a blank strip below the
  // composer and the New conversation capsule, so the visible height drives the
  // page's min-height, the dock and the fixed bottom layers instead.
  function syncViewportInsets() {
    const viewport = window.visualViewport;
    const visible = viewport?.height ?? window.innerHeight;
    const root = document.documentElement.style;
    root.setProperty("--viewport-h", `${Math.round(visible)}px`);
    root.setProperty("--keyboard-inset", `${Math.max(0, Math.round(window.innerHeight - visible))}px`);
    const room = visible - (app.querySelector(".chat-dock")?.offsetHeight ?? 0);
    app.classList.toggle("compact-greeting", room < 345);
    app.classList.toggle("scope-only", room < 210);
  }
  window.addEventListener("resize", syncViewportInsets);
  window.visualViewport?.addEventListener("resize", syncViewportInsets);
  syncViewportInsets();
  const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");

  async function copyWithFeedback(text, button) {
    if (!(await copyText(text))) {
      notify(t("copyFailed"));
      return;
    }
    announce(t("copied"));
    // The control confirms the copy in place; a toast only when it is gone.
    if (!button?.isConnected) {
      notify(t("copied"), 1500);
      return;
    }
    button.classList.add("copied");
    button.replaceChildren(icon("check", "sm"));
    setTimeout(() => {
      if (!button.isConnected) return;
      button.classList.remove("copied");
      button.replaceChildren(icon("copy", "sm"));
    }, 1500);
  }

  const clock = {
    time: new Intl.DateTimeFormat(lang, { hour: "numeric", minute: "2-digit" }),
    weekday: new Intl.DateTimeFormat(lang, { weekday: "short" }),
    day: new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" }),
    full: new Intl.DateTimeFormat(lang, { year: "numeric", month: "short", day: "numeric" }),
  };
  /** Compact last-activity label, like the Desktop sidebar: time, weekday or date. */
  function when(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return "";
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (date.getTime() >= today) return clock.time.format(date);
    if (date.getTime() >= today - 6 * 86_400_000) return clock.weekday.format(date);
    if (date.getFullYear() === now.getFullYear()) return clock.day.format(date);
    return clock.full.format(date);
  }

  class ApiError extends Error {
    constructor(status, code) {
      super(code);
      this.status = status;
      this.code = code;
    }
  }

  /** Sign-in state only; everything else travels over the RACP socket. */
  async function http(method, path, body) {
    const headers = { Accept: "application/json" };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      if (state.me?.csrf) headers["X-CSRF-Token"] = state.me.csrf;
    }
    let response;
    try {
      response = await fetch(path, { method, headers, credentials: "same-origin", body: method === "POST" ? JSON.stringify(body || {}) : undefined });
    } catch {
      throw new ApiError(0, "NETWORK");
    }
    if (path === "/session" && (response.ok || response.status === 401)) {
      state.passwordLogin = response.headers.get("X-PI-WebUI-Auth") === "password";
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new ApiError(response.status, data?.code || "FAILED");
    return data;
  }

  const WIRE_CODES = {
    REMOTE_CONNECTION_FAILED: "NETWORK", HOST_DISCONNECTED: "NETWORK", REQUEST_TIMEOUT: "NETWORK", TIMEOUT: "NETWORK",
    AGENT_BUSY: "BUSY", AGENT_UNAVAILABLE: "DESKTOP_UNAVAILABLE", IDEMPOTENCY_CONFLICT: "CONFLICT",
  };
  const wire = (work) => (state.link ? work(state.link) : Promise.reject(new ApiError(0, "NETWORK")))
    .catch((error) => { throw error instanceof ApiError ? error : new ApiError(0, WIRE_CODES[error?.code] ?? error?.code ?? "FAILED"); });
  const call = (operation, params, key) => wire((link) => link.call(operation, params, key));
  const sendTurn = (sessionId, input) => wire((link) => link.send(sessionId, input));

  function fail(error) {
    if (error instanceof ApiError && error.code === "UNAUTHORIZED") return;
    notify(errorText(error instanceof ApiError ? error.code : "FAILED"));
  }

  const modelPicker = window.createLanModelPicker({
    t, errorText,
    load: (sessionId) => call("session/models", { sessionId }),
    save: (sessionId, choice) => call("session/selectModel", { sessionId, ...choice }, newKey()),
    refresh: (sessionId) => state.route.view === "chat" && state.route.sessionId === sessionId ? render({ refresh: true }) : undefined,
    onSavingChange: () => state.syncComposer?.(),
  });
  const thinkingPicker = window.createLanThinkingPicker({
    t, fail,
    save: (sessionId, choice) => call("session/selectThinking", { sessionId, ...choice }, newKey()),
    refresh: (sessionId) => state.route.view === "chat" && state.route.sessionId === sessionId ? render({ refresh: true }) : undefined,
    openSheet: (title, actions, opener) => openSheet(title, actions, opener),
    onSavingChange: () => state.syncComposer?.(),
  });
  const { createDrafts, createMediaLoader, summary: attachmentSummary, chips: attachmentChips, gallery: attachmentGallery } = window.LanAttachments;
  const media = createMediaLoader({ call: (operation, params) => call(operation, params), supports: (operation) => state.link?.supports(operation) ?? false, t });
  const markdownOptions = { labels: { copyCode: t("copyCode"), image: t("imagePlaceholder") }, onCopy: copyWithFeedback, media };
  const attachmentDraft = createDrafts({ t, announce, changed: () => state.syncComposer?.(), fail: (code) => notify(errorText(code)) });
  // Projects and recent conversations: beside the page when wide, a drawer on phones.
  const notifications = window.createLanNotifications({
    t, call, fail,
    openSheet: (title, actions, opener) => openSheet(title, actions, opener),
    open: (sessionId) => { rail.close(false); go(`#/s/${enc(sessionId)}`); },
    supports: (operation) => state.link?.supports(operation) ?? false,
  });
  const browser = window.createLanBrowser({
    t, el, icon, call: (operation, params) => call(operation, params), errorText: (error) => errorText(error?.code), online: () => state.online,
  });
  const pluginPages = window.createLanPluginPages({
    t, el, icon, call: (operation, params) => call(operation, params), fail, errorText: (error) => errorText(error?.code), online: () => state.online,
    openSheet: (title, actions, opener) => openSheet(title, actions, opener),
  });
  const supports = (operation) => state.link?.supports(operation) ?? false;
  const paged = {
    t, supports, online: () => state.online, notify: (message) => notify(message),
    call: (operation, params) => call(operation, params), errorText: (error) => errorText(error?.code),
  };
  const changes = window.createLanChanges(paged);
  const work = window.createLanWork(paged);
  const taskPicker = window.createLanTaskPicker({
    t, supports, call: (operation, params) => call(operation, params),
    openSheet: (title, actions, opener) => openSheet(title, actions, opener),
    changed: () => render({ refresh: true }),
  });
  const sessionActions = window.createLanSessionActions({
    changes: (sessionId, opener) => changes.open(sessionId, opener),
    work: (sessionId, opener) => work.open(sessionId, opener),
    plugins: (sessionId, opener) => pluginPages.choose(sessionId, opener),
    browse: (sessionId, opener) => browser.open(sessionId, opener),
    t, call: (operation, params) => call(operation, params), fail, loadAll,
    notify: (message) => notify(message),
    openSheet: (title, actions, opener) => openSheet(title, actions, opener),
    refresh: () => render({ refresh: true }),
    supports: (operation) => state.link?.supports(operation) ?? false,
    online: () => state.online,
  });
  const rail = window.createLanRail({
    notifications,
    t, temp: TEMP, home: "#/", search: "#/projects", archived: "#/archived",
    load: async () => {
      const [projects, page] = await Promise.all([loadAll("project/catalog"), call("session/catalog", {})]);
      return { projects, sessions: page.items };
    },
    go: (hash) => go(hash),
    projectHash: (projectId) => projectHash(projectId),
    sessionHash: (sessionId) => `#/s/${enc(sessionId)}`,
    onSignOut: (opener) => openSheet(t("signOutConfirm"), [{ icon: "logout", label: t("signOut"), danger: true, run: signOut }], opener),
    menu: (kind, item, title, opener) => openSheet(title, organizeActions(kind, item), opener),
    device: () => state.me?.label ?? "",
    canManage: () => state.link?.supports("setting/set") ?? false,
  });
  /** What a conversation opened from the new-conversation page does first: send its draft, choose a model or a reasoning level. */
  let handoff = null;
  let composerSubmit = null;
  const compose = window.createLanCompose({
    t, state, temp: TEMP, call, loadAll, newKey, fail,
    show: (view, ...nodes) => show(view, ...nodes),
    presentSheet, closeSheet, trackPicker: () => pickerBack.open(),
    menuButton: () => menuButton(),
    openDraft: (projectId) => {
      const hash = `#/new/${enc(projectId)}`;
      if (state.route.view !== "compose") return go(hash);
      history.replaceState(history.state, "", hash);
      state.route = parseRoute();
      void render();
    },
    // The conversation takes the new-conversation page's place in history.
    enter: (sessionId, action) => {
      handoff = { sessionId, action };
      state.forward = true;
      location.replace(`#/s/${enc(sessionId)}`);
    },
    attachmentDraft,
    limits: window.LanAttachments.limits,
  });
  const contextCard = window.createLanContextCard({ t, el, icon, call, review: (sessionId, opener) => changes.open(sessionId, opener) });

  async function loadAll(operation, params = {}) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const result = await call(operation, cursor ? { ...params, cursor } : params);
      items.push(...result.items);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return items;
  }

  // ---------- routing ----------
  function parseRoute() {
    const hash = location.hash.replace(/^#\/?/, "");
    const [kind, raw, tail] = hash.split("/");
    const id = raw ? decodeURIComponent(raw) : "";
    if (kind === "projects") return { view: "home", archived: false };
    if (kind === "archived") return { view: "home", archived: true };
    if (kind === "p" && id) return { view: "sessions", projectId: id, archived: tail === "archived" };
    if (kind === "s" && id) return { view: "chat", sessionId: id };
    // Every other address, including the bare page, starts a new conversation.
    return { view: "compose", projectId: kind === "new" && id ? id : null };
  }
  const routeKey = (hash) => (hash && hash !== "#" ? hash : "#/");
  const projectHash = (projectId) => `#/p/${enc(projectId ?? TEMP)}`;
  const go = (hash) => {
    if (location.hash === hash) render();
    else {
      state.forward = true;
      location.hash = hash;
    }
  };
  const back = (fallback) => (history.length > 1 ? history.back() : go(fallback));
  window.addEventListener("hashchange", (event) => {
    // Menus belong to the page that opened them; Back must not carry them along.
    modelPicker.dismiss();
    rail.close(false);
    if (!sheet.hidden) closeSheet(false);
    browser.close(false);
    pluginPages.close(false);
    changes.close(false);
    work.close(false);
    contextCard.close(false);
    const prefill = takePairingCode();
    if (prefill && !state.me) {
      showPair("", prefill);
      return;
    }
    state.scroll.set(routeKey(new URL(event.oldURL).hash), window.scrollY);
    const restoreScroll = !state.forward;
    direction = state.forward ? "push" : "pop";
    state.forward = false;
    state.route = parseRoute();
    if (handoff && !(state.route.view === "chat" && state.route.sessionId === handoff.sessionId)) handoff = null;
    render({ restoreScroll });
  });

  // ---------- events ----------
  async function openEvents() {
    closeEvents();
    const link = LanRacp.connect({
      onState(connection) {
        if (state.link !== link) return;
        if (connection === "connected") {
          setOffline(false);
          void notifications.refresh();
          scheduleRefresh();
        } else if (connection !== "connecting") {
          setOffline(true);
          void checkSignedIn();
        }
      },
      onChange(change) {
        if (state.link !== link) return;
        if (!change.sessionId && (!change.topic || change.topic === "notification")) void notifications.refresh();
        if (change.topic === "notification") return;
        rail.refresh();
        if (state.route.view === "chat" && change.sessionId && change.sessionId !== state.route.sessionId) return;
        scheduleRefresh();
      },
    });
    state.link = link;
    await link.open();
  }
  /** A closed socket says nothing about why; ask whether this device is still paired. */
  async function checkSignedIn() {
    const link = state.link;
    try {
      state.me = await http("GET", "/session");
    } catch (error) {
      if (state.link === link && error.code === "UNAUTHORIZED") showPair();
    }
  }
  function closeEvents() {
    const link = state.link;
    state.link = null;
    void link?.close();
  }
  function scheduleRefresh() {
    rail.refresh();
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      // Starting over would discard the answer on its way: on a slow link a
      // busy conversation, or the page just opened, would then never appear.
      if (state.rendering) state.refreshAgain = true;
      else render({ refresh: true, background: true });
    }, 250);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.me) scheduleRefresh();
  });

  // ---------- sheet ----------
  let sheetReturn = null;
  const pickerBack = window.LanPhone.pickerHistory(() => closeSheet());
  const gestures = window.LanPhone.gestures({ rail, sheet, openSheet, copy: copyWithFeedback, t });
  /** `menuFor` is the control a list of choices hangs from in a mouse-driven window. */
  function presentSheet(title, children, opener, menuFor = null) {
    if (opener) sheetReturn = opener;
    if (opener?.hasAttribute("aria-expanded")) opener.setAttribute("aria-expanded", "true");
    document.getElementById("sheet-title").textContent = title;
    document.getElementById("sheet-actions").replaceChildren(...children);
    sheetPanel.style.translate = "";
    sheet.hidden = false;
    // Measured in the menu's own size, then kept only if there is a control to hang from.
    sheet.classList.add("menu");
    return sheet.classList.toggle("menu", anchor(sheetPanel, menuFor));
  }
  function openSheet(title, actions, opener) {
    presentSheet(title, [
      ...actions.map((action) => el("button", {
        type: "button",
        class: [action.danger ? "danger" : "", action.divided ? "divided" : ""].filter(Boolean).join(" "),
        "aria-current": action.current ? "true" : null,
        onclick: () => { closeSheet(false); action.run(); },
      }, [icon(action.icon), el("span", { class: "sheet-label", text: action.label }), action.current && action.icon !== "check" ? icon("check", "sm") : null])),
      el("button", { type: "button", class: "cancel", text: t("cancel"), onclick: () => closeSheet() }),
    ], opener || document.activeElement, actions.length > 1 ? opener : null);
    (sheet.querySelector("#sheet-actions [aria-current]") ?? sheet.querySelector("#sheet-actions button"))?.focus();
  }
  function closeSheet(restoreFocus = true, afterClose) {
    sheet.hidden = true;
    if (sheetReturn?.hasAttribute("aria-expanded")) sheetReturn.setAttribute("aria-expanded", "false");
    pickerBack.close(afterClose);
    if (!restoreFocus) return;
    if (sheetReturn?.isConnected) sheetReturn.focus({ preventScroll: true });
    sheetReturn = null;
  }
  sheet.addEventListener("click", (event) => { if (event.target === sheet) closeSheet(); });
  // Pull the sheet down from its top to dismiss it, like a native action sheet.
  const sheetPanel = sheet.querySelector(".sheet-panel");
  let drag = null;
  sheetPanel.addEventListener("touchstart", (event) => {
    drag = sheetPanel.scrollTop <= 0 && event.touches.length === 1 ? { y: event.touches[0].clientY, dy: 0 } : null;
  }, { passive: true });
  sheetPanel.addEventListener("touchmove", (event) => {
    if (!drag) return;
    drag.dy = Math.max(0, event.touches[0].clientY - drag.y);
    sheetPanel.style.transition = "none";
    sheetPanel.style.translate = `0 ${drag.dy}px`;
  }, { passive: true });
  const endDrag = () => {
    if (!drag) return;
    const { dy } = drag;
    drag = null;
    sheetPanel.style.transition = "";
    if (dy <= 72) {
      sheetPanel.style.translate = "";
      return;
    }
    // A dismissed sheet keeps travelling from where the finger let go as it fades.
    sheetPanel.style.translate = `0 ${dy + 32}px`;
    closeSheet();
    setTimeout(() => { if (sheet.hidden) sheetPanel.style.translate = ""; }, 260);
  };
  sheetPanel.addEventListener("touchend", endDrag);
  sheetPanel.addEventListener("touchcancel", endDrag);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !sheet.hidden) closeSheet(); });
  // A menu moves with the arrow keys, and Tab stays inside the open sheet.
  sheet.addEventListener("keydown", (event) => {
    const controls = [...sheetPanel.querySelectorAll("button, input")].filter((node) => node.offsetParent && !node.disabled && node.tabIndex >= 0);
    const at = controls.indexOf(document.activeElement);
    const arrow = document.activeElement?.tagName === "INPUT" ? undefined
      : { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: controls.length - 1 }[event.key];
    const next = event.key === "Tab" ? at + (event.shiftKey ? -1 : 1) : arrow;
    if (next === undefined || !controls.length) return;
    event.preventDefault();
    controls[(next + controls.length) % controls.length].focus();
  });
  // A menu belongs beside its control; a new window size moves that control.
  window.addEventListener("resize", () => { if (sheet.classList.contains("menu") && !sheet.hidden) closeSheet(); });
  /** Join groups of actions; each group after the first starts with a divider. */
  const grouped = (...groups) => groups.filter((group) => group.length)
    .flatMap((group, index) => group.map((action, place) => ({ ...action, divided: index > 0 && place === 0 })));

  function organize(kind, item, patch) {
    if (!state.online) return notify(errorText("NETWORK"));
    const target = kind === "projects" ? ["project/organize", { projectId: item.id }] : ["session/organize", { sessionId: item.id }];
    return call(target[0], { ...target[1], revision: item.revision, ...patch }, newKey())
      .then(() => render({ refresh: true }), (error) => { fail(error); render({ refresh: true }); });
  }

  function openRename(kind, item, current) {
    const input = el("input", { id: "rename-input", value: current, "aria-label": t("renamePrompt"), enterkeyhint: "done", autocomplete: "off" });
    const form = el("form", { class: "sheet-form" }, [
      input,
      el("div", { class: "sheet-buttons" }, [
        el("button", { type: "button", class: "secondary", text: t("cancel"), onclick: () => closeSheet() }),
        el("button", { type: "submit", class: "primary", text: t("save") }),
      ]),
    ]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input.value.trim();
      closeSheet();
      if (name && name !== current) void organize(kind, item, { name });
    });
    presentSheet(t("rename"), [form]);
    input.focus();
    input.select();
  }

  /** Restore an archived parent project from one of its conversations. */
  async function restoreProject(projectId) {
    if (!state.online) return notify(errorText("NETWORK"));
    try {
      const project = (await loadAll("project/catalog", { archived: true })).find((item) => item.id === projectId);
      if (project) await organize("projects", project, { archived: false });
      else await render({ refresh: true });
    } catch (error) {
      fail(error);
    }
  }

  function organizeActions(kind, item) {
    const label = kind === "projects" ? item.label : item.title || t("untitled");
    return [
      { icon: "pencil", label: t("rename"), run: () => openRename(kind, item, label) },
      { icon: item.pinned ? "unpin" : "pin", label: item.pinned ? t("unpin") : t("pin"), run: () => void organize(kind, item, { pinned: !item.pinned }) },
      { icon: item.archived ? "restore" : "archive", label: item.archived ? t("restore") : t("archive"), run: () => void organize(kind, item, { archived: !item.archived }) },
    ];
  }

  // ---------- shared view parts ----------
  /** One status/flag entry: a dot or a small icon, always with its text. */
  function metaItem(entry) {
    return el("span", { class: entry.class ? `meta-item ${entry.class}` : "meta-item" }, [
      entry.dot ? el("span", { class: `dot ${entry.dot}` }) : entry.icon ? icon(entry.icon, "xs") : null,
      el("span", { class: "meta-text", text: entry.text }),
    ]);
  }
  /** A list repeats the scope on every row, so only its name is shown there. */
  const rowScope = (session) => {
    const scope = scopeMeta(session);
    return scope && { text: scope.text, class: scope.class };
  };
  function flags(item) {
    return [
      item.pinned ? { icon: "pin", text: t("pinned") } : null,
      item.archived ? { icon: "archive", text: t("archived") } : null,
    ].filter(Boolean);
  }
  function sessionStatus(status) {
    if (status === "running") return { dot: "running", text: t("running") };
    if (status === "waiting") return { dot: "waiting", text: t("waiting") };
    return null;
  }
  const modeMeta = ({ mode }) => (mode ? { text: t(`mode_${mode}`), class: "mode" } : null);
  function scopeMeta(session) {
    if (session.projectId === null) return { icon: "temporary", text: t("temporary"), class: "scope" };
    const label = session.projectLabel || state.projects.get(session.projectId);
    return label ? { icon: "folder", text: label, class: "scope" } : null;
  }

  /**
   * A conversation keeps its title in the bar. List pages lead with a large
   * title in the page that hands over to a compact bar title on scroll.
   */
  /** Phones open projects and conversations from here; wide windows keep them beside the page. */
  function menuButton() {
    return el("button", {
      type: "button", class: "icon-btn menu", "aria-label": t("openMenu"), "aria-controls": "rail", "aria-expanded": String(rail.isOpen()),
      onclick: (event) => rail.open(event.currentTarget),
    }, icon("menu"));
  }
  function header({ title, backTo, menu = false, subtitle = [], actions = [], large = false }) {
    const backButton = menu ? menuButton()
      : backTo ? el("button", { type: "button", class: "icon-btn back", "aria-label": t("back"), onclick: () => back(backTo) }, icon("back")) : null;
    const heading = el("h1", { id: "view-title", tabindex: "-1", text: title });
    const sub = subtitle.length ? el("p", { class: large ? "large-sub" : "header-sub" }, subtitle.map(metaItem)) : null;
    if (!large) return el("header", { class: "header" }, [backButton, el("div", { class: "header-title" }, [heading, sub]), ...actions]);
    return [
      el("header", { class: "header large" }, [
        backButton,
        el("div", { class: "header-compact", "aria-hidden": "true" }, el("span", { text: title })),
        el("span", { class: "header-spacer" }),
        ...actions,
      ]),
      el("div", { class: "large-title" }, [heading, sub]),
    ];
  }
  const moreButton = (name, actions) => el("button", {
    type: "button",
    class: "icon-btn",
    "aria-label": t("more", { name }),
    "aria-haspopup": "dialog",
    onclick: (event) => openSheet(name, actions, event.currentTarget),
  }, icon("more"));

  function searchField(key) {
    const hint = t(key === "home" ? "searchHome" : "searchSessions");
    const search = el("input", {
      id: "list-search", type: "search", placeholder: hint, "aria-label": hint,
      value: state.query[key], enterkeyhint: "search", autocomplete: "off",
    });
    const clear = el("button", {
      type: "button", class: "icon-btn search-clear", "aria-label": t("clearSearch"), hidden: !state.query[key],
      onclick: () => {
        search.value = "";
        search.dispatchEvent(new Event("input"));
        search.focus();
      },
    }, icon("close", "sm"));
    let timer = null;
    search.addEventListener("input", () => {
      // Keep the latest text in the query so a re-render never drops keystrokes.
      state.query[key] = search.value;
      clear.hidden = !search.value;
      clearTimeout(timer);
      timer = setTimeout(() => render(), 250);
    });
    return el("div", { class: "toolbar" }, el("div", { class: "search" }, [icon("search", "sm"), search, clear]));
  }

  function row({ icon: iconName, title, meta = [], time = "", onOpen, actions = [], moreLabel }) {
    const more = actions.length
      ? el("button", { type: "button", class: "row-more icon-btn", "aria-label": moreLabel, "aria-haspopup": "dialog", onclick: (event) => openSheet(title, actions, event.currentTarget) }, icon("more"))
      : null;
    const item = el("li", { class: "row" }, [
      el("button", { type: "button", class: "row-main", onclick: onOpen }, [
        iconName ? el("span", { class: "row-icon" }, icon(iconName)) : null,
        el("span", { class: "row-text" }, [
          el("span", { class: "row-head" }, [
            el("span", { class: "row-title", text: title }),
            time ? el("span", { class: "row-time", text: time }) : null,
          ]),
          meta.length ? el("span", { class: "row-meta" }, meta.map(metaItem)) : null,
        ]),
      ]),
      more,
    ]);
    // A long press (Android) or secondary click opens the same labeled menu.
    if (more) item.addEventListener("contextmenu", (event) => { event.preventDefault(); openSheet(title, actions, more); });
    return item;
  }
  function sessionRow(item, showScope) {
    const title = item.title || t("untitled");
    const actions = organizeActions("sessions", item);
    const entry = row({
      title,
      meta: [sessionStatus(item.status), showScope ? rowScope(item) : null, modeMeta(item), ...flags(item), item.readOnly ? { icon: "laptop", text: t("readOnly") } : null].filter(Boolean),
      time: when(item.updatedAt),
      onOpen: () => go(`#/s/${enc(item.id)}`),
      actions,
      moreLabel: t("more", { name: title }),
    });
    gestures.session(entry, () => openSheet(title, actions.slice(1), entry.querySelector(".row-more")));
    return entry;
  }
  function projectRow(item) {
    return row({
      icon: "folder",
      title: item.label,
      meta: flags(item),
      onOpen: () => go(projectHash(item.id)),
      actions: organizeActions("projects", item),
      moreLabel: t("more", { name: item.label }),
    });
  }
  const section = (id, label, children) => el("section", { id, class: "section", "aria-label": label }, [el("h2", { class: "section-label", text: label }), ...children]);
  const emptyState = (text, iconName) => el("div", { class: "empty" }, [icon(iconName, "lg"), el("p", { text })]);
  const archivedLink = (hash) => el("button", { type: "button", class: "footer-link", onclick: () => go(hash) }, [
    icon("archive", "sm"), el("span", { text: t("archivedView") }), icon("chevron", "sm"),
  ]);
  /** Opens the new-conversation page; the conversation is created with its first message. */
  const newConversationButton = (hash) => el("button", { type: "button", class: "primary fab", onclick: () => go(hash) }, [
    icon("newChat"), el("span", { text: t("newSession") }),
  ]);

  async function ensureProjectLabel(projectId) {
    if (projectId === TEMP || state.projects.has(projectId)) return;
    const [active, archived] = await Promise.all([loadAll("project/catalog"), loadAll("project/catalog", { archived: true })]);
    for (const item of [...active, ...archived]) state.projects.set(item.id, item.label);
  }

  // ---------- home ----------
  async function renderHome(token, archived) {
    const q = state.query.home.trim();
    const filter = { query: q, archived };
    const browsing = !archived && !q;
    const searching = q && !archived && state.link?.supports("session/search");
    const [projects, sessions, found] = await Promise.all([
      loadAll("project/catalog", filter),
      browsing ? call("session/catalog", {}).then((page) => page.items) : loadAll("session/catalog", filter),
      // Titles still answer when the full-text search cannot.
      searching ? call("session/search", { query: q }).then((page) => page.items, () => []) : [],
    ]);
    if (token !== state.renderToken) return undefined;
    for (const item of projects) state.projects.set(item.id, item.label);
    if (browsing) state.catalog = projects;

    // Running work always stays visible; otherwise show a short recent list.
    const running = sessions.filter((item) => item.status === "running").length;
    const recent = browsing ? sessions.slice(0, Math.max(RECENT_LIMIT, running)) : sessions;
    const projectRows = projects.map(projectRow);
    if (browsing) projectRows.unshift(row({ icon: "temporary", title: t("temporary"), onOpen: () => go(projectHash(TEMP)) }));

    const parts = [];
    if (recent.length) parts.push(section("section-recent", browsing ? t("recent") : t("conversations"), [el("ul", { class: "list" }, recent.map((item) => sessionRow(item, true)))]));
    if (projectRows.length) {
      parts.push(section("section-projects", t("projects"), [
        el("ul", { class: "list" }, projectRows),
        browsing && !projects.length ? el("p", { class: "hint", text: t("noProjects") }) : null,
      ]));
    }
    const quoted = found.filter(({ matches }) => matches.length);
    if (quoted.length) {
      parts.push(section("section-messages", t("inMessages"), [el("ul", { class: "list" }, quoted.map(({ session, matches }) => row({
        title: session.title || t("untitled"),
        meta: [{ text: matches[0].snippet }],
        time: when(session.updatedAt),
        onOpen: () => go(`#/s/${enc(session.id)}`),
      })))]));
    }
    if (!parts.length) parts.push(emptyState(archived ? t("noArchived") : t("noMatches"), archived ? "archive" : "search"));

    // The archive, this device and sign-out live in the menu.
    return show(
      archived ? "home:archived" : "home",
      header({ title: archived ? t("archivedView") : t("navigation"), backTo: "#/", large: true }),
      searchField("home"),
      ...parts,
      browsing ? newConversationButton("#/") : null,
      browsing ? el("div", { class: "fab-spacer", "aria-hidden": "true" }) : null,
    );
  }

  // ---------- project sessions ----------
  async function renderSessions(token, projectId, archived) {
    // A search belongs to the project it was typed in.
    if (state.query.project !== projectId) Object.assign(state.query, { sessions: "", project: projectId });
    const q = state.query.sessions.trim();
    const [items] = await Promise.all([
      loadAll("session/catalog", { projectId, query: q, archived }),
      ensureProjectLabel(projectId),
    ]);
    if (token !== state.renderToken) return undefined;
    const name = projectId === TEMP ? t("temporary") : state.projects.get(projectId) || t("projects");
    const list = items.length
      ? el("ul", { class: "list" }, items.map((item) => sessionRow(item, false)))
      : emptyState(q ? t("noMatches") : archived ? t("noArchived") : t("noSessions"), q ? "search" : archived ? "archive" : "chat");
    return show(
      `sessions:${projectId}${archived ? ":archived" : ""}`,
      archived
        ? header({ title: t("archivedView"), backTo: projectHash(projectId), subtitle: [{ icon: projectId === TEMP ? "temporary" : "folder", text: name }], large: true })
        : header({ title: name, backTo: "#/", large: true }),
      searchField("sessions"),
      archived ? null : newConversationButton(`#/new/${enc(projectId)}`),
      list,
      archived || q ? null : el("div", { class: "footer" }, archivedLink(`${projectHash(projectId)}/archived`)),
      archived ? null : el("div", { class: "fab-spacer", "aria-hidden": "true" }),
    );
  }

  // ---------- conversation ----------
  const roleLabel = { user: "you", assistant: "assistant", tool: "tool" };
  function message(item, extraClass = "") {
    const role = roleLabel[item.role] ? item.role : "assistant";
    const classes = ["msg", role, extraClass].filter(Boolean).join(" ");
    const label = el("span", { class: "sr-only", text: `${t(roleLabel[role])}: ` });
    const files = attachmentGallery(item.attachments, t, media);
    if (role === "tool") {
      return el("div", { class: item.failed ? `${classes} failed` : classes }, [
        label, icon("tool", "sm"), el("span", { class: "tool-name", text: item.text }),
        item.summary ? el("code", { class: "tool-summary", text: item.summary }) : null,
        item.failed ? el("span", { class: "tool-failed", text: t("stepFailed") }) : null,
      ]);
    }
    const node = role === "assistant"
      ? el("div", { class: `${classes} md` }, [label, window.LanMarkdown.render(item.text, markdownOptions), files])
      : el("div", { class: classes }, [label, document.createTextNode(item.text), files]);
    return extraClass ? node : gestures.message(node, item);
  }
  /** Count operations, not the progress notes interleaved with them. */
  function steps(run, open) {
    if (run.length === 1) return message(run[0]);
    const tools = run.filter((item) => item.role === "tool");
    const failed = tools.filter((item) => item.failed).length;
    const names = [...new Set(tools.map((item) => item.text).filter(Boolean))];
    const details = el("details", { class: "steps", open: open.has(run[0].id) }, [
      el("summary", {}, [
        icon("tool", "sm"),
        el("span", { class: "steps-count", text: tools.length === 1 ? t("oneStep") : t("steps", { count: tools.length }) }),
        el("span", { class: "steps-names", text: names.join(", ") }),
        failed ? el("span", { class: "tool-failed", text: t("stepsFailed", { count: failed }) }) : null,
        icon("chevron", "sm"),
      ]),
      el("div", { class: "steps-list" }, run.map((item) => message(item))),
    ]);
    details.addEventListener("toggle", () => (details.open ? open.add(run[0].id) : open.delete(run[0].id)));
    return details;
  }
  const copyButton = (text) => el("div", { class: "msg-actions" }, el("button", {
    type: "button",
    class: "icon-btn",
    "aria-label": t("copy"),
    onclick: (event) => void copyWithFeedback(text, event.currentTarget),
  }, icon("copy", "sm")));

  function transcript(items, open, running, mark) {
    const nodes = [];
    for (let i = 0; i < items.length;) {
      if (items[i].role === "user") {
        const user = items[i++];
        nodes.push(mark(message(user), user.id, user));
        continue;
      }
      // Only fold through a tool followed by another assistant message.
      // Keep the latest update and any unfinished work visible, even on interruption.
      let end = i;
      let lastTool = -1;
      let foldThrough = -1;
      let answer;
      while (end < items.length && items[end].role !== "user") {
        const item = items[end];
        if (item.role === "tool") lastTool = end;
        else {
          foldThrough = lastTool;
          answer = item;
        }
        end += 1;
      }
      const turnStart = i;
      const appendSteps = (until) => {
        nodes.push(mark(steps(items.slice(i, until), open), `tool:${items[i].id}`));
        i = until;
      };
      if (foldThrough >= i) appendSteps(foldThrough + 1);
      while (i < end) {
        const item = items[i];
        if (item.role === "tool") appendSteps(end);
        else {
          nodes.push(mark(message(item), item.id, item));
          i += 1;
        }
      }
      const generated = items
        .slice(turnStart, end)
        .filter((item) => item.role === "tool" && item.attachments?.length)
        .flatMap((item) => item.attachments.filter((att) => att.kind === "image" && att.ref));
      if (generated.length) {
        const strip = attachmentGallery(generated, t, media);
        if (strip) nodes.push(mark(el("div", { class: "msg-gallery" }, strip), `gallery:${items[turnStart].id}`));
      }
      if (answer?.text && (end < items.length || !running)) nodes.push(mark(copyButton(answer.text), `copy:${answer.id}`));
    }
    return nodes;
  }

  function notice({ dot, icon: iconName, text, action }) {
    return el("div", { class: "notice" }, [
      dot ? el("span", { class: `dot ${dot}` }) : icon(iconName, "sm"),
      el("span", { class: "notice-text", text }),
      action ? el("button", { type: "button", class: "secondary", text: action.label, onclick: action.run }) : null,
    ]);
  }

  const userCount = (items, text) => items.filter((item) => item.role === "user" && item.text.trim() === text).length;
  /**
   * Drop optimistic turns the Host has recorded (or queued), or that went stale.
   * `items` is the same merged transcript the send-time baseline was counted in.
   */
  function reconcilePending(sessionId, items, queue) {
    const list = state.pending.get(sessionId);
    if (!list) return [];
    const count = (text) => userCount(items, text);
    const queued = new Set(queue.map((entry) => entry.text.trim()));
    const queuedIds = new Set(queue.map((entry) => entry.id));
    const messageIds = new Set(items.filter((item) => item.role === "user").map((item) => item.id));
    const now = Date.now();
    const left = list.filter((entry) => {
      const recorded = entry.messageId
        ? messageIds.has(entry.messageId) || queuedIds.has(entry.turnId)
        : count(entry.text) > entry.seen || queued.has(entry.text);
      return !recorded && !(entry.acked && now - entry.acked > PENDING_TTL);
    });
    if (left.length) state.pending.set(sessionId, left);
    else state.pending.delete(sessionId);
    return left;
  }

  const freshChat = () => ({ older: [], olderCursor: undefined, phase: null, open: new Set(), items: [], keys: null, pendingTexts: new Set(), hadLive: false, painted: null });
  const chatState = { sessionId: null, ...freshChat() };
  const phaseText = { running: "running", "waiting-tool": "approvalNeeded", "waiting-answer": "questionTitle", "waiting-approval": "waitingApproval", "waiting-input": "waitingInput", idle: "replyDone" };
  const decisions = window.createLanDecisions({
    t, newKey, fail, notify: (message) => notify(message), online: () => state.online,
    call: (operation, params) => call(operation, params),
    stale: () => new ApiError(409, "TOOL_APPROVAL_STALE"),
    refresh: () => render({ refresh: true }),
    /** Whether the page still shows what it showed when asked. */
    current: () => {
      const route = state.route;
      return () => Boolean(state.me) && state.route === route;
    },
    markdown: (text) => window.LanMarkdown.render(text, markdownOptions),
  });
  const nearBottom = () => {
    const scroller = document.scrollingElement;
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  };
  function syncJump() {
    const jump = document.getElementById("jump-latest");
    if (jump) jump.hidden = nearBottom();
  }

  async function renderChat(token, sessionId, { refresh = false, background = false }) {
    if (chatState.sessionId !== sessionId) Object.assign(chatState, { sessionId, ...freshChat() });
    state.link?.watch(sessionId);
    const conversation = await call("session/conversation", { sessionId });
    if (token !== state.renderToken) return undefined;
    // Most notices change nothing shown here; leave the page and its scrolling alone.
    const received = JSON.stringify(conversation);
    if (background && received === chatState.painted && !state.pending.has(sessionId) && app.dataset.view === `chat:${sessionId}`) return false;
    const { session } = conversation;
    if (session.projectId && session.projectLabel) state.projects.set(session.projectId, session.projectLabel);
    const nextCursor = chatState.olderCursor === undefined ? conversation.messages.nextCursor : chatState.olderCursor;
    const scroller = document.scrollingElement;
    const atBottom = !refresh || nearBottom();

    const seen = new Set();
    const items = [];
    for (const item of [...chatState.older, ...conversation.messages.items]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    chatState.items = items;
    const pending = reconcilePending(sessionId, items, conversation.queue);
    chatState.painted = pending.length ? null : received;
    const running = Boolean(conversation.activeTurnId);

    const messages = el("div", { class: "messages" });
    if (nextCursor) {
      // A background refresh keeps the route object. Navigating away and back replaces it.
      const route = state.route;
      const stillOnPage = () => state.me && state.route === route;
      messages.append(el("button", {
        type: "button",
        class: "link load-older",
        text: t("loadOlder"),
        onclick: async () => {
          try {
            const before = scroller.scrollHeight;
            const page = await call("session/transcript", { sessionId, cursor: nextCursor });
            if (!stillOnPage()) return;
            chatState.older = [...page.items, ...chatState.older];
            chatState.olderCursor = page.nextCursor;
            await render({ refresh: true });
            if (stillOnPage()) scroller.scrollTop += scroller.scrollHeight - before;
          } catch (error) {
            if (stillOnPage()) fail(error);
          }
        },
      }));
    }
    // Only what arrives while the reader watches fades in. The first paint,
    // refreshes, a pending turn yielding to its Host record and a streamed
    // answer settling into its record all stay still.
    const previous = chatState.keys;
    const keys = new Set();
    const mark = (node, key, item) => {
      keys.add(key);
      const settled = item && ((item.role === "user" && chatState.pendingTexts.has(item.text.trim())) || (item.role === "assistant" && chatState.hadLive));
      if (previous && !previous.has(key) && !settled) node.classList.add("enter");
      return node;
    };
    messages.append(...transcript(items, chatState.open, running, mark));
    for (const entry of pending) messages.append(mark(message({ ...entry, role: "user" }, "pending"), `pending:${entry.messageId || entry.text}`));
    if (conversation.liveText) messages.append(mark(message({ role: "assistant", text: conversation.liveText }, "live"), "live"));
    else if (running && !conversation.waiting) {
      messages.append(mark(el("div", { class: "working" }, el("span", { class: "shimmer", text: t("working") })), "working"));
    }
    Object.assign(chatState, { keys, pendingTexts: new Set(pending.map((entry) => entry.text)), hadLive: Boolean(conversation.liveText) });
    const canChat = !session.readOnly && !session.archived && !session.projectArchived;
    if (!items.length && !pending.length && !conversation.liveText && !running) {
      messages.append(el("div", { class: "chat-empty" }, [
        el("span", { class: "mascot", "aria-hidden": "true" }),
        el("p", { class: "chat-empty-title" }, compose.greeting({
          projectId: session.projectId ?? TEMP, label: session.projectLabel || state.projects.get(session.projectId) || t("projects"), editable: canChat,
        })),
      ]));
    }

    // Announce actionable state changes, not every streamed token.
    const phase = conversation.toolApproval || conversation.proposal || conversation.confirmation ? "waiting-tool" : conversation.input ? "waiting-answer" : conversation.waiting ? `waiting-${conversation.waiting}` : running ? "running" : "idle";
    if (chatState.phase && chatState.phase !== phase) announce(t(phaseText[phase]));
    chatState.phase = phase;

    const notices = [];
    const restoreDecision = decisions.hold();
    const decision = decisions.card(conversation);
    if (decision) notices.push(decision);
    else if (conversation.waiting === "approval") notices.push(notice({ dot: "waiting", text: t("waitingApproval") }));
    else if (conversation.waiting === "input") notices.push(notice({ dot: "waiting", text: t("waitingInput") }));
    // Name the record that must be restored; a parent archive is not the
    // session's own flag, and restoring the project leaves that flag alone.
    if (session.projectArchived) {
      notices.push(notice({ icon: "archive", text: t("archivedProject"), action: { label: t("restoreProject"), run: () => void restoreProject(session.projectId) } }));
    }
    if (session.archived) {
      notices.push(notice({ icon: "archive", text: t("archivedSession"), action: { label: t("restore"), run: () => void organize("sessions", session, { archived: false }) } }));
    }
    if (session.readOnly) notices.push(notice({ icon: "laptop", text: t("readOnlySession") }));

    const queue = conversation.queue.length
      ? el("div", { class: "queue" }, conversation.queue.map((entry) => el("div", { class: "queue-item" }, [
          el("div", { class: "queue-text" }, [el("span", { class: "queue-label", text: t("queued") }),
            entry.text ? el("span", { class: "queue-body", text: entry.text }) : null, attachmentChips(entry.attachments, t)]),
          el("button", {
            type: "button",
            class: "icon-btn",
            "aria-label": t("cancelQueued"),
            onclick: () => call("turn/cancel", { turnId: entry.id }).then(() => render({ refresh: true }), fail),
          }, icon("close", "sm")),
        ])))
      : null;

    if (!conversation.canSelectModel || !canChat) modelPicker.dismiss();
    if (!canChat) {
      state.syncComposer = null;
      composerSubmit = null;
    }
    const composer = canChat ? buildComposer(sessionId, conversation) : null;
    const title = session.title || t("untitled");
    const head = header({
      title,
      menu: true,
      subtitle: [
        scopeMeta(session),
        modeMeta(session),
        !conversation.canSelectModel && conversation.modelLabel ? { text: conversation.modelLabel, class: "model" } : null,
        sessionStatus(conversation.waiting ? "waiting" : running ? "running" : session.status),
      ].filter(Boolean),
      actions: [contextCard.button(sessionId), moreButton(title, grouped(...sessionActions(session), organizeActions("sessions", session)))],
    });
    const jump = el("button", {
      id: "jump-latest",
      type: "button",
      class: "icon-btn jump",
      hidden: true,
      "aria-label": t("jumpLatest"),
      onclick: () => window.scrollTo({ top: scroller.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }),
    }, icon("down", "sm"));
    const dock = el("div", { class: "chat-dock" }, [jump, ...notices, queue, composer]);
    const changed = show(`chat:${sessionId}`, head, messages, dock);
    restoreDecision();
    if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    syncJump();
    contextCard.chatRendered(sessionId);
    // A conversation started from the new-conversation page sends its draft or
    // opens the model chooser once, through the same controls a tap would use.
    if (handoff?.sessionId === sessionId) {
      const { action } = handoff;
      handoff = null;
      if (action === "send") void composerSubmit?.();
      else if (action === "thinking") {
        const trigger = document.getElementById("thinking-trigger");
        if (trigger) trigger.click();
        else if (conversation.canSelectModel) notify(t("thinkingFixed"));
      } else document.getElementById(action === "task" ? "task-trigger" : "model-trigger")?.click();
    }
    return changed;
  }

  function buildComposer(sessionId, conversation) {
    const running = Boolean(conversation.activeTurnId);
    // A decision that is still open holds new messages back like a reply does.
    const queues = running || Boolean(conversation.waiting);
    const modelTrigger = conversation.canSelectModel ? modelPicker.trigger(sessionId, conversation.modelLabel) : null;
    const thinkingTrigger = conversation.canSelectModel ? thinkingPicker.trigger(sessionId, conversation.thinking) : null;
    const taskTrigger = taskPicker.trigger(sessionId, conversation.session);
    const saving = () => modelPicker.isSaving(sessionId) || thinkingPicker.isSaving(sessionId);
    const route = state.route;
    const deviceId = state.me?.access.deviceId;
    const sameDevice = () => state.me?.access.deviceId === deviceId;
    const sameChat = () => sameDevice() && state.route === route;
    const limits = conversation.attachmentLimits;
    const files = attachmentDraft.controls(sessionId, limits, () => sameChat() && state.online && !state.sending);
    const uploadStatus = el("p", { class: "upload-status", role: "status", text: t("uploadingAttachments"), hidden: true });
    const input = el("textarea", {
      id: "composer-input", rows: "1", "aria-label": t("composer"),
      placeholder: queues ? t("composerFollowUp") : taskPicker.placeholder(sessionId) ?? t("composer"), enterkeyhint: window.LanKit.enterHint(), autocapitalize: "sentences",
    });
    input.value = state.drafts.get(sessionId) || "";
    const send = el("button", {
      type: "button",
      class: "primary send",
      "aria-label": queues ? t("queueMessage") : t("send"),
      onclick: () => void submit(),
    }, icon("send"));
    const stop = running
      ? el("button", {
          type: "button",
          class: "stop",
          "aria-label": t("stop"),
          onclick: () => call("turn/interrupt", { turnId: conversation.activeTurnId }).then(() => render({ refresh: true }), fail),
        }, icon("stop"))
      : null;
    // Show Send or Queue for either text or files; Stop stays available while running.
    const sync = () => {
      const haveFiles = attachmentDraft.list(sessionId).length > 0;
      const hasDraft = Boolean(input.value.trim()) || haveFiles;
      send.hidden = running && !hasDraft;
      const savingModel = saving();
      send.disabled = state.sending || savingModel || !hasDraft || !state.online || (haveFiles && !limits);
      files.sync(!state.online || state.sending, state.sending);
      uploadStatus.hidden = state.uploadingSession !== sessionId;
      if (taskTrigger) taskTrigger.disabled = queues || state.sending || !state.online;
      if (modelTrigger) {
        const busy = running || conversation.waiting || conversation.queue.length || state.sending;
        const restriction = !state.online ? "NETWORK" : busy ? "MODEL_BUSY" : null;
        modelTrigger.disabled = Boolean(restriction) || savingModel;
        if (thinkingTrigger) thinkingTrigger.disabled = modelTrigger.disabled;
        modelPicker.sync(sessionId, restriction);
      }
    };
    state.syncComposer = sync;
    const fit = () => { input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`; };
    input.addEventListener("input", () => { state.drafts.set(sessionId, input.value); fit(); sync(); });
    // Opening the keyboard shrinks the viewport; keep the latest reply in view.
    input.addEventListener("focus", () => {
      const viewport = window.visualViewport;
      if (!viewport || !nearBottom()) return;
      const pin = () => { document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight; };
      viewport.addEventListener("resize", pin, { once: true });
      setTimeout(() => viewport.removeEventListener("resize", pin), 800);
    });
    const submit = async () => {
      const text = input.value.trim();
      const selected = attachmentDraft.list(sessionId);
      if (!sameChat() || (!text && !selected.length) || state.sending || saving() || !state.online || (selected.length && !limits)) return;
      const attempt = selected.length ? attachmentDraft.attempt(sessionId, text, selected, queues) : null;
      state.sending = true;
      state.uploadingSession = attempt ? sessionId : null;
      // Show the message at once; the Host record replaces it when it lands.
      const entry = { text, seen: userCount(chatState.items, text), acked: 0,
        ...(attempt ? { messageId: attempt.key, attachments: selected.map(attachmentSummary) } : {}) };
      state.pending.set(sessionId, [...(state.pending.get(sessionId) ?? []), entry]);
      state.drafts.delete(sessionId);
      input.value = "";
      if (attempt) attachmentDraft.set(sessionId, []);
      fit();
      sync();
      document.querySelector(".chat-empty")?.remove();
      document.querySelector(".messages")?.append(message({ ...entry, role: "user" }, "pending enter"));
      chatState.keys?.add(`pending:${entry.messageId || text}`);
      document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
      try {
        const task = queues ? {} : await taskPicker.begin(sessionId);
        const result = await sendTurn(sessionId, { ...(attempt ?? { text, queue: queues, key: newKey() }), ...task });
        taskPicker.sent(sessionId);
        entry.turnId = result?.id;
        if (attempt && sameDevice()) attachmentDraft.forget(sessionId);
        entry.acked = Date.now();
      } catch (error) {
        state.pending.set(sessionId, (state.pending.get(sessionId) ?? []).filter((candidate) => candidate !== entry));
        if (!attempt || sameDevice()) {
          // Recover the exact local files; a connection failure doesn't trigger an automatic resend.
          const current = state.drafts.get(sessionId) ?? "";
          state.drafts.set(sessionId, [text, current].filter(Boolean).join("\n"));
          if (attempt) {
            if (error.code !== "NETWORK" && error.code !== "FAILED") attachmentDraft.forget(sessionId);
            attachmentDraft.set(sessionId, selected);
          }
        }
        if (sameChat()) fail(error);
      } finally {
        state.sending = false;
        state.uploadingSession = null;
      }
      await render({ refresh: true });
    };
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      if (!window.matchMedia("(pointer: fine)").matches && !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      void submit();
    });
    composerSubmit = submit;
    setTimeout(fit, 0);
    sync();
    const withFileControls = Boolean(limits || attachmentDraft.list(sessionId).length);
    return el("div", { class: modelTrigger || taskTrigger || withFileControls ? "composer has-model-picker" : "composer" }, [
      withFileControls ? files.tray : null, input, uploadStatus,
      modelTrigger || taskTrigger ? el("div", { class: "composer-pickers" }, [modelTrigger, thinkingTrigger, taskTrigger]) : null,
      el("div", { class: "actions" }, [files.add, stop, send]),
    ]);
  }

  const desk = window.matchMedia("(min-width: 1024px) and (hover: hover) and (pointer: fine)");
  async function render(options = {}) {
    if (!state.me) return;
    const token = ++state.renderToken;
    const route = state.route;
    // A slow first load shows the page's shape instead of a blank screen.
    const key = route.view === "compose" ? "compose"
      : route.view === "home" ? `home${route.archived ? ":archived" : ""}`
      : route.view === "sessions" ? `sessions:${route.projectId}${route.archived ? ":archived" : ""}` : `chat:${route.sessionId}`;
    const skeletonTimer = options.refresh || app.dataset.view === key ? null : setTimeout(() => {
      if (token === state.renderToken) show("loading", skeleton(route));
    }, 160);
    state.rendering += 1;
    try {
      let changed;
      if (route.view === "compose") changed = await compose.render(token, route.projectId);
      else if (route.view === "home") changed = await renderHome(token, route.archived);
      else if (route.view === "sessions") changed = await renderSessions(token, route.projectId, route.archived);
      else changed = await renderChat(token, route.sessionId, options);
      if (changed === undefined) return;
      rail.mark(routeKey(location.hash));
      if (route.view !== "chat" && !options.refresh) {
        const saved = options.restoreScroll ? state.scroll.get(routeKey(location.hash)) : undefined;
        window.scrollTo(0, saved ?? 0);
      }
      // Move screen-reader focus to the new page title; a field would open a phone's keyboard.
      if (changed) document.getElementById("view-title")?.focus({ preventScroll: true });
      // Beside a keyboard the page's one field is ready to type in. A live refresh
      // may be what first shows a page, but never takes focus on one already shown.
      const field = sheet.hidden && desk.matches && (route.view === "compose" ? "compose-input" : route.view === "home" && !route.archived ? "list-search" : "");
      if (field && (changed || (!options.refresh && document.activeElement === document.body))) document.getElementById(field)?.focus({ preventScroll: true });
      syncScrolled();
    } catch (error) {
      if (token !== state.renderToken) return;
      if (error instanceof ApiError && error.code === "NOT_FOUND" && route.view !== "home") {
        notify(errorText("NOT_FOUND"));
        go("#/projects");
        return;
      }
      fail(error);
    } finally {
      clearTimeout(skeletonTimer);
      state.rendering -= 1;
      if (!state.rendering && state.refreshAgain) {
        state.refreshAgain = false;
        scheduleRefresh();
      }
    }
  }

  function skeleton(route) {
    const block = (cls) => el("span", { class: `skeleton ${cls}` });
    const backButton = route.view === "chat" || route.view === "compose"
      ? menuButton()
      : el("button", { type: "button", class: "icon-btn back", "aria-label": t("back"), onclick: () => back("#/") }, icon("back"));
    const parts = route.view === "compose"
      ? [
          el("div", { class: "header compose-bar" }, backButton),
          el("div", { class: "compose-hero" }, [block("avatar"), block("title-lg")]),
          el("div", { class: "chat-dock compose-dock" }, block("composer-shape")),
        ]
      : route.view === "chat"
      ? [
          el("div", { class: "header" }, [backButton, el("div", { class: "header-title" }, [block("heading"), block("sub")])]),
          el("div", { class: "messages skeleton-chat" }, [block("bubble"), block("line wide"), block("line"), block("line short"), block("bubble narrow"), block("line wide"), block("line")]),
        ]
      : [
          el("div", { class: "header large" }, backButton),
          el("div", { class: "large-title" }, block("title-lg")),
          el("div", { class: "toolbar" }, block("field")),
          el("ul", { class: "list skeleton-list" }, Array.from({ length: 6 }, () => el("li", { class: "skeleton-row" }, [block("title"), block("meta")]))),
        ];
    return el("div", { class: "skeleton-page", "aria-busy": "true", "aria-label": t("loading") }, parts);
  }

  // ---------- pairing ----------
  function takePairingCode() {
    if (!location.hash.startsWith("#pair=")) return "";
    const value = /^#pair=([0-9]{6})$/.exec(location.hash)?.[1] ?? "";
    history.replaceState(history.state, "", location.pathname + location.search);
    return value;
  }

  /** A name Desktop's device list can tell apart; iPadOS calls itself a Mac. */
  function deviceName() {
    const found = /iPhone|iPad|Android|Macintosh|Windows|Linux/.exec(navigator.userAgent)?.[0];
    if (found !== "Macintosh") return found ?? "Browser";
    return navigator.maxTouchPoints > 1 ? "iPad" : "Mac";
  }

  function showPair(message, prefill = "") {
    state.me = null;
    state.renderToken++;
    if (state.passwordLogin) {
      state.drafts.clear();
      state.pending.clear();
      state.projects.clear();
      state.catalog = null;
      state.composeProject = null;
      state.query = { home: "", sessions: "", project: null };
      handoff = null;
    }
    closeSheet(false);
    sheetReturn = null;
    document.getElementById("sheet-actions").replaceChildren();
    document.getElementById("sheet-title").textContent = "";
    rail.disable();
    attachmentDraft.clear();
    media.clear();
    modelPicker.dismiss();
    contextCard.close(false);
    closeEvents();
    setOffline(false);
    const password = state.passwordLogin;
    if (password && location.protocol !== "https:") {
      show("pair", el("p", { class: "pair", role: "alert", text: t("httpsRequired") }));
      return;
    }
    const credential = el("input", password ? {
      id: "web-password", type: "password", autocomplete: "current-password", required: true,
      maxlength: "256", "aria-describedby": "pair-status",
    } : {
      id: "pair-code", class: "code", inputmode: "numeric", autocomplete: "one-time-code",
      maxlength: "32", required: true, value: prefill, placeholder: "000000", "aria-describedby": "pair-status",
    });
    const label = el("input", { id: "pair-label", maxlength: "60", autocomplete: "off", value: deviceName() });
    const status = el("p", { id: "pair-status", class: "pair-status", role: "status", text: message || "" });
    const submit = el("button", { type: "submit", class: "primary", text: t(password ? "signIn" : "pairSubmit") });
    const form = el("form", { class: "pair" }, [
      icon("pair", "lg"),
      el("h1", { text: t(password ? "loginTitle" : "pairTitle") }),
      el("p", { class: "pair-hint", text: t(password ? "loginHint" : "pairHint") }),
      el("label", { for: credential.id, text: t(password ? "passwordLabel" : "codeLabel") }), credential,
      el("label", { for: "pair-label", text: t("deviceLabel") }), label,
      submit, status,
    ]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const value = password ? credential.value : credential.value.normalize("NFKC").replace(/[\s-]+/g, "");
      if (!password && !/^[0-9]{6}$/.test(value)) {
        status.textContent = t("pairFormat");
        credential.focus();
        return;
      }
      credential.value = password ? "" : value;
      submit.disabled = true;
      status.textContent = t("pairConnecting");
      try {
        const result = await http("POST", password ? "/login" : "/pair", {
          [password ? "password" : "code"]: value, label: label.value.trim(),
        });
        if (result?.state !== "paired") {
          status.textContent = t("pairRestart");
          submit.disabled = false;
          return;
        }
        await start("", true);
      } catch (error) {
        submit.disabled = false;
        const codeName = error instanceof ApiError ? error.code : "FAILED";
        status.textContent = codeName === "PAIRING_CLOSED" ? t("pairClosed") : codeName === "PAIRING_FAILED" ? t("pairFailed") : errorText(codeName);
      }
    });
    show("pair", form);
    if (prefill && !password) submit.focus();
    else credential.focus();
  }

  async function signOut() {
    try {
      await http("POST", "/logout", {});
    } catch (error) {
      // A failed revocation must not look like a successful sign-out.
      fail(error);
      return;
    }
    state.me = null;
    state.pending.clear();
    state.catalog = null;
    state.composeProject = null;
    showPair();
  }

  async function start(prefill = "", justPaired = false) {
    try {
      state.me = await http("GET", "/session");
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "FAILED";
      const message = code === "UNAUTHORIZED" ? justPaired ? t(state.passwordLogin ? "loginCookieBlocked" : "pairCookieBlocked") : "" : errorText(code);
      showPair(message, prefill);
      return;
    }
    state.route = parseRoute();
    rail.enable();
    // The first page waits for the socket; a failure keeps retrying behind the offline notice.
    await openEvents().catch(() => setOffline(true));
    await render();
  }

  document.title = t("appTitle");
  void start(takePairingCode());
})();
