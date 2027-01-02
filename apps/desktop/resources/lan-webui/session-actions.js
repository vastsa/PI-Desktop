// What else a conversation's menu offers: its project, its goal, and merging an
// isolated checkout. Each opens a sheet of its own. Plain DOM only.
"use strict";

(() => {
  /** deps: { t, call, openSheet, loadAll, refresh(), fail, notify, supports(operation), online(), browse(sessionId, opener), plugins(sessionId, opener), changes(sessionId, opener), work(sessionId, opener) } */
  window.createLanSessionActions = ({ t, call, openSheet, loadAll, refresh, fail, notify, supports, online, browse, plugins, changes, work }) => {
    /** Run one change, say what came of it, and show the conversation as it is now. */
    async function change(work, done) {
      try {
        const result = await work();
        const message = done?.(result);
        if (message) notify(message);
      } catch (error) {
        fail(error);
      }
      await refresh();
    }
    /** Read first, then ask; a failed read reports itself. */
    const ask = (read, show) => async () => {
      try {
        show(await read());
      } catch (error) {
        fail(error);
      }
    };

    const move = (session, opener) => ask(() => loadAll("project/catalog"), (projects) => openSheet(t("moveTo"), [
      ...projects.filter(({ id }) => id !== session.projectId).map(({ id, label }) => ({
        icon: "folder", label, run: () => void change(() => call("session/moveProject", { sessionId: session.id, projectId: id }), () => t("moved", { name: label })),
      })),
      ...(session.projectId === null ? [] : [{
        icon: "temporary", label: t("temporary"), run: () => void change(() => call("session/moveProject", { sessionId: session.id, projectId: null }), () => t("moved", { name: t("temporary") })),
      }]),
    ], opener()));

    const goal = (session, opener) => ask(() => call("goal/get", { sessionId: session.id }), ({ goal: current }) => {
      if (!current) return openSheet(t("goalNone"), [], opener());
      const set = (status) => () => void change(() => call("goal/setStatus", { sessionId: session.id, status, expectedRevision: current.revision }));
      openSheet(`${t(`goal_${current.status}`)}: ${current.objective}`, [
        ...(current.status === "active" ? [{ icon: "stop", label: t("goalPause"), run: set("paused") }] : []),
        ...(current.status === "paused" ? [{ icon: "send", label: t("goalResume"), run: set("active") }] : []),
        { icon: "trash", label: t("goalClear"), danger: true, run: () => void change(() => call("goal/clear", { sessionId: session.id })) },
      ], opener());
    });

    const merge = (session, opener) => ask(() => call("worktree/preview", { sessionId: session.id }), (preview) => {
      const title = preview.conflict ? t("mergeConflict", { branch: preview.ownerBranch })
        : preview.files.length ? t("mergeInto", { files: preview.files.length, branch: preview.ownerBranch }) : t("mergeNothing");
      openSheet(title, [
        ...(!preview.conflict && preview.files.length ? [{
          icon: "branch", label: t("merge"),
          run: () => void change(() => call("worktree/merge", { sessionId: session.id, previewToken: preview.previewToken }),
            (outcome) => (outcome.result === "merged" ? t("merged", { files: outcome.files }) : t("mergeNothing"))),
        }] : []),
        {
          icon: "restore", label: t("syncFrom", { branch: preview.ownerBranch }),
          run: () => void change(() => call("worktree/sync", { sessionId: session.id }), (outcome) => (outcome.result === "synced" ? t("synced", { count: outcome.commits }) : t("upToDate"))),
        },
      ], opener());
    });

    /** Groups for the menu: what the conversation shows, then what changes its course. */
    return (session) => {
      if (!online()) return [];
      const opener = () => document.querySelector(".header [aria-haspopup='dialog']:last-child");
      return [[
        supports("workspace/reviewChanges") ? { icon: "diff", label: t("changes"), run: () => changes(session.id, opener) } : null,
        supports("backgroundTask/list") ? { icon: "terminal", label: t("work"), run: () => work(session.id, opener) } : null,
        supports("browser/getFrame") ? { icon: "globe", label: t("browser"), run: () => browse(session.id, opener) } : null,
        supports("plugin/views") ? { icon: "plug", label: t("pluginPages"), run: () => void plugins(session.id, opener) } : null,
        // Browsers offer the microphone only to encrypted pages.
        window.isSecureContext && supports("voice/livePrepare") ? { icon: "mic", label: t("voiceCall"), run: () => location.assign(`/settings.html#voice=${encodeURIComponent(session.id)}`) } : null,
      ], [
        session.mode === "plan" && supports("task/exitPlan") ? { icon: "logout", label: t("planExit"), run: () => void change(() => call("task/exitPlan", { sessionId: session.id }), () => t("planExited")) } : null,
        supports("goal/setStatus") ? { icon: "target", label: t("goal"), run: () => void goal(session, opener)() } : null,
        supports("session/moveProject") ? { icon: "folder", label: t("moveTo"), run: () => void move(session, opener)() } : null,
        session.isolated && supports("worktree/merge") ? { icon: "branch", label: t("mergeAction"), run: () => void merge(session, opener)() } : null,
      ]].map((group) => group.filter(Boolean));
    };
  };
})();
