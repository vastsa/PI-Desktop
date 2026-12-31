// The rail's notifications: turns that failed, as Desktop's own inbox lists
// them. One opens its conversation. Plain DOM only.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  /** A sheet is for a glance; Desktop keeps the full list. */
  const SHOWN = 20;

  /** deps: { t, call, openSheet, open(sessionId), fail, supports(operation) } */
  window.createLanNotifications = ({ t, call, openSheet, open, fail, supports }) => {
    let items = [];
    let token = 0;
    const count = el("span", { class: "rail-aside" });
    const row = el("button", {
      type: "button", class: "rail-item rail-notifications", "aria-haspopup": "dialog", hidden: true,
      onclick: (event) => show(event.currentTarget),
    }, [icon("bell", "sm"), el("span", { class: "rail-title", text: t("notifications") }), count]);

    async function refresh() {
      row.hidden = !supports("notification/list");
      if (row.hidden) return;
      const mine = ++token;
      try {
        const { notifications } = await call("notification/list", { limit: 200 });
        if (mine !== token) return;
        items = notifications.filter((item) => item.kind !== "task.completed");
        const unread = items.filter((item) => !item.readAt).length;
        count.textContent = unread ? (unread > 99 ? "99+" : String(unread)) : "";
        row.setAttribute("aria-label", unread ? t("notificationsUnread", { count: unread }) : t("notifications"));
      } catch {
        // The page reports a lost connection; the next change reads again.
      }
    }
    async function change(operation, params) {
      try {
        await call(operation, params);
      } catch (error) {
        fail(error);
      }
      await refresh();
    }
    function show(opener) {
      const writable = supports("notification/clear");
      openSheet(items.length ? t("notifications") : t("notificationsEmpty"), [
        ...items.slice(0, SHOWN).map((item) => ({
          icon: item.readAt ? "blank" : "alert",
          label: t("notificationFailed", { title: item.sessionTitle || t("untitled") }),
          run: () => {
            open(item.sessionId);
            if (!item.readAt && writable) void change("notification/markRead", { id: item.id });
          },
        })),
        ...(writable && items.some((item) => !item.readAt) ? [{ icon: "check", label: t("notificationsMarkRead"), run: () => void change("notification/markAllRead", {}) }] : []),
        ...(writable && items.length ? [{ icon: "trash", label: t("notificationsClear"), danger: true, run: () => void change("notification/clear", {}) }] : []),
      ], opener);
    }
    return { row, refresh };
  };
})();
