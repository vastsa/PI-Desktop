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
   *   t, state, temp, call, loadAll, show, fail, newKey, presentSheet, closeSheet,
   *   menuButton(), openDraft(projectId), enter(sessionId, "send" | "model" | "thinking" | "task"),
   *   attachmentDraft, limits,
   * }
   */
  window.createLanCompose = (deps) => {
    const { t, state, temp } = deps;
    let busy = null;
    /** A retried create reuses its key, so one draft never makes two conversations. */
    let pendingCreate = null;

    const usable = (projects, id) => id === temp || projects.some((project) => project.id === id);
    /** Explicit route first, then the last choice, then the most recent project. */
    function projectFor(projects, routeProject) {
      for (const id of [routeProject, state.composeProject]) if (id && usable(projects, id)) return id;
      return projects[0]?.id ?? temp;
    }
    function greeting({ projectId, label, projects, editable = true }) {
      const temporary = projectId === temp;
      const [before, after] = t(temporary ? "composeGreetingTemporary" : "composeGreetingProject", { project: "\n" }).split("\n");
      const name = temporary ? t("temporaryScope") : label;
      if (!editable) return [before, name, after];
      const trigger = el("button", {
        id: "compose-project", type: "button", class: "compose-scope", title: temporary ? t("temporary") : label,
        "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": "sheet",
        "aria-label": t("chooseProject", { name: temporary ? t("temporary") : label }),
        onclick: () => void chooseProject(trigger, projectId, projects),
      }, el("span", { text: name }));
      return [el("span", { text: before }), trigger, el("span", { text: after })];
    }

    async function chooseProject(opener, projectId, projects) {
      const route = state.route;
      const hint = t("searchProjects");
      const list = el("div", { id: "project-options", class: "sheet-actions project-options", role: "listbox", "aria-label": t("switchProject") });
      const search = el("input", {
        type: "search", role: "combobox", placeholder: hint, "aria-label": hint, "aria-controls": list.id,
        "aria-expanded": "true", "aria-autocomplete": "list", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
      });
      const status = el("div", { class: "project-status", role: "status", text: t("loading") });
      const cancel = el("button", { type: "button", class: "cancel", text: t("cancel"), onclick: () => deps.closeSheet() });
      const field = el("div", { class: "search project-search" }, [icon("search", "sm"), search]);
      const anchored = deps.presentSheet(t("switchProject"), [field, list, status, cancel], opener, opener);
      if (!anchored) deps.trackPicker();
      (anchored ? search : cancel).focus({ preventScroll: true });

      const current = () => state.route === route && list.isConnected && !list.closest("[hidden]");
      const select = (id) => {
        if (!current()) return;
        deps.closeSheet(id === projectId, () => {
          if (id !== projectId && state.me && state.route === route) deps.openDraft(id);
        });
      };
      let active;
      function highlight(option, scroll = true) {
        active?.classList.remove("highlight");
        active = option;
        if (!active) return search.removeAttribute("aria-activedescendant");
        active.classList.add("highlight");
        search.setAttribute("aria-activedescendant", active.id);
        if (scroll) active.scrollIntoView({ block: "nearest" });
      }
      search.addEventListener("keydown", (event) => {
        if (!active || event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          active.click();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          highlight(event.key === "ArrowDown"
            ? active.nextElementSibling || list.firstElementChild
            : active.previousElementSibling || list.lastElementChild);
        }
      });
      try {
        projects ??= await deps.loadAll("project/catalog");
      } catch (error) {
        if (!current()) return;
        deps.closeSheet();
        deps.fail(error);
        return;
      }
      if (!current()) return;
      const choices = [{ id: temp, label: t("temporary") }, ...projects];
      const filter = () => {
        const query = search.value.trim().toLocaleLowerCase();
        const matches = choices.filter(({ label }) => label.toLocaleLowerCase().includes(query));
        list.replaceChildren(...matches.map(({ id, label }, index) => {
          const selected = id === projectId;
          return el("button", {
            type: "button", role: "option", id: `project-option-${index}`, tabindex: "-1", title: label,
            "aria-selected": String(selected), onclick: () => select(id),
            onmouseenter: (event) => highlight(event.currentTarget, false),
          }, [icon(id === temp ? "temporary" : "folder"), el("span", { class: "sheet-label", text: label }), selected ? icon("check", "sm") : null]);
        }));
        status.hidden = matches.length > 0;
        status.textContent = status.hidden ? "" : t("noMatches");
        highlight(list.querySelector('[aria-selected="true"]') ?? list.firstElementChild);
      };
      search.addEventListener("input", filter);
      filter();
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

      const head = el("header", { class: "header compose-bar" }, [
        deps.menuButton(),
        el("span", { class: "compose-brand", text: t("appTitle") }),
        el("span", { class: "header-spacer" }),
      ]);
      const hero = el("section", { class: "compose-hero" }, [
        el("span", { class: "mascot", "aria-hidden": "true" }),
        el("h1", { id: "view-title", tabindex: "-1", class: "compose-greeting" }, greeting({ projectId, label, projects })),
      ]);

      const input = el("textarea", {
        id: "compose-input", rows: "1", "aria-label": t("composer"), placeholder: t("composePlaceholder"),
        enterkeyhint: window.LanKit.enterHint(), autocapitalize: "sentences",
      });
      input.value = draftText();
      const files = deps.attachmentDraft.controls(DRAFT, deps.limits, () => state.route === route && state.online && !busy);
      const model = el("button", {
        id: "compose-model", type: "button", class: "model-trigger", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("selectModel"), onclick: () => void start("model"),
      }, [...window.LanKit.modelLabel(t), icon("chevron", "xs")]);
      // Levels depend on the model the conversation will run, so choose them there.
      const thinking = el("button", {
        id: "compose-thinking", type: "button", class: "model-trigger thinking-trigger unset", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("selectThinking"), onclick: () => void start("thinking"),
      }, [icon("bulb", "xs"), el("span", { class: "full-label", text: t("selectThinking") }),
        el("span", { class: "compact-label", text: t("thinkingShort") }), icon("chevron", "xs")]);
      const task = state.link?.supports("task/enterPlan") ? el("button", {
        id: "compose-task", type: "button", class: "model-trigger task-trigger unset", "aria-haspopup": "dialog", "data-mutation": "",
        "aria-label": t("task"), onclick: () => void start("task"),
      }, [icon("target", "xs"), el("span", { text: t("task") }), icon("chevron", "xs")]) : null;
      const send = el("button", {
        id: "compose-send", type: "button", class: "primary send", "aria-label": t("send"), "data-mutation": "",
        onclick: () => void start("send"),
      }, icon("send"));
      const sync = () => {
        input.readOnly = busy === "send";
        send.disabled = Boolean(busy) || !ready() || !state.online;
        model.disabled = Boolean(busy) || !state.online;
        thinking.disabled = model.disabled;
        if (task) task.disabled = model.disabled;
        files.sync(!state.online || Boolean(busy), Boolean(busy));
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
        const submitted = action === "send" ? draftText() : null;
        busy = action;
        state.syncComposer?.();
        try {
          const sessionId = await create(projectId);
          // Leaving the page keeps the draft here; the next attempt reuses the
          // same empty conversation through the same create key.
          if (!state.me || state.route !== route) return;
          pendingCreate = null;
          const text = submitted ?? draftText();
          if (text) state.drafts.set(sessionId, text);
          state.drafts.delete(DRAFT);
          deps.attachmentDraft.set(sessionId, deps.attachmentDraft.list(DRAFT));
          deps.attachmentDraft.set(DRAFT, []);
          deps.enter(sessionId, action);
        } catch (error) {
          if (state.route === route) deps.fail(error);
        } finally {
          // A live refresh may have rebuilt the page meanwhile; sync whatever is shown.
          busy = null;
          state.syncComposer?.();
        }
      }

      // The same card a conversation has, so nothing moves when this one becomes one.
      const composer = el("div", { class: "composer has-model-picker" }, [
        files.tray, input,
        el("div", { class: "composer-pickers" }, [model, thinking, task]),
        el("div", { class: "actions" }, [files.add, send]),
      ]);
      setTimeout(fit, 0);
      sync();
      return deps.show("compose", head, hero, el("div", { class: "chat-dock compose-dock" }, composer));
    }

    return { render, greeting };
  };
})();
