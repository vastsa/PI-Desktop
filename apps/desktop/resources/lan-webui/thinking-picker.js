// The reasoning chooser: one tap opens a sheet of the levels the current model
// accepts. The choice is saved on Desktop for the next turn, like a model pick.
"use strict";

(() => {
  const { el, icon } = window.LanKit;

  window.createLanThinkingPicker = ({ t, save, refresh, openSheet, fail, onSavingChange }) => {
    const saving = new Set();
    const label = (level) => t(`thinking_${level}`);

    async function choose(sessionId, thinking, level) {
      if (level === thinking.level || saving.has(sessionId)) return;
      saving.add(sessionId);
      onSavingChange();
      try {
        await save(sessionId, { level, revision: thinking.revision });
      } catch (error) {
        fail(error);
      } finally {
        saving.delete(sessionId);
        onSavingChange();
        await refresh(sessionId);
      }
    }

    return {
      isSaving: (sessionId) => saving.has(sessionId),
      label,
      /** Nothing to choose when the model offers a single level. */
      trigger(sessionId, thinking) {
        if (!thinking || thinking.levels.length < 2) return null;
        const current = label(thinking.level);
        return el("button", {
          id: "thinking-trigger", type: "button", class: "model-trigger thinking-trigger", "aria-haspopup": "dialog",
          "aria-label": t("selectThinkingCurrent", { name: current }),
          onclick: (event) => openSheet(t("selectThinking"), thinking.levels.map((level) => ({
            icon: level === thinking.level ? "check" : "blank",
            label: label(level),
            current: level === thinking.level,
            run: () => void choose(sessionId, thinking, level),
          })), event.currentTarget),
        }, [icon("bulb", "xs"), el("span", { text: current }), icon("chevron", "xs")]);
      },
    };
  };
})();
