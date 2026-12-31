// LAN WebUI rail: projects and recent conversations. A wide window keeps it
// beside the page like the Desktop sidebar; a phone opens it as a drawer from
// the bar's menu button. Plain DOM only: every value is set with textContent.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  /** A drawer is shorter than a docked rail, and its projects should stay in sight. */
  const RECENT_LIMIT = { docked: 10, drawer: 6 };
  /** Live updates arrive in bursts while a reply streams; reload at most this often. */
  const RELOAD_GAP = 1500;

  /**
   * deps: {
   *   t, temp, home, search, archived,
   *   load(): Promise<{ projects, sessions }>,
   *   go(hash), projectHash(id), sessionHash(id),
   *   onSignOut(opener), menu(kind, item, title, opener),
   *   device(): string, canManage(): boolean,
   *   notifications: { row: Element, refresh() },
   * }
   */
  window.createLanRail = (deps) => {
    const { t } = deps;
    const root = document.getElementById("rail");
    const app = document.getElementById("app");
    const wide = window.matchMedia("(min-width: 1024px)");
    let enabled = false;
    let open = false;
    let opener = null;
    let data = null;
    let stale = false;
    let current = "";
    let token = 0;
    let timer = null;
    let lastLoad = 0;

    /** A real link, so a modified or middle click still opens a new tab. */
    function link(hash, key, children, extra = "") {
      return el("a", {
        href: hash,
        class: extra ? `rail-item ${extra}` : "rail-item",
        "data-key": key,
        onclick: (event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          close(false);
          deps.go(hash);
        },
      }, children);
    }
    /** A secondary click opens the same labeled menu as a row's More button. */
    function withMenu(node, kind, item, title) {
      node.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        deps.menu(kind, item, title, node);
      });
      return node;
    }
    function lead(status) {
      const live = status === "running" || status === "waiting";
      return el("span", { class: "rail-lead" }, live ? [el("span", { class: `dot ${status}` }), el("span", { class: "sr-only", text: t(status) })] : []);
    }
    function sessionItem(session) {
      const title = session.title || t("untitled");
      const scope = session.projectId === null ? t("temporary") : session.projectLabel || "";
      const node = link(deps.sessionHash(session.id), `s:${session.id}`, [
        lead(session.status),
        el("span", { class: "rail-title", text: title }),
        scope ? el("span", { class: "rail-aside rail-scope", text: scope }) : null,
      ]);
      node.title = scope ? `${title} · ${scope}` : title;
      return el("li", {}, withMenu(node, "sessions", session, title));
    }
    function projectItem(project) {
      const node = link(deps.projectHash(project.id), `p:${project.id}`, [
        icon("folder", "sm"),
        el("span", { class: "rail-title", text: project.label }),
        project.pinned ? el("span", { class: "rail-aside" }, [icon("pin", "xs"), el("span", { class: "sr-only", text: t("pinned") })]) : null,
      ]);
      return el("li", {}, withMenu(node, "projects", project, project.label));
    }
    const group = (label, items) => el("section", { class: "rail-section" }, [
      el("h2", { class: "rail-label", text: label }),
      el("ul", { class: "rail-list" }, items),
    ]);

    const scroller = el("div", { class: "rail-scroll" });
    const device = el("span", { class: "rail-title" });
    // Its own page: Desktop's Settings, for a device with Full control.
    const settings = el("a", {
      href: "/settings.html#from-chat", target: "_blank", rel: "noopener", class: "rail-item rail-settings", hidden: true,
      "aria-label": t("settingsTab"), onclick: () => close(),
    }, [
      icon("settings", "sm"), el("span", { class: "rail-title", text: t("settings") }),
    ]);
    const scrim = el("div", { class: "rail-scrim", "aria-hidden": "true", onclick: () => close() });
    root.setAttribute("aria-label", t("navigation"));
    root.replaceChildren(
      el("div", { class: "rail-head" }, [
        link(deps.home, "home", el("span", { class: "rail-brand", text: t("appTitle") }), "rail-home"),
        el("button", {
          type: "button", class: "icon-btn rail-new", "aria-label": t("newSession"),
          onclick: () => {
            close(false);
            deps.go(deps.home);
          },
        }, icon("newChat")),
      ]),
      el("div", { class: "rail-tools" }, link(deps.search, "search", [icon("search", "sm"), el("span", { class: "rail-title", text: t("search") })])),
      scroller,
      el("div", { class: "rail-foot" }, [
        link(deps.archived, "archived", [icon("archive", "sm"), el("span", { class: "rail-title", text: t("archivedView") })]),
        deps.notifications.row,
        settings,
        el("div", { class: "rail-device" }, [
          icon("pair", "sm"),
          device,
          el("button", {
            type: "button", class: "icon-btn rail-signout", "aria-label": t("signOut"), "aria-haspopup": "dialog",
            onclick: (event) => deps.onSignOut(event.currentTarget),
          }, icon("logout", "sm")),
        ]),
      ]),
    );
    root.after(scrim);

    const visible = () => enabled && (wide.matches || open);

    function paint() {
      device.textContent = deps.device();
      settings.hidden = !deps.canManage();
      if (data) {
        // Running work always stays listed; otherwise a short recent list.
        const running = data.sessions.filter((item) => item.status === "running").length;
        const recent = data.sessions.slice(0, Math.max(wide.matches ? RECENT_LIMIT.docked : RECENT_LIMIT.drawer, running));
        const top = scroller.scrollTop;
        const focused = scroller.contains(document.activeElement) ? document.activeElement.dataset.key : "";
        scroller.replaceChildren(...[
          recent.length ? group(t("recent"), recent.map(sessionItem)) : null,
          group(t("projects"), [
            el("li", {}, link(deps.projectHash(deps.temp), `p:${deps.temp}`, [icon("temporary", "sm"), el("span", { class: "rail-title", text: t("temporary") })])),
            ...data.projects.map(projectItem),
          ]),
        ].filter(Boolean));
        scroller.scrollTop = top;
        if (focused) scroller.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
      } else if (!scroller.children.length) {
        scroller.replaceChildren(el("div", { class: "rail-loading", role: "status", "aria-label": t("loading") },
          Array.from({ length: 6 }, () => el("span", { class: "skeleton" }))));
      }
      for (const node of root.querySelectorAll("a.rail-item")) {
        if (node.getAttribute("href") === current) node.setAttribute("aria-current", "page");
        else node.removeAttribute("aria-current");
      }
    }

    async function load() {
      timer = null;
      lastLoad = Date.now();
      stale = false;
      const mine = ++token;
      try {
        const next = await deps.load();
        if (mine !== token || !enabled) return;
        data = next;
        if (visible()) paint();
      } catch {
        // The page reports the same failure (or returns to pairing on 401); the
        // rail keeps its last list. The first load runs before the connection is
        // up, so the change that follows must not wait out the gap.
        if (mine === token) lastLoad = 0;
      }
    }

    /** Coalesce change bursts into one reload; a closed drawer reloads when it opens. */
    function refresh() {
      if (!enabled) return;
      if (!visible()) {
        stale = true;
        return;
      }
      if (timer) return;
      timer = setTimeout(load, Math.max(0, lastLoad + RELOAD_GAP - Date.now()));
    }

    /** Layout follows the window: a fixed rail when wide, a modal drawer otherwise. */
    function sync() {
      const docked = enabled && wide.matches;
      if (docked) open = false;
      const drawer = enabled && !docked;
      root.hidden = !enabled;
      root.inert = drawer && !open;
      app.inert = drawer && open;
      if (drawer && open) {
        root.setAttribute("role", "dialog");
        root.setAttribute("aria-modal", "true");
      } else {
        root.removeAttribute("role");
        root.removeAttribute("aria-modal");
      }
      const html = document.documentElement;
      html.classList.toggle("has-rail", docked);
      html.classList.toggle("rail-open", drawer && open);
      for (const button of document.querySelectorAll("[aria-controls='rail']")) button.setAttribute("aria-expanded", String(drawer && open));
      if (!visible()) return;
      paint();
      if (!data || stale) {
        clearTimeout(timer);
        timer = null;
        void load();
      }
    }
    wide.addEventListener("change", sync);

    /** Close the drawer; focus returns to the menu button unless the page is changing. */
    function close(restoreFocus = true) {
      if (!open) return;
      open = false;
      sync();
      // A live refresh may have rebuilt the bar while the drawer was open.
      const target = opener?.isConnected ? opener : document.querySelector("[aria-controls='rail']");
      if (restoreFocus) target?.focus({ preventScroll: true });
      opener = null;
    }
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && open && !document.querySelector("dialog[open]") && document.getElementById("sheet").hidden) close();
    });

    return {
      enable() {
        enabled = true;
        sync();
      },
      disable() {
        enabled = false;
        open = false;
        opener = null;
        data = null;
        stale = false;
        token += 1;
        clearTimeout(timer);
        timer = null;
        current = "";
        scroller.replaceChildren();
        sync();
      },
      refresh,
      isOpen: () => open,
      open(button) {
        if (!enabled || wide.matches || open) return;
        open = true;
        opener = button ?? null;
        sync();
        (root.querySelector("a.rail-item[aria-current='page']") ?? root.querySelector(".rail-new"))?.focus({ preventScroll: true });
      },
      close,
      /** Highlight the open page; a conversation the rail does not list yet triggers a reload. */
      mark(hash) {
        if (hash === current) return;
        current = hash;
        if (/^#\/s\//.test(hash) && data && !data.sessions.some((item) => deps.sessionHash(item.id) === hash)) stale = true;
        if (!visible()) return;
        paint();
        if (stale) refresh();
      },
    };
  };
})();
