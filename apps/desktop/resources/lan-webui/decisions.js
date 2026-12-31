// What a conversation waits for: a tool to allow, questions to answer, a Plan
// or Goal to approve, or an expert's result to confirm. Plain DOM only: every value is set with textContent.
"use strict";

(() => {
  const { el } = window.LanKit;
  /** Arguments worth a translated label; others keep the tool's own name. */
  const LABELS = {
    command: "argCommand", path: "argPath", file_path: "argPath", content: "argContent", url: "argUrl", pattern: "argPattern", query: "argPattern",
    description: "argDescription", oldText: "argOld", old_string: "argOld", newText: "argNew", new_string: "argNew",
  };
  const REMOVED = ["oldText", "old_string"];
  const ADDED = ["newText", "new_string"];

  /** A card can appear under a finger; its buttons wait this long, so no tap settles an unread request. */
  const ARM_MS = 400;

  /** deps: { t, call(operation, params), newKey, online(), notify, fail, stale(), refresh(), current(), markdown(text) } */
  window.createLanDecisions = ({ t, call, newKey, online, notify, fail, stale, refresh, current, markdown }) => {
    /**
     * The card on screen. A refresh that brings the same request shows the same
     * node again, so a half-written answer and the reading position survive.
     */
    let shown = null;

    function card(kind, request, { title, badge, intro, body, buttons }) {
      const id = `decision-${kind}`;
      let busy = false;
      let armed = false;
      const controls = [];
      const sync = () => {
        node.setAttribute("aria-busy", String(busy));
        for (const { button, ready } of controls) button.disabled = busy || !armed || !online() || (ready ? !ready() : false);
      };
      const run = async (work, done) => {
        if (busy || !online() || !node.isConnected) return;
        const here = current();
        busy = true;
        sync();
        try {
          await work();
          if (here() && done) notify(t(done));
        } catch (error) {
          if (here()) fail(["NOT_FOUND", "APPROVAL_EXPIRED", "APPROVAL_STALE", "CONFLICT"].includes(error?.code) ? stale() : error);
        } finally {
          busy = false;
          sync();
          if (here()) await refresh();
        }
      };
      const node = el("section", { class: `decision ${kind}`, "aria-labelledby": `${id}-title` }, [
        el("header", { class: "decision-head" }, [el("h2", { id: `${id}-title`, text: title }), badge]),
        intro ? el("p", { class: "decision-intro", text: intro }) : null,
        el("div", { class: "decision-body", tabindex: "0", role: "group", "aria-labelledby": `${id}-title` }, body(sync)),
        el("div", { class: "decision-actions" }, buttons.map(({ label, text = t(label), primary, ready, work, done }) => {
          const button = el("button", { id: `${id}-${label}`, type: "button", class: primary ? "primary" : "secondary", text, onclick: () => void run(work, done) });
          controls.push({ button, ready });
          return button;
        })),
      ]);
      sync();
      // Count from the second frame: the card has been painted by then, however slow the device.
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => { armed = true; sync(); }, ARM_MS)));
      return { node, sync };
    }

    async function respond(approvalId, decision, extra) {
      const result = await call("approval/respond", { approvalId, decision, ...extra, context: { requestId: newKey() } });
      if (result.alreadyResolved || result.status !== "resolved") throw stale();
    }

    function tool(request) {
      const { requestId, toolName, reason, risk, agentName, details, more } = request;
      return card("tool", request, {
        title: t("approvalTitle", { tool: toolName }),
        badge: el("span", { class: `decision-badge risk-${risk}`, text: more ? `${t(`risk_${risk}`)} · ${t("approvalMore", { count: more })}` : t(`risk_${risk}`) }),
        intro: [agentName ? t("approvalAgent", { name: agentName }) : "", reason].filter(Boolean).join(" · "),
        body: () => details.map(({ name, text }) => el("div", { class: "decision-detail" }, [
          el("span", { class: "decision-label", text: LABELS[name] ? t(LABELS[name]) : name }),
          el("pre", { class: REMOVED.includes(name) ? "removed" : ADDED.includes(name) ? "added" : "", text }),
        ])),
        buttons: [
          { label: "approvalDeny", done: "approvalDenied", work: () => respond(requestId, "deny") },
          { label: "approvalAllowOnce", primary: true, done: "approvalAllowed", work: () => respond(requestId, "allow-once") },
        ],
      });
    }

    function questions(request) {
      const drafts = request.questions.map(() => ({ picked: new Set(), text: "" }));
      const answers = () => drafts.map(({ picked, text }) => {
        const values = [...picked, ...(text.trim() ? [text.trim()] : [])];
        return values.length ? values : null;
      });
      const answer = (values) => call("input/respond", { inputId: request.inputId, answers: values, context: { requestId: newKey() } });
      // One question is the card's own title; several share a general one.
      const single = request.questions.length === 1;
      return card("input", request, {
        title: single ? request.questions[0].question : t("questionTitle"),
        body: (sync) => request.questions.map(({ question, options, multiSelect }, index) => {
          const draft = drafts[index];
          const inputs = [];
          const own = el("input", { id: `answer-${index}`, class: "decision-text", type: "text", autocomplete: "off", placeholder: t("questionOwn"), "aria-label": t("questionOwn") });
          own.addEventListener("input", () => {
            draft.text = own.value;
            // One answer only: writing one replaces the choice.
            if (!multiSelect && own.value.trim()) {
              draft.picked.clear();
              for (const input of inputs) input.checked = false;
            }
            sync();
          });
          return el("fieldset", { class: "decision-question", "aria-labelledby": single ? "decision-input-title" : null }, [
            single ? null : el("legend", { text: question }),
            ...options.map(({ label, description }, position) => {
              const input = el("input", { id: `answer-${index}-${position}`, type: multiSelect ? "checkbox" : "radio", name: `answer-${index}` });
              inputs.push(input);
              input.addEventListener("change", () => {
                if (!multiSelect) {
                  draft.picked.clear();
                  draft.text = own.value = "";
                }
                if (input.checked) draft.picked.add(label);
                else draft.picked.delete(label);
                sync();
              });
              return el("label", { class: "decision-option" }, [input, el("span", {}, [
                el("span", { text: label }), description ? el("small", { text: description }) : null,
              ])]);
            }),
            own,
          ]);
        }),
        buttons: [
          { label: "questionSkip", work: () => answer(request.questions.map(() => null)) },
          { label: "questionSubmit", primary: true, done: "questionSent", ready: () => answers().some(Boolean), work: () => answer(answers()) },
        ],
      });
    }

    function proposal(request) {
      let mode = request.permissionModes[0];
      return card("proposal", request, {
        title: request.title || t(`mode_${request.kind}`),
        badge: el("span", { class: "decision-badge", text: t(`mode_${request.kind}`) }),
        intro: request.question,
        body: () => [
          el("div", { class: "md" }, markdown(request.markdown)),
          el("fieldset", { class: "decision-question" }, [
            el("legend", { text: t("proposalMode") }),
            ...request.permissionModes.map((value) => {
              const input = el("input", { id: `proposal-${value}`, type: "radio", name: "proposal-mode", checked: value === mode });
              input.addEventListener("change", () => { mode = value; });
              return el("label", { class: "decision-option" }, [input, el("span", { text: t(`permission_${value}`) })]);
            }),
          ]),
        ],
        buttons: [
          { label: "proposalReject", done: "proposalRejected", work: () => respond(request.approvalId, "reject") },
          { label: "proposalApprove", primary: true, done: "proposalApproved", work: () => respond(request.approvalId, "approve", { permissionMode: mode }) },
        ],
      });
    }

    function confirmation(request) {
      const { confirmationId, sessionId, title, summary, expertLabel, actions } = request;
      let note = "";
      return card("expert", request, {
        title,
        badge: el("span", { class: "decision-badge", text: expertLabel }),
        body: () => {
          const parts = [el("div", { class: "md" }, markdown(summary))];
          if (actions.some(({ allowNote }) => allowNote)) {
            const own = el("input", { id: "expert-note", class: "decision-text", type: "text", autocomplete: "off", placeholder: t("expertNote"), "aria-label": t("expertNote") });
            own.addEventListener("input", () => { note = own.value; });
            parts.push(own);
          }
          return parts;
        },
        buttons: actions.map(({ id, label, variant, allowNote }) => ({
          label: id, text: label, primary: variant === "primary", done: "questionSent",
          work: () => call("expert/confirmResolve", { confirmationId, sessionId, actionId: id, ...(allowNote && note.trim() ? { note: note.trim() } : {}) }),
        })),
      });
    }

    return {
      /** The card for what the conversation waits for, if this device may settle it. */
      card({ toolApproval, input, proposal: contract, confirmation: asked }) {
        const [build, request] = toolApproval ? [tool, toolApproval] : contract ? [proposal, contract] : input ? [questions, input] : asked ? [confirmation, asked] : [];
        if (!request) {
          shown = null;
          return null;
        }
        const key = JSON.stringify(request);
        if (shown?.key !== key) shown = { key, ...build(request) };
        shown.sync();
        return shown.node;
      },
      /** Moving a node drops its focus and scroll offset; take them first, put them back once it is shown. */
      hold() {
        const { node } = shown ?? {};
        if (!node?.isConnected) return () => {};
        const { scrollTop } = node.querySelector(".decision-body");
        const active = node.contains(document.activeElement) ? document.activeElement : null;
        return () => {
          if (!node.isConnected) return;
          node.querySelector(".decision-body").scrollTop = scrollTop;
          active?.focus({ preventScroll: true });
        };
      },
      sync: () => shown?.sync(),
    };
  };
})();
