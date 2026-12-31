// What the next message starts: an ordinary reply, a Plan to approve first, or
// a Goal the agent keeps working on. Nothing changes until the message is sent.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  const TASKS = ["none", "plan", "goal"];

  /** deps: { t, call(operation, params), openSheet, changed(), supports(operation) } */
  window.createLanTaskPicker = ({ t, call, openSheet, changed, supports }) => {
    const chosen = new Map();
    const current = (sessionId) => chosen.get(sessionId) ?? "none";
    return {
      current,
      placeholder: (sessionId) => (current(sessionId) === "none" ? null : t(`task_${current(sessionId)}_hint`)),
      /** Only a conversation without a task of its own can start one. */
      trigger(sessionId, session) {
        if ((session.mode && session.mode !== "ptc") || !supports("task/enterPlan")) {
          chosen.delete(sessionId);
          return null;
        }
        const task = current(sessionId);
        return el("button", {
          id: "task-trigger", type: "button", class: `model-trigger task-trigger${task === "none" ? " unset" : ""}`, "aria-haspopup": "dialog",
          "aria-label": t("selectTask", { name: t(`task_${task}`) }),
          onclick: (event) => openSheet(t("task"), TASKS.map((value) => ({
            icon: value === task ? "check" : "blank", label: t(`task_${value}`), current: value === task,
            run: () => {
              if (value === "none") chosen.delete(sessionId);
              else chosen.set(sessionId, value);
              changed();
            },
          })), event.currentTarget),
        }, [icon("target", "xs"), el("span", { text: task === "none" ? t("task") : t(`mode_${task}`) }), icon("chevron", "xs")]);
      },
      /** Before the send: what goes along with it. A Plan is entered first, as on Desktop. */
      async begin(sessionId) {
        const task = current(sessionId);
        if (task === "plan") {
          await call("task/enterPlan", { sessionId });
          // The conversation is planning from here on, even if the send fails.
          chosen.delete(sessionId);
        }
        return task === "goal" ? { startGoal: true } : {};
      },
      sent: (sessionId) => chosen.delete(sessionId),
    };
  };
})();
