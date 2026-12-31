// LAN WebUI session context card: the checkout branch, the files this session
// changed and the live checklist, read only while the card is open. It hangs
// from the conversation bar: a full-width drop-down on phones and a compact
// floating card on tablets and large screens. Plain DOM only: every value is
// set with textContent, never innerHTML.
"use strict";

(() => {
  const PREVIEW_FILES = 3;
  /** Context refreshes arrive in bursts while a reply streams; read at most this often. */
  const REFRESH_GAP = 1200;
  const STATUS_KEY = {
    pending: "contextStatusPending",
    in_progress: "contextStatusInProgress",
    completed: "contextStatusCompleted",
    cancelled: "contextStatusCancelled",
  };
  const TODO_STATUSES = new Set(Object.keys(STATUS_KEY));

  /**
   * deps: { t, el, icon, call }
   */
  window.createLanContextCard = (deps) => {
    const { t, el, icon, call, review } = deps;

    const title = el("h2", { id: "context-title", class: "context-title", text: t("contextTitle") });
    const branch = el("span", { id: "context-branch", class: "context-branch", hidden: true });
    const closeButton = el("button", {
      type: "button", class: "icon-btn context-close", "aria-label": t("contextClose"), onclick: () => close(true),
    }, icon("chevronUp", "sm"));
    const head = el("header", { class: "context-head" }, [
      el("div", { class: "context-heading" }, [title, branch]),
      closeButton,
    ]);
    const body = el("div", { id: "context-body", class: "context-body" });
    const panel = el("section", {
      id: "session-context", class: "context-panel", role: "dialog", "aria-labelledby": "context-title",
      tabindex: "-1", hidden: true,
    }, [head, body]);
    document.body.append(panel);

    let open = false;
    let sessionId = null;
    let opener = null;
    let data = null;
    /** idle | loading | ready | error; the data, when present, stays readable. */
    let phase = "idle";
    let failed = false;
    let showAllChanges = false;
    let expanded = { todos: true, changes: true };
    let request = 0;
    let refreshTimer = null;

    function retryButton() {
      return el("button", {
        type: "button", id: "context-retry", class: "link context-retry", text: t("retry"),
        onclick: () => void load(),
      });
    }

    function updateHead() {
      const label = data?.branch || (data?.detached ? t("contextDetached") : "");
      branch.hidden = !label;
      if (!label) {
        branch.replaceChildren();
        return;
      }
      branch.title = `${t("contextBranch")}: ${label}`;
      branch.replaceChildren(icon("branch", "xs"), el("span", { dir: "auto", text: label }));
    }

    function groupHead({ id, expanded: isExpanded, iconName, label, aside }) {
      const toggle = el("button", {
        id, type: "button", class: "context-disclosure", "aria-expanded": String(isExpanded), "aria-controls": `${id}-body`,
      }, [
        icon("chevron", "xs"),
        el("span", { class: "context-group-icon" }, icon(iconName, "xs")),
        el("span", { class: "context-group-title", text: label }),
      ]);
      const key = id === "context-todos-toggle" ? "todos" : "changes";
      toggle.addEventListener("click", () => {
        expanded = { ...expanded, [key]: !expanded[key] };
        render();
      });
      return el("header", { class: "context-group-head" }, [el("h3", { class: "context-group-heading" }, toggle), aside]);
    }

    function todosGroup(todos) {
      const progressLabel = t("contextTodoProgress", { done: todos.done, total: todos.total });
      const ratio = todos.total > 0 ? Math.min(100, Math.round((todos.done / todos.total) * 100)) : 0;
      const fill = el("span", { class: "context-progress-fill" });
      fill.style.width = `${ratio}%`;
      const rows = todos.items.map((item, index) => {
        const status = TODO_STATUSES.has(item.status) ? item.status : "pending";
        const statusLabel = t(STATUS_KEY[status]);
        const last = index === todos.items.length - 1;
        const node = el("span", { class: `context-todo-node is-${status}` }, status === "completed"
          ? icon("check", "xs")
          : status === "cancelled" ? el("span", { class: "context-todo-dash", text: "−" }) : null);
        return el("li", { class: `context-todo is-${status}` }, [
          el("span", { class: "context-todo-rail", "aria-hidden": "true" }, [node, last ? null : el("span", { class: "context-todo-line" })]),
          el("span", { class: "context-todo-text", dir: "auto", title: item.content, text: item.content }),
          el("span", { class: "sr-only", text: statusLabel }),
        ]);
      });
      const groupId = "context-todos-toggle";
      const content = el("div", { id: `${groupId}-body`, class: "context-group-body", hidden: !expanded.todos }, [
        el("div", {
          class: "context-progress", role: "progressbar", "aria-valuenow": String(todos.done),
          "aria-valuemin": "0", "aria-valuemax": String(todos.total), "aria-label": progressLabel,
        }, fill),
        el("ul", { class: "context-todos" }, rows),
      ]);
      return el("section", { class: "context-group", "aria-labelledby": groupId }, [
        groupHead({
          id: groupId, expanded: expanded.todos, iconName: "context", label: t("contextTodo"),
          aside: el("span", { class: "context-count", "aria-label": progressLabel, text: `${todos.done}/${todos.total}` }),
        }),
        content,
      ]);
    }

    function changesGroup(changes) {
      const groupId = "context-changes-toggle";
      const hasMore = changes.files.length > PREVIEW_FILES || changes.total > changes.files.length;
      const rows = showAllChanges ? changes.files : changes.files.slice(0, PREVIEW_FILES);
      const contentId = `${groupId}-body`;
      const more = hasMore ? el("button", {
        type: "button", id: "context-changes-all", class: "context-more",
        "aria-expanded": String(showAllChanges), "aria-controls": contentId,
        text: showAllChanges ? t("contextShowLess") : t("contextAll", { count: changes.total }),
        onclick: () => {
          showAllChanges = !showAllChanges;
          render();
        },
      }) : null;
      // The root tells files apart only when the conversation touched several.
      const manyRoots = new Set(changes.files.map((file) => file.root)).size > 1;
      const list = el("ul", { id: "context-changes", class: "context-changes-list" }, rows.map((file) => {
        const segments = file.path.split("/");
        const name = segments.pop() || file.path;
        const dir = segments.join("/");
        const root = manyRoots ? file.root : null;
        const meta = [
          dir ? el("span", { class: "context-change-dir", dir: "auto", text: dir }) : null,
          dir && root ? el("span", { class: "context-change-sep", text: "·" }) : null,
          root ? el("span", { class: "context-change-root", dir: "auto", text: root }) : null,
        ].filter(Boolean);
        return el("li", { class: "context-change", title: [file.root, file.path].filter(Boolean).join(" · ") }, [
          el("span", { class: "context-change-text" }, [
            el("span", { class: "context-change-name", dir: "auto", text: name }),
            meta.length ? el("span", { class: "context-change-meta" }, meta) : null,
          ]),
          el("span", {
            class: "context-change-counts", "aria-label": t("contextChangeCounts", { additions: file.additions, deletions: file.deletions }),
          }, [
            file.additions ? el("span", { class: "diff-add", text: `+${file.additions}` }) : null,
            file.deletions ? el("span", { class: "diff-del", text: `−${file.deletions}` }) : null,
          ]),
        ]);
      }));
      const partial = showAllChanges && changes.total > changes.files.length
        ? el("p", { class: "context-note context-partial", text: t("contextPartial") })
        : null;
      return el("section", { class: "context-group", "aria-labelledby": groupId }, [
        groupHead({ id: groupId, expanded: expanded.changes, iconName: "diff", label: t("contextChanges"), aside: more }),
        el("div", { id: contentId, class: "context-group-body", hidden: !expanded.changes }, [list, partial, review ? el("button", {
          id: "context-review", type: "button", class: "context-more", text: t("changesOpen"),
          onclick: () => {
            const id = sessionId;
            close(false);
            review(id, () => document.getElementById("context-toggle"));
          },
        }) : null]),
      ]);
    }

    function render() {
      const activeId = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.id : "";
      updateHead();
      if (phase === "error" && !data) {
        body.replaceChildren(el("div", { class: "context-note context-error", role: "alert" }, [
          el("span", { text: t("contextError") }), retryButton(),
        ]));
      } else if (!data) {
        body.replaceChildren(phase === "loading"
          ? el("p", { class: "context-note context-loading", role: "status", text: t("contextLoading") })
          : el("span", { hidden: true }));
      } else {
        const nodes = [];
        if (data.todos?.items.length) nodes.push(todosGroup(data.todos));
        if (data.changes.files.length) nodes.push(changesGroup(data.changes));
        const hasBranch = Boolean(data.branch || data.detached);
        const degraded = Boolean(data.failed || failed);
        if (!nodes.length && !hasBranch && !degraded) {
          nodes.push(el("p", { class: "context-note", role: "status", text: t("contextEmpty") }));
        }
        if (degraded) {
          nodes.push(el("div", { class: "context-note context-failed", role: "status" }, [
            el("span", { text: t("contextError") }), retryButton(),
          ]));
        }
        body.replaceChildren(...nodes);
      }
      if (activeId) document.getElementById(activeId)?.focus({ preventScroll: true });
    }

    // The page owns the payload shape; ignore values an older build might omit.
    function normalize(value) {
      const source = value && typeof value === "object" ? value : {};
      const changes = source.changes && typeof source.changes === "object" ? source.changes : {};
      const files = (Array.isArray(changes.files) ? changes.files : []).flatMap((file) => {
        if (!file || typeof file.path !== "string" || !file.path) return [];
        const additions = Number.isFinite(file.additions) ? Math.max(0, Math.floor(file.additions)) : 0;
        const deletions = Number.isFinite(file.deletions) ? Math.max(0, Math.floor(file.deletions)) : 0;
        return [{
          path: file.path,
          ...(typeof file.root === "string" && file.root ? { root: file.root } : {}),
          additions,
          deletions,
        }];
      });
      const todos = source.todos && typeof source.todos === "object" ? source.todos : null;
      const items = (todos && Array.isArray(todos.items) ? todos.items : []).flatMap((item) => {
        if (!item || typeof item.content !== "string" || !item.content) return [];
        return [{ content: item.content, status: TODO_STATUSES.has(item.status) ? item.status : "pending" }];
      });
      const done = items.filter((item) => item.status === "completed").length;
      const total = Math.max(0, items.length - items.filter((item) => item.status === "cancelled").length);
      return {
        branch: typeof source.branch === "string" && source.branch ? source.branch : null,
        detached: source.detached === true,
        failed: source.failed === true,
        changes: { total: Math.max(files.length, Number.isFinite(changes.total) ? Math.floor(changes.total) : 0), files },
        todos: items.length ? { items, done, total } : null,
      };
    }

    async function load({ silent = false } = {}) {
      if (!open || !sessionId) return;
      const id = sessionId;
      const serial = ++request;
      if (!silent || !data) {
        phase = "loading";
        render();
      }
      try {
        const value = await call("session/context", { sessionId: id });
        if (serial !== request || !open || sessionId !== id) return;
        data = normalize(value);
        failed = false;
        phase = "ready";
      } catch {
        if (serial !== request || !open || sessionId !== id) return;
        if (data) {
          failed = true;
          phase = "ready";
        } else {
          phase = "error";
        }
      }
      render();
    }

    function place() {
      const header = document.querySelector(".header");
      const rect = header?.getBoundingClientRect();
      panel.style.setProperty("--context-top", `${Math.max(8, Math.round((rect ? rect.bottom : 52) + 6))}px`);
      let right = 8;
      if (window.innerWidth >= 768 && header) {
        const actions = [...header.children].filter((child) => child.classList?.contains("icon-btn"));
        const anchor = actions.at(-1) ?? header;
        right = Math.max(12, Math.round(window.innerWidth - anchor.getBoundingClientRect().right));
      }
      panel.style.setProperty("--context-right", `${right}px`);
    }

    function syncToggle() {
      document.getElementById("context-toggle")?.setAttribute("aria-expanded", String(open));
    }

    function scheduleRefresh() {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (open) void load({ silent: true });
      }, REFRESH_GAP);
    }

    function openCard(id, trigger) {
      sessionId = id;
      opener = trigger || null;
      open = true;
      data = null;
      failed = false;
      phase = "loading";
      showAllChanges = false;
      expanded = { todos: true, changes: true };
      request += 1;
      updateHead();
      place();
      panel.hidden = false;
      syncToggle();
      panel.focus({ preventScroll: true });
      void load();
    }

    function close(restoreFocus = true) {
      if (!open) return;
      const target = opener && opener.isConnected ? opener : document.getElementById("context-toggle");
      open = false;
      sessionId = null;
      opener = null;
      data = null;
      phase = "idle";
      failed = false;
      request += 1;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      panel.hidden = true;
      syncToggle();
      if (restoreFocus) target?.focus({ preventScroll: true });
    }

    function button(id) {
      return el("button", {
        id: "context-toggle", type: "button", class: "icon-btn context-toggle",
        "aria-label": t("contextTitle"), "aria-haspopup": "dialog",
        "aria-expanded": String(open && sessionId === id), "aria-controls": "session-context",
        onclick: (event) => {
          if (open && sessionId === id) close(true);
          else openCard(id, event.currentTarget);
        },
      }, icon("context"));
    }

    document.addEventListener("pointerdown", (event) => {
      if (!open || !(event.target instanceof Element)) return;
      if (panel.contains(event.target) || event.target.closest("#context-toggle")) return;
      // Restore the toggle; a click on a focusable target still takes focus next.
      close(true);
    }, true);
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !open) return;
      event.preventDefault();
      close(true);
    });
    window.addEventListener("resize", () => {
      if (open) place();
    }, { passive: true });

    return {
      button,
      /** The chat page rendered again: keep an open card anchored and fresh. */
      chatRendered(id) {
        if (!open) return;
        if (sessionId !== id) {
          close(false);
          return;
        }
        place();
        scheduleRefresh();
      },
      close,
    };
  };
})();
