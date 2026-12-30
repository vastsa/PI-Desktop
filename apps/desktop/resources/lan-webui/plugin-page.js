// Views and panels of the computer's plugins. The computer opens a page of its
// own for this device, laid out for this screen. Plain DOM only.
"use strict";

(() => {
  /** deps: { t, el, icon, call, openSheet, fail, errorText(error), online() } */
  window.createLanPluginPages = ({ t, el, icon, call, openSheet, fail, errorText, online }) => {
    /** Rises with each opening and closing. */
    let round = 0;
    let pageId = null;
    let again = null;

    const title = el("h2", { class: "page-title", id: "plugin-page-title" });
    const reopen = el("button", { type: "button", class: "secondary", text: t("retry"), hidden: true, onclick: () => again?.() });
    const view = window.createLanPagePicture({
      t, el, icon, id: "plugin-page", alt: t("pluginPicture"), online, errorText,
      read: (id, after) => call("plugin/getFrame", { pageId: id, ...(after ? { after } : {}) }),
      send: (id, input) => call("plugin/input", { pageId: id, input }),
      lost: (error) => {
        if (error?.code !== "NOT_FOUND") return false;
        view.show(null, t("pluginClosed"));
        reopen.hidden = false;
        return true;
      },
    });
    const { panel, open: present, close } = window.createLanPagePanel({ el, id: "plugin-page", label: t("pluginPages") }, () => {
      round += 1;
      view.show(null);
      leave();
    });
    panel.append(
      el("div", { class: "page-bar" }, [el("button", { type: "button", class: "icon-btn", "aria-label": t("pluginClose"), onclick: () => close() }, icon("close")), title]),
      view.stage, reopen, view.keys,
    );
    function leave() {
      if (pageId) call("plugin/viewClose", { pageId }).catch(() => undefined);
      pageId = null;
    }

    async function show(name, operation, params) {
      again = () => void show(name, operation, params);
      const mine = ++round;
      leave();
      reopen.hidden = true;
      title.textContent = name;
      view.show(null, t("loading"));
      // Its own row of keys belongs to the page's height too.
      view.keys.hidden = false;
      const { width, height } = view.stage.getBoundingClientRect();
      try {
        const side = (value) => Math.min(4000, Math.max(200, Math.round(value)));
        const opened = await call(operation, { ...params, width: side(width), height: side(height) });
        if (mine !== round) return void call("plugin/viewClose", { pageId: opened.pageId }).catch(() => undefined);
        pageId = opened.pageId;
        view.show(pageId);
      } catch (error) {
        if (mine !== round) return;
        view.keys.hidden = true;
        view.say(errorText(error));
        reopen.hidden = false;
      }
    }

    return {
      close,
      async choose(sessionId, from) {
        try {
          const { views, panels } = await call("plugin/views", { sessionId });
          const entry = (label, operation, params) => ({ icon: "plug", label, run: () => { present(from); void show(label, operation, { sessionId, ...params }); } });
          openSheet(t(views.length + panels.length ? "pluginPages" : "pluginNone"), [
            ...views.map((item) => entry(item.title === item.pluginName ? item.title : `${item.title} · ${item.pluginName}`, "plugin/viewOpen", { pluginId: item.pluginId, viewId: item.viewId })),
            ...panels.map((item) => entry(item.title, "plugin/openPanel", { pluginId: item.pluginId })),
          ], from());
        } catch (error) {
          fail(error);
        }
      },
    };
  };
})();
