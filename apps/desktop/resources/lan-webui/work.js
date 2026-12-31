// What runs for a conversation beside its reply: subagents and commands left
// in the background, with their output and a way to stop them. Plain DOM only.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  const POLL = 2000;
  const MAX_OUTPUT = 20_000;

  /** deps: { t, call(operation, params), errorText(error), notify, online(), supports(operation) } */
  window.createLanWork = ({ t, call, errorText, notify, online, supports }) => {
    let sessionId = null;
    let timer = null;
    let round = 0;
    const open = new Set();
    const outputs = new Map();
    const stopping = new Set();

    const list = el("div", { class: "work-list" });
    const { panel, open: present, close } = window.createLanPagePanel({ el, id: "work", label: t("work") }, () => {
      round += 1;
      clearTimeout(timer);
      sessionId = null;
      for (const kept of [open, outputs, stopping]) kept.clear();
      list.replaceChildren();
    });
    panel.append(el("div", { class: "page-bar" }, [
      el("button", { type: "button", class: "icon-btn", "aria-label": t("workClose"), onclick: () => close() }, icon("close")),
      el("h2", { class: "page-title", text: t("work") }),
    ]), list);
    const say = (text) => list.replaceChildren(el("div", { class: "work-note", role: "status" }, el("p", { text })));

    function duration(ms) {
      const seconds = Math.max(0, Math.round(ms / 1000));
      const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
      return (parts[0] ? parts : parts.slice(1)).map((part, index) => (index ? String(part).padStart(2, "0") : part)).join(":");
    }
    function item({ id, name, state, meta, body, stop }) {
      const running = state === "running";
      const node = el("details", { class: "work-item", open: open.has(id) }, [
        el("summary", { id: `work-${id}` }, [
          el("span", { class: running ? "dot running" : ["failed", "timed_out"].includes(state) ? "dot failed" : "dot" }),
          el("span", { class: "work-text" }, [
            el("span", { class: "work-name", dir: "auto", text: name }),
            el("span", { class: "work-meta", text: [t(`work_${state}`), ...meta].filter(Boolean).join(" · ") }),
          ]),
          icon("chevron", "sm"),
        ]),
        body(),
        running && stop ? el("button", {
          id: `work-stop-${id}`, type: "button", class: "secondary", text: t("workStop"), disabled: stopping.has(id),
          onclick: async () => {
            stopping.add(id);
            try {
              await stop();
            } catch (error) {
              notify(errorText(error));
            }
            stopping.delete(id);
            void look();
          },
        }) : null,
      ]);
      node.addEventListener("toggle", () => {
        if (node.open === open.has(id)) return;
        if (node.open) open.add(id);
        else open.delete(id);
        void look();
      });
      return node;
    }

    async function look() {
      clearTimeout(timer);
      if (!sessionId) return;
      const id = sessionId;
      const mine = ++round;
      const later = () => { timer = setTimeout(() => void look(), POLL); };
      if (document.hidden || !online()) return later();
      try {
        const [{ tasks }, { subagents }] = await Promise.all([call("backgroundTask/list", {}), call("subagentRun/list", { sessionId: id })]);
        const own = tasks.filter((task) => task.sessionId === id);
        await Promise.all(own.filter((task) => open.has(task.id)).map(async (task) => {
          const { stdout, stderr } = await call("backgroundTask/output", { id: task.id });
          outputs.set(task.id, [stdout, stderr].filter(Boolean).join("\n").slice(-MAX_OUTPUT));
        }));
        if (mine !== round) return;
        const rows = [
          ...subagents.map((agent) => item({
            id: agent.delegationId, name: agent.agentName, state: agent.status,
            meta: [t("workSteps", { count: agent.toolCalls }), agent.status === "running" ? agent.activeTool : agent.error, duration((agent.completedAt ?? Date.now()) - agent.startedAt)],
            body: () => el("pre", { class: "work-output", text: agent.report || agent.error || agent.phase || t("workNoOutput") }),
            stop: supports("subagentRun/stop") ? () => call("subagentRun/stop", { sessionId: id, delegationIds: [agent.delegationId] }) : null,
          })),
          ...own.map((task) => item({
            id: task.id, name: task.command, state: task.state,
            meta: [task.exitCode === undefined ? "" : t("workExit", { code: task.exitCode }), duration(task.elapsedMs)],
            body: () => el("pre", { class: "work-output", text: outputs.get(task.id) || t(open.has(task.id) && !outputs.has(task.id) ? "loading" : "workNoOutput") }),
            stop: supports("backgroundTask/stop") ? () => call("backgroundTask/stop", { id: task.id }) : null,
          })),
        ];
        // A refresh keeps the focused control and the place in the list.
        const focused = panel.contains(document.activeElement) ? document.activeElement.id : "";
        const { scrollTop } = list;
        if (rows.length) list.replaceChildren(...rows);
        else say(t("workNone"));
        list.scrollTop = scrollTop;
        for (const output of list.querySelectorAll(".work-output")) output.scrollTop = output.scrollHeight;
        if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
      } catch (error) {
        if (mine !== round) return;
        say(errorText(error));
      }
      later();
    }
    document.addEventListener("visibilitychange", () => { if (sessionId && !document.hidden) void look(); });

    return {
      close,
      open(id, opener) {
        sessionId = id;
        say(t("loading"));
        present(opener);
        void look();
      },
    };
  };
})();
