// LAN WebUI compose: the new-conversation page every visit starts on. No
// conversation exists until the first message or a model choice needs one;
// then the draft moves into it and the conversation page takes over.
// Plain DOM only: every value is set with textContent.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  /** Draft key for the page; session ids never take this form. */
  const DRAFT = "__compose__";

  /**
   * deps: {
   *   t, state, temp, enc, call, loadAll, show, fail, newKey, openSheet,
   *   menuButton(), replaceRoute(hash), enter(sessionId, "send" | "model" | "thinking" | "task"),
   *   attachmentDraft, limits,
   * }
   */
  window.createLanCompose = (deps) => {
    const { t, state, temp, enc } = deps;
    let busy = false;
    /** A retried create reuses its key, so one draft never makes two conversations. */
    let pendingCreate = null;

    const usable = (projects, id) => id === temp || projects.some((project) => project.id === id);
    /** Explicit route first, then the last choice, then the most recent project. */
    function projectFor(projects, routeProject) {
      for (const id of [routeProject, state.composeProject]) if (id && usable(projects, id)) return id;
      return projects[0]?.id ?? temp;
    }
    const draftText = () => state.drafts.get(DRAFT) ?? "";
    const ready = () => Boolean(draftText().trim()) || deps.attachmentDraft.list(DRAFT).length > 0;

    async function create(projectId) {
      if (pendingCreate?.projectId !== projectId) pendingCreate = { projectId, key: deps.newKey() };
      const created = await deps.call("session/create", projectId === temp ? {} : { projectId }, pendingCreate.key);
      return created.session.id;
    }

    async function render(token, routeProject) {
      const projects = await deps.loadAll("project/catalog");
      if (token !== state.renderToken) return undefined;
      state.catalog = projects;
      const projectId = projectFor(projects, routeProject);
      state.composeProject = projectId;
      const label = projectId === temp ? t("temporary") : projects.find((project) => project.id === projectId).label;
      const route = state.route;

      // The bar names the app and where the conversation will run; one tap switches it.
      const choose = (opener) => deps.openSheet(t("newIn"), [
        { icon: "temporary", label: t("temporary"), run: () => deps.replaceRoute(`#/new/${enc(temp)}`) },
        ...projects.map((project) => ({ icon: "folder", label: project.label, run: () => deps.replaceRoute(`#/new/${enc(project.id)}`) })),
      ], opener);
      const head = el("header", { class: "header compose-bar" }, [
        deps.menuButton(),
        el("div", { class: "header-title center" }, el("button", {
          id: "compose-project", type: "button", class: "compose-switch", "aria-haspopup": "dialog",
          "aria-label": t("chooseProject", { name: label }),
          onclick: (event) => choose(event.currentTarget),
        }, [
          el("span", { class: "compose-brand", text: t("appTitle") }),
          el("span", { class: "compose-scope" }, [icon(projectId === temp ? "temporary" : "folder", "xs"), el("span", { text: label }), icon("chevron", "xs")]),
        ])),
        el("span", { class: "header-spacer" }),
      ]);
      const greeting = projectId === temp ? t("composeGreetingTemporary") : t("composeGreetingProject", { project: label });
      const hero = el("section", { class: "compose-hero" }, [
        el("span", { class: "mascot", "aria-hidden": "true" }),
        el("h1", { id: "view-title", tabindex: "-1", class: "compose-greeting", text: greeting }),
      ]);

      const input = el("textarea", {
        id: "compose-input", rows: "1", "aria-label": t("composer"), placeholder: t("composer"),
        enterkeyhint: "send", autocapitalize: "sentences",
      });
      input.value = draftText();
      const files = deps.attachmentDraft.controls(DRAFT, deps.limits, () => state.route === route && state.online && !busy);
      files.add?.replaceChildren(icon("plus"));
      const model = el("button", {
        id: "compose-model", type: "button", class: "model-trigger", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("selectModel"), onclick: () => void start("model"),
      }, [el("span", { text: t("selectModel") }), icon("chevron", "xs")]);
      // Levels depend on the model the conversation will run, so choose them there.
      const thinking = el("button", {
        id: "compose-thinking", type: "button", class: "model-trigger thinking-trigger", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("selectThinking"), onclick: () => void start("thinking"),
      }, [icon("bulb", "xs"), el("span", { text: t("selectThinking") }), icon("chevron", "xs")]);
      const task = state.link?.supports("task/enterPlan") ? el("button", {
        id: "compose-task", type: "button", class: "model-trigger task-trigger", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("task"), onclick: () => void start("task"),
      }, [icon("target", "xs"), el("span", { text: t("task") }), icon("chevron", "xs")]) : null;
      const send = el("button", {
        id: "compose-send", type: "button", class: "primary send", "aria-label": t("send"), "data-mutation": "",
        onclick: () => void start("send"),
      }, icon("send"));
      const sync = () => {
        send.disabled = busy || !ready() || !state.online;
        model.disabled = busy || !state.online;
        thinking.disabled = model.disabled;
        if (task) task.disabled = model.disabled;
        files.sync(!state.online || busy, busy);
      };
      state.syncComposer = sync;
      const fit = () => { input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`; };
      input.addEventListener("input", () => {
        if (input.value) state.drafts.set(DRAFT, input.value);
        else state.drafts.delete(DRAFT);
        fit();
        sync();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
        if (!window.matchMedia("(pointer: fine)").matches && !(event.metaKey || event.ctrlKey)) return;
        event.preventDefault();
        void start("send");
      });

      /** Create the conversation, move the draft into it and let it send or choose a model or reasoning level. */
      async function start(action) {
        if (busy || !state.online || state.route !== route || (action === "send" && !ready())) return;
        busy = true;
        state.syncComposer?.();
        try {
          const sessionId = await create(projectId);
          // Leaving the page keeps the draft here; the next attempt reuses the
          // same empty conversation through the same create key.
          if (state.route !== route) return;
          pendingCreate = null;
          const text = draftText();
          if (text) state.drafts.set(sessionId, text);
          state.drafts.delete(DRAFT);
          deps.attachmentDraft.set(sessionId, deps.attachmentDraft.list(DRAFT));
          deps.attachmentDraft.set(DRAFT, []);
          deps.enter(sessionId, action);
        } catch (error) {
          if (state.route === route) deps.fail(error);
        } finally {
          // A live refresh may have rebuilt the page meanwhile; sync whatever is shown.
          busy = false;
          state.syncComposer?.();
        }
      }

      const composer = el("div", { class: "composer compose-pill" }, [files.tray, files.add, input, send]);
      setTimeout(fit, 0);
      sync();
      return deps.show("compose", head, hero, el("div", { class: "chat-dock compose-dock" }, [
        el("div", { class: "compose-meta" }, [model, thinking, task]),
        composer,
      ]));
    }

    return { render };
  };
})();
