// A page that stays on the computer, seen as pictures and used by tapping them.
// Each picture is asked for once the last one has arrived, and only while the
// page is in front. Shared by the browser and by plugin pages. Plain DOM only.
"use strict";

(() => {
  const MOVING = 250;
  const STILL = 900;
  const AFTER_ERROR = 2000;
  /** A finger that moves less than this has tapped. */
  const TAP_SLOP = 8;

  /**
   * deps: { t, el, icon, id, alt, online(), errorText(error),
   *   read(target, after): Promise<{ tag, picture, ... }>, send(target, input): Promise,
   *   seen?(frame): { problem?, moving? }, lost?(error): boolean }
   * `target` names the page; a change of it drops every reply still under way.
   */
  window.createLanPagePicture = ({ t, el, icon, id, alt, online, errorText, read, send, seen, lost }) => {
    let target = null;
    let tag;
    let timer = null;
    let round = 0;
    let inputs = Promise.resolve();

    const picture = el("img", { id: `${id}-picture`, alt, draggable: "false", hidden: true });
    const note = el("p", { id: `${id}-note`, class: "page-note", role: "status" });
    const stage = el("div", { class: "page-stage" }, [note, picture]);
    const typed = el("input", { id: `${id}-text`, type: "text", autocomplete: "off", autocapitalize: "off", enterkeyhint: "send", "aria-label": t("browserText"), placeholder: t("browserText") });
    const key = (name, label, pressed) => el("button", { type: "button", class: "icon-btn", "aria-label": t(label), onclick: () => input({ type: "key", key: pressed }) }, icon(name));
    const keys = el("form", { class: "page-bar", onsubmit: (event) => {
      event.preventDefault();
      const text = typed.value;
      if (!text) return;
      typed.value = "";
      input({ type: "text", text });
    } }, [
      typed, el("button", { type: "submit", class: "icon-btn", "aria-label": t("browserType") }, icon("send")),
      key("erase", "browserErase", "Backspace"), key("enter", "browserEnter", "Enter"),
    ]);

    function say(text) { if (note.textContent !== text) note.textContent = text; note.hidden = !text; }
    function poll(delay) {
      clearTimeout(timer);
      timer = setTimeout(() => void look(), delay);
    }
    /** Do something to the page, then look at once. */
    async function run(work) {
      const mine = round;
      try {
        await work();
        if (mine === round) poll(60);
      } catch (error) {
        if (mine === round) say(errorText(error));
      }
    }
    /** Inputs arrive in the order they were made. */
    function input(event) {
      const to = target;
      if (to) inputs = inputs.then(() => run(() => send(to, event)));
    }
    /** Show another page, or with `null` none. */
    function show(next, text) {
      round += 1;
      clearTimeout(timer);
      target = next;
      tag = undefined;
      picture.hidden = true;
      picture.removeAttribute("src");
      keys.hidden = !next;
      say(text ?? t("loading"));
      if (next) void look();
    }
    async function look() {
      clearTimeout(timer);
      if (!target) return;
      if (document.hidden || !online()) return poll(STILL);
      const mine = round;
      try {
        const frame = await read(target, tag);
        if (mine !== round) return;
        const { problem, moving } = seen?.(frame) ?? {};
        if (frame.picture) picture.src = `data:${frame.picture.mimeType};base64,${frame.picture.data}`;
        if (frame.tag) tag = frame.tag;
        picture.hidden = Boolean(problem) || !picture.hasAttribute("src");
        say(problem || (picture.hidden ? t("loading") : ""));
        poll(frame.picture || moving ? MOVING : STILL);
      } catch (error) {
        if (mine !== round || lost?.(error)) return;
        say(errorText(error));
        poll(AFTER_ERROR);
      }
    }

    // One finger taps or scrolls the page; a wheel scrolls it too.
    let touch = null;
    const place = (event) => {
      const box = picture.getBoundingClientRect();
      const part = (value, size) => Math.min(1, Math.max(0, value / size));
      return { x: part(event.clientX - box.left, box.width), y: part(event.clientY - box.top, box.height), width: box.width, height: box.height };
    };
    const clamp = (value) => Math.min(10, Math.max(-10, value));
    picture.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      picture.setPointerCapture?.(event.pointerId);
      touch = { x: event.clientX, y: event.clientY };
    });
    picture.addEventListener("pointercancel", () => { touch = null; });
    picture.addEventListener("pointerup", (event) => {
      if (!touch) return;
      const [dx, dy] = [touch.x - event.clientX, touch.y - event.clientY];
      touch = null;
      const { x, y, width, height } = place(event);
      if (Math.hypot(dx, dy) < TAP_SLOP) input({ type: "tap", x, y });
      else input({ type: "scroll", x, y, dx: clamp(dx / width), dy: clamp(dy / height) });
    });
    let wheel = null;
    picture.addEventListener("wheel", (event) => {
      event.preventDefault();
      const { x, y, width, height } = place(event);
      const next = { type: "scroll", x, y, dx: event.deltaX / width, dy: event.deltaY / height };
      if (wheel) { wheel.dx += next.dx; wheel.dy += next.dy; return; }
      wheel = next;
      setTimeout(() => { input({ ...wheel, dx: clamp(wheel.dx), dy: clamp(wheel.dy) }); wheel = null; }, 80);
    }, { passive: false });
    document.addEventListener("visibilitychange", () => { if (target && !document.hidden) void look(); });

    return { stage, keys, show, say, run, poll };
  };

  /** A panel over the whole page. `onClose` runs once, however it closes. */
  window.createLanPagePanel = ({ el, id, label }, onClose) => {
    let opener = null;
    const panel = el("section", { id, class: "page-panel", role: "dialog", "aria-modal": "true", "aria-label": label, hidden: true });
    document.body.append(panel);
    const behind = () => [document.getElementById("app"), document.getElementById("rail")];
    function close(restoreFocus = true) {
      if (panel.hidden) return;
      panel.hidden = true;
      onClose();
      for (const node of behind()) if (node) node.inert = false;
      if (restoreFocus) opener?.()?.focus({ preventScroll: true });
    }
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    });
    return {
      panel, close,
      open(from) {
        opener = from;
        panel.hidden = false;
        for (const node of behind()) if (node) node.inert = true;
        panel.querySelector("button").focus({ preventScroll: true });
      },
    };
  };
})();
