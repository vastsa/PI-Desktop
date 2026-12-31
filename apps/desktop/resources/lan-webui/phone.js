"use strict";

(() => {
  function pickerHistory(dismiss) {
    let opened = false;
    let returning = false;
    let pending;
    const push = () => history.pushState({ projectPicker: true }, "");
    window.addEventListener("popstate", () => {
      if (returning) {
        returning = false;
        const action = pending;
        pending = null;
        if (opened) push();
        else action?.();
      } else if (opened && !history.state?.projectPicker) {
        opened = false;
        dismiss();
      }
    });
    return {
      open() {
        opened = true;
        if (!returning && !history.state?.projectPicker) push();
      },
      close(afterClose) {
        if (!opened) return afterClose?.();
        opened = false;
        pending = afterClose;
        if (!returning && history.state?.projectPicker) {
          returning = true;
          history.back();
        }
      },
    };
  }

  function gestures({ rail, sheet, openSheet, copy, t }) {
    const rows = new WeakMap();
    const messages = new WeakMap();
    const narrow = matchMedia("(max-width: 1023px)");
    let touch;
    let hold;
    const blocked = () => !narrow.matches || !sheet.hidden || document.querySelector("dialog[open], #session-context:not([hidden])");
    function cancel() {
      clearTimeout(hold);
      touch = null;
    }
    function actions(node) {
      const item = messages.get(node);
      if (!item || !node.isConnected || blocked()) return;
      if (touch) touch.held = true;
      const input = () => document.getElementById("composer-input");
      const insert = (quote) => {
        const field = input();
        if (!field) return;
        const text = quote ? item.text.replace(/^/gm, "> ") + "\n\n" : item.text;
        field.value = field.value ? `${field.value}\n\n${text}` : text;
        field.dispatchEvent(new Event("input"));
        field.focus();
      };
      const choices = [{ icon: "copy", label: t("copy"), run: () => void copy(item.text) }];
      if (input()) {
        choices.push({ icon: "chat", label: t("quoteMessage"), run: () => insert(true) });
        if (item.role === "user") choices.push({ icon: "pencil", label: t("editResend"), run: () => insert(false) });
      }
      openSheet(t(item.role === "user" ? "you" : "assistant"), choices, node);
    }
    const messageAt = (target) => target.closest("a, button, pre, code, input, textarea, summary") ? null : target.closest(".messages > .msg");
    document.addEventListener("contextmenu", (event) => {
      const node = messageAt(event.target);
      if (!messages.has(node) || blocked() || !getSelection().isCollapsed || (event.pointerType === "mouse" && !touch)) return;
      event.preventDefault();
      clearTimeout(hold);
      actions(node);
    });
    document.addEventListener("touchstart", (event) => {
      cancel();
      if (event.touches.length !== 1 || blocked()) return;
      const target = event.target;
      if (!target.closest("#app, #rail, .rail-scrim") || target.closest("input, textarea, pre, .table-wrap, .composer, .decision, .browser-picture")) return;
      const first = event.touches[0];
      touch = { target, left: first.clientX, top: first.clientY, drawer: rail.isOpen() };
      const node = messageAt(target);
      if (messages.has(node)) hold = setTimeout(() => {
        if (getSelection().isCollapsed) actions(node);
      }, 500);
    }, { passive: true });
    document.addEventListener("touchmove", (event) => {
      if (!touch) return;
      if (event.touches.length !== 1) return cancel();
      const finger = event.touches[0];
      const across = Math.abs(finger.clientX - touch.left);
      const down = Math.abs(finger.clientY - touch.top);
      if (down > 10 && down > across) return cancel();
      if (across > 10) clearTimeout(hold);
    }, { passive: true });
    document.addEventListener("touchcancel", cancel);
    window.addEventListener("hashchange", cancel);
    document.addEventListener("visibilitychange", cancel);
    document.addEventListener("touchend", (event) => {
      const start = touch;
      cancel();
      if (start?.held && event.cancelable) event.preventDefault();
      if (!start?.target.isConnected || !event.changedTouches.length || blocked() || rail.isOpen() !== start.drawer) return;
      const end = event.changedTouches[0];
      const distance = end.clientX - start.left;
      if (Math.abs(distance) < 60 || Math.abs(distance) < Math.abs(end.clientY - start.top) * 2) return;
      const row = start.target.closest(".row");
      if (start.drawer && distance < 0) rail.close();
      else if (!start.drawer && start.left <= 32 && distance > 0) rail.open(document.querySelector(".header .menu"));
      else if (distance < 0 && rows.has(row)) rows.get(row)();
      else return;
      if (event.cancelable) event.preventDefault();
    }, { passive: false });
    return {
      session(row, menu) { rows.set(row, menu); },
      message(node, item) {
        if (item.text) messages.set(node, item);
        return node;
      },
    };
  }

  window.LanPhone = { pickerHistory, gestures };
})();
