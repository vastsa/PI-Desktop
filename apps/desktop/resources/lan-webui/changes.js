// The files a conversation changed, one exchange at a time, with every line
// added or removed. A change can be taken back. Plain DOM only.
"use strict";

(() => {
  const { el, icon } = window.LanKit;

  /** deps: { t, call(operation, params), errorText(error), notify, supports(operation) } */
  window.createLanChanges = ({ t, call, errorText, notify, supports }) => {
    let sessionId = null;
    /** Rises whenever another list is asked for, so a late reply cannot replace it. */
    let round = 0;

    const select = el("select", { id: "changes-turns", "aria-label": t("changesTurns"), hidden: true, onchange: () => void load(select.value) });
    const list = el("div", { class: "work-list" });
    const { panel, open: present, close } = window.createLanPagePanel({ el, id: "changes", label: t("changes") }, () => {
      round += 1;
      sessionId = null;
      list.replaceChildren();
    });
    panel.append(
      el("div", { class: "page-bar" }, [
        el("button", { type: "button", class: "icon-btn", "aria-label": t("changesClose"), onclick: () => close() }, icon("close")),
        el("h2", { class: "page-title", text: t("changes") }),
      ]),
      select, list,
    );
    const say = (text, retry) => list.replaceChildren(el("div", { class: "work-note", role: "status" }, [
      el("p", { text }), retry ? el("button", { type: "button", class: "secondary", text: t("retry"), onclick: retry }) : null,
    ]));

    function revertButton(change, turnId) {
      let sure = false;
      const button = el("button", { type: "button", class: "secondary change-revert", text: t("changeRevert") });
      button.addEventListener("click", async () => {
        if (!sure) {
          sure = true;
          button.textContent = t("changeRevertConfirm");
          button.classList.add("danger");
          return;
        }
        button.disabled = true;
        const id = sessionId;
        try {
          const { status } = await call("workspace/reviewRollback", { sessionId: id, snapshotId: change.snapshotId });
          notify(t(`changeRevert_${status}`));
        } catch (error) {
          notify(errorText(error));
        }
        if (sessionId === id) void load(turnId);
      });
      return button;
    }

    function row(change, turnId) {
      const undone = change.state === "rolledBack";
      const name = change.path.split(/[\\/]/).pop();
      const folder = change.path.slice(0, -name.length).replace(/[\\/]$/, "");
      const note = change.binary ? t("changeBinary") : !change.hunks?.length ? t("changeNoText") : change.truncated ? t("changeCut") : "";
      return el("details", { class: undone ? "work-item undone" : "work-item" }, [
        el("summary", {}, [
          el("span", { class: "work-text" }, [
            el("span", { class: "work-name", dir: "auto", text: name }),
            el("span", { class: "work-meta", dir: "auto", text: [undone ? t("changeUndone") : "", folder].filter(Boolean).join(" · ") }),
          ]),
          el("span", { class: "context-change-counts", "aria-label": t("contextChangeCounts", change) }, [
            el("span", { class: "diff-add", text: `+${change.additions}` }), el("span", { class: "diff-del", text: `−${change.deletions}` }),
          ]),
          icon("chevron", "sm"),
        ]),
        el("div", { class: "diff", tabindex: "0", role: "group", "aria-label": name }, (change.hunks ?? []).flatMap(({ header, lines }) => [
          el("div", { class: "diff-line hunk", text: header }),
          ...lines.map(({ type, text }) => el("div", { class: `diff-line ${type}`, text: `${type === "add" ? "+" : type === "del" ? "−" : " "} ${text}` })),
        ])),
        note ? el("p", { class: "work-meta", text: note }) : null,
        !undone && change.reversible && supports("workspace/reviewRollback") ? revertButton(change, turnId) : null,
      ]);
    }

    async function load(turnId) {
      const mine = ++round;
      const id = sessionId;
      say(t("loading"));
      try {
        const changes = [];
        let offset;
        do {
          const page = await call("workspace/reviewChanges", { sessionId: id, turnId, ...(offset === undefined ? {} : { offset }) });
          if (mine !== round) return;
          changes.push(...page.changes);
          offset = page.nextOffset;
        } while (offset !== undefined);
        const rows = changes.map(({ message }) => message.toolResult?.details?.review).filter(Boolean).map((change) => row(change, turnId));
        if (rows.length === 1) rows[0].open = true;
        if (rows.length) list.replaceChildren(...rows);
        else say(t("changesNone"));
      } catch (error) {
        if (mine === round) say(errorText(error), () => void load(turnId));
      }
    }

    async function start() {
      const mine = ++round;
      select.hidden = true;
      say(t("loading"));
      try {
        const { turns } = await call("workspace/reviewTurns", { sessionId });
        if (mine !== round) return;
        const changed = turns.filter(({ changeCount }) => changeCount > 0);
        if (!changed.length) return say(t("changesNone"));
        select.replaceChildren(...changed.map(({ id, title, changeCount }) => el("option", { value: id, text: t("changesTurn", { title: title || t("untitled"), count: changeCount }) })));
        select.hidden = changed.length < 2;
        await load(changed[0].id);
      } catch (error) {
        if (mine === round) say(errorText(error), () => void start());
      }
    }

    return {
      close,
      open(id, opener) {
        sessionId = id;
        present(opener);
        void start();
      },
    };
  };
})();
