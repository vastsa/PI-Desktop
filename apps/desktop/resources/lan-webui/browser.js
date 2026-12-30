// The computer's embedded browser, seen as pictures and used by tapping them.
// Each picture is asked for once the last one has arrived, and only while the
// panel is open and the page is in front. Plain DOM only.
"use strict";

(() => {
  const MOVING = 250;
  const STILL = 900;
  const AFTER_ERROR = 2000;
  /** A finger that moves less than this has tapped. */
  const TAP_SLOP = 8;

  /** deps: { t, el, icon, call, errorText(error), online() } */
  window.createLanBrowser = ({ t, el, icon, call, errorText, online }) => {
    let page = null; // { sessionId, tabId }
    let opener = null;
    let tag;
    let timer = null;
    /** Rises whenever the page on show changes, so a late reply cannot repaint it. */
    let round = 0;
    let inputs = Promise.resolve();

    const button = (name, label, onclick) => el("button", { type: "button", class: "icon-btn", "aria-label": t(label), onclick }, icon(name));
    const act = (action) => () => void run(() => call("browser/action", { ...page, action }));
    const back = button("back", "browserBack", act("back"));
    const forward = button("chevron", "browserForward", act("forward"));
    const address = el("input", {
      id: "browser-address", type: "text", inputmode: "url", enterkeyhint: "go", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
      "aria-label": t("browserAddress"), placeholder: t("browserAddress"),
    });
    const tabs = el("select", { id: "browser-tabs", "aria-label": t("browserTabs"), hidden: true, onchange: () => show(tabs.value) });
    const picture = el("img", { id: "browser-picture", alt: t("browserPicture"), draggable: "false", hidden: true });
    const note = el("p", { id: "browser-note", class: "browser-note", role: "status" });
    const typed = el("input", { id: "browser-text", type: "text", autocomplete: "off", autocapitalize: "off", enterkeyhint: "send", "aria-label": t("browserText"), placeholder: t("browserText") });
    const press = (key) => () => input({ type: "key", key });
    const keys = el("form", { class: "browser-bar", onsubmit: (event) => {
      event.preventDefault();
      const text = typed.value;
      if (!text) return;
      typed.value = "";
      input({ type: "text", text });
    } }, [
      typed,
      el("button", { type: "submit", class: "icon-btn", "aria-label": t("browserType") }, icon("send")),
      button("erase", "browserErase", press("Backspace")),
      button("enter", "browserEnter", press("Enter")),
    ]);
    const panel = el("section", { id: "browser", class: "browser", role: "dialog", "aria-modal": "true", "aria-label": t("browser"), hidden: true }, [
      el("div", { class: "browser-bar" }, [button("close", "browserClose", () => close()), tabs, button("plus", "browserNewTab", () => { select(null); address.focus(); })]),
      el("form", { class: "browser-bar", onsubmit: (event) => { event.preventDefault(); void go(); } }, [back, forward, button("reload", "browserReload", act("reload")), address]),
      el("div", { class: "browser-stage" }, [note, picture]),
      keys,
    ]);
    document.body.append(panel);
    const behind = () => [document.getElementById("app"), document.getElementById("rail")];

    function say(text) { if (note.textContent !== text) note.textContent = text; note.hidden = !text; }
    function poll(delay) {
      clearTimeout(timer);
      timer = setTimeout(() => void look(), delay);
    }
    /** Do something to the page, then look at once. */
    async function run(work) {
      const mine = round;
      try {
        await work();
        if (mine === round) poll(60);
      } catch (error) {
        if (mine === round) say(errorText(error));
      }
    }
    /** Inputs arrive in the order they were made. */
    function input(event) {
      const target = page;
      if (!target?.tabId) return;
      inputs = inputs.then(() => run(() => call("browser/input", { sessionId: target.sessionId, tabId: target.tabId, input: event })));
    }

    function select(tabId) {
      round += 1;
      clearTimeout(timer);
      page = { sessionId: page.sessionId, tabId };
      tag = undefined;
      picture.hidden = true;
      picture.removeAttribute("src");
      address.value = "";
      keys.hidden = !tabId;
      back.disabled = forward.disabled = true;
      say(tabId ? t("loading") : t("browserEmpty"));
    }
    function show(tabId) {
      select(tabId);
      void look();
    }
    async function listTabs(wanted) {
      const mine = round;
      const { pages } = await call("browser/getPages", { sessionId: page.sessionId });
      if (mine !== round) return;
      tabs.replaceChildren(...pages.map((entry) => el("option", { value: entry.tabId, text: entry.title || entry.url || t("browser") })));
      tabs.hidden = pages.length === 0;
      const next = pages.find(({ tabId }) => tabId === wanted) ?? pages.at(-1);
      if (next) tabs.value = next.tabId;
      show(next?.tabId ?? null);
    }

    async function look() {
      clearTimeout(timer);
      if (!page?.tabId) return;
      if (document.hidden || !online()) return poll(STILL);
      const mine = round;
      try {
        const frame = await call("browser/getFrame", { ...page, ...(tag ? { after: tag } : {}) });
        if (mine !== round) return;
        const { state } = frame;
        back.disabled = !state.canGoBack;
        forward.disabled = !state.canGoForward;
        if (document.activeElement !== address) address.value = state.url;
        const option = tabs.selectedOptions[0];
        if (option && (state.title || state.url)) option.textContent = state.title || state.url;
        if (frame.picture) picture.src = `data:${frame.picture.mimeType};base64,${frame.picture.data}`;
        if (frame.tag) tag = frame.tag;
        picture.hidden = Boolean(state.loadError) || !picture.hasAttribute("src");
        say(state.loadError ? t("browserFailed", { reason: state.loadError }) : picture.hidden ? t("loading") : "");
        poll(frame.picture || state.isLoading ? MOVING : STILL);
      } catch (error) {
        if (mine !== round) return;
        if (error?.code === "NOT_FOUND") return void listTabs().catch((failure) => say(errorText(failure)));
        say(errorText(error));
        poll(AFTER_ERROR);
      }
    }
    async function go() {
      const url = address.value.trim();
      if (!url) return;
      address.blur();
      const mine = round;
      const { sessionId, tabId } = page;
      say(t("loading"));
      try {
        const opened = await call("browser/navigate", { sessionId, ...(tabId ? { tabId } : {}), url });
        if (mine !== round) return;
        if (tabId) poll(0);
        else await listTabs(opened.tabId);
      } catch (error) {
        if (mine === round) say(errorText(error));
      }
    }

    // One finger taps or scrolls the page; a wheel scrolls it too.
    let touch = null;
    const place = (event) => {
      const box = picture.getBoundingClientRect();
      const part = (value, size) => Math.min(1, Math.max(0, value / size));
      return { x: part(event.clientX - box.left, box.width), y: part(event.clientY - box.top, box.height), width: box.width, height: box.height };
    };
    picture.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      picture.setPointerCapture?.(event.pointerId);
      touch = { x: event.clientX, y: event.clientY };
    });
    picture.addEventListener("pointercancel", () => { touch = null; });
    picture.addEventListener("pointerup", (event) => {
      if (!touch) return;
      const [dx, dy] = [touch.x - event.clientX, touch.y - event.clientY];
      touch = null;
      const { x, y, width, height } = place(event);
      if (Math.hypot(dx, dy) < TAP_SLOP) input({ type: "tap", x, y });
      else input({ type: "scroll", x, y, dx: dx / width, dy: dy / height });
    });
    let wheel = null;
    picture.addEventListener("wheel", (event) => {
      event.preventDefault();
      const { x, y, width, height } = place(event);
      const next = { type: "scroll", x, y, dx: event.deltaX / width, dy: event.deltaY / height };
      if (wheel) { wheel.dx += next.dx; wheel.dy += next.dy; return; }
      wheel = next;
      const clamp = (value) => Math.min(10, Math.max(-10, value));
      setTimeout(() => { input({ ...wheel, dx: clamp(wheel.dx), dy: clamp(wheel.dy) }); wheel = null; }, 80);
    }, { passive: false });

    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    });
    document.addEventListener("visibilitychange", () => { if (page?.tabId && !document.hidden) void look(); });

    function close(restoreFocus = true) {
      if (panel.hidden) return;
      round += 1;
      clearTimeout(timer);
      page = null;
      touch = null;
      panel.hidden = true;
      picture.removeAttribute("src");
      for (const node of behind()) if (node) node.inert = false;
      if (restoreFocus) opener?.()?.focus({ preventScroll: true });
    }
    function open(sessionId, from) {
      opener = from;
      page = { sessionId, tabId: null };
      tabs.replaceChildren();
      tabs.hidden = true;
      select(null);
      say(t("loading"));
      panel.hidden = false;
      for (const node of behind()) if (node) node.inert = true;
      panel.querySelector("button").focus({ preventScroll: true });
      listTabs().catch((error) => { if (page) say(errorText(error)); });
    }
    return { open, close };
  };
})();
