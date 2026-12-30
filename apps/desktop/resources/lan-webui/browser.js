// The computer's embedded browser: its tabs, address and history around a
// picture of the page. Plain DOM only.
"use strict";

(() => {
  /** deps: { t, el, icon, call, errorText(error), online() } */
  window.createLanBrowser = ({ t, el, icon, call, errorText, online }) => {
    let page = null; // { sessionId, tabId }
    /** Rises whenever the tab on show changes, so a late reply cannot replace it. */
    let round = 0;

    const button = (name, label, onclick) => el("button", { type: "button", class: "icon-btn", "aria-label": t(label), onclick }, icon(name));
    const act = (action) => () => { if (page?.tabId) void view.run(() => call("browser/action", { ...page, action })); };
    const back = button("back", "browserBack", act("back"));
    const forward = button("chevron", "browserForward", act("forward"));
    const address = el("input", {
      id: "browser-address", type: "text", inputmode: "url", enterkeyhint: "go", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
      "aria-label": t("browserAddress"), placeholder: t("browserAddress"),
    });
    const tabs = el("select", { id: "browser-tabs", "aria-label": t("browserTabs"), hidden: true, onchange: () => select(tabs.value) });
    const view = window.createLanPagePicture({
      t, el, icon, id: "browser", alt: t("browserPicture"), online, errorText,
      read: (target, after) => call("browser/getFrame", { ...target, ...(after ? { after } : {}) }),
      send: (target, input) => call("browser/input", { ...target, input }),
      seen: ({ state }) => {
        back.disabled = !state.canGoBack;
        forward.disabled = !state.canGoForward;
        if (document.activeElement !== address) address.value = state.url;
        const option = tabs.selectedOptions[0];
        if (option && (state.title || state.url)) option.textContent = state.title || state.url;
        return { problem: state.loadError && t("browserFailed", { reason: state.loadError }), moving: state.isLoading };
      },
      lost: (error) => {
        if (error?.code !== "NOT_FOUND") return false;
        listTabs().catch((failure) => view.say(errorText(failure)));
        return true;
      },
    });
    const { panel, open: present, close } = window.createLanPagePanel({ el, id: "browser", label: t("browser") }, () => {
      round += 1;
      page = null;
      view.show(null);
    });
    panel.append(
      el("div", { class: "page-bar" }, [button("close", "browserClose", () => close()), tabs, button("plus", "browserNewTab", () => { select(null); address.focus(); })]),
      el("form", { class: "page-bar", onsubmit: (event) => { event.preventDefault(); void go(); } }, [back, forward, button("reload", "browserReload", act("reload")), address]),
      view.stage, view.keys,
    );

    function select(tabId, text = tabId ? undefined : t("browserEmpty")) {
      round += 1;
      page = { sessionId: page.sessionId, tabId };
      address.value = "";
      back.disabled = forward.disabled = true;
      view.show(tabId ? page : null, text);
    }
    async function listTabs(wanted) {
      const mine = round;
      const { pages } = await call("browser/getPages", { sessionId: page.sessionId });
      if (mine !== round) return;
      tabs.replaceChildren(...pages.map((entry) => el("option", { value: entry.tabId, text: entry.title || entry.url || t("browser") })));
      tabs.hidden = pages.length === 0;
      const next = pages.find(({ tabId }) => tabId === wanted) ?? pages.at(-1);
      if (next) tabs.value = next.tabId;
      select(next?.tabId ?? null);
    }
    async function go() {
      const url = address.value.trim();
      if (!url) return;
      address.blur();
      const mine = round;
      const { sessionId, tabId } = page;
      view.say(t("loading"));
      try {
        const opened = await call("browser/navigate", { sessionId, ...(tabId ? { tabId } : {}), url });
        if (mine !== round) return;
        if (tabId) view.poll(0);
        else await listTabs(opened.tabId);
      } catch (error) {
        if (mine === round) view.say(errorText(error));
      }
    }
    return {
      close,
      open(sessionId, from) {
        page = { sessionId, tabId: null };
        tabs.replaceChildren();
        tabs.hidden = true;
        select(null, t("loading"));
        present(from);
        listTabs().catch((error) => { if (page) view.say(errorText(error)); });
      },
    };
  };
})();
