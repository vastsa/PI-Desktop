// Browser-only attachment drafts. No bytes leave the browser before Send.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  const noFiles = [];
  /** Mirrors LAN_ATTACHMENT_LIMITS for the new-conversation page, before a conversation reports its own. */
  const limits = Object.freeze({ count: 5, fileBytes: 10 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 });
  const sizeLabel = (size) => size < 1024 ? `${size} B`
    : size < 1024 * 1024 ? `${Math.round(size / 1024)} KiB`
      : `${Math.round(size / (1024 * 1024) * 10) / 10} MiB`;
  const summary = (file) => ({ name: file.name, size: file.size, kind: file.type.startsWith("image/") ? "image" : "file" });

  function label(file) {
    return [icon(file.kind === "image" ? "image" : "clip", "sm"), el("span", { class: "attachment-name", text: file.name, title: file.name }),
      typeof file.size === "number" ? el("span", { class: "attachment-size", text: sizeLabel(file.size) }) : null];
  }

  function chips(items, t) {
    if (!items?.length) return null;
    return el("ul", { class: "attachment-list", "aria-label": t("attachments") }, items.map((item) =>
      el("li", { class: "attachment-chip" }, label(item))));
  }

  // randomUUID is restricted to secure contexts; getRandomValues also runs on the LAN HTTP page.
  function messageId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function createDrafts({ t, announce, changed, fail }) {
    const drafts = new Map();
    const attempts = new Map();
    const previews = new WeakMap();
    let preview = null;
    const dismiss = () => preview?.close();
    window.addEventListener("hashchange", dismiss);

    function showImage(file, source) {
      const close = el("button", {
        class: "icon-btn", type: "button", "aria-label": t("closePreview"), onclick: dismiss,
      }, icon("close"));
      const dialog = el("dialog", { class: "image-preview", "aria-label": file.name }, [
        el("div", { class: "preview-bar" }, [el("span", { class: "attachment-name", text: file.name }), close]),
        el("img", { src: source, alt: file.name }),
      ]);
      dialog.addEventListener("click", (event) => { if (event.target === dialog) dismiss(); });
      dialog.addEventListener("close", () => {
        if (preview === dialog) preview = null;
        dialog.remove();
      }, { once: true });
      preview = dialog;
      document.body.append(dialog);
      dialog.showModal();
    }

    function draftLabel(file) {
      const parts = label(summary(file));
      if (!/^image\/(png|jpeg|webp|gif|avif)$/i.test(file.type)) return parts;
      let source = previews.get(file);
      if (!source) {
        source = new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.readAsDataURL(file);
        });
        previews.set(file, source);
      }
      const placeholder = parts[0];
      void source.then((url) => {
        if (!url || !placeholder.isConnected) return;
        const image = el("img", { alt: "", onload: () => {
          if (placeholder.isConnected) placeholder.replaceWith(el("button", {
            class: "icon-btn attachment-preview", type: "button", "aria-label": t("previewImage", { name: file.name }),
            onclick: () => showImage(file, url),
          }, image));
        } });
        image.src = url;
      });
      return parts;
    }
    let selection = null;
    const list = (sessionId) => drafts.get(sessionId) ?? noFiles;
    const set = (sessionId, files) => {
      if (files.length) drafts.set(sessionId, files);
      else drafts.delete(sessionId);
      changed();
    };
    // The picker lives outside the live-rendered chat, so an SSE refresh
    // cannot detach the input while the platform picker is open.
    const picker = el("input", { id: "composer-files", type: "file", multiple: true, hidden: true });
    document.body.append(picker);
    picker.addEventListener("change", () => {
      const target = selection;
      const selected = [...(picker.files ?? [])];
      picker.value = "";
      selection = null;
      if (!target?.active() || !selected.length) return;
      const { sessionId, limits } = target;
      const next = [...list(sessionId), ...selected];
      if (next.length > limits.count || next.some((file) => file.size > limits.fileBytes) ||
        next.reduce((total, file) => total + file.size, 0) > limits.totalBytes) {
        fail("ATTACHMENT_LIMIT");
        return;
      }
      attempts.delete(sessionId);
      set(sessionId, next);
      announce(t("attachmentsSelected", { count: next.length }));
    });

    function controls(sessionId, limits, active) {
      const add = limits ? el("button", {
        id: "composer-attach", type: "button", class: "icon-btn attach", "aria-label": t("attachFiles"),
        onclick: () => {
          if (!active()) return;
          selection = { sessionId, limits, active };
          picker.click();
        },
      }, icon("clip")) : null;
      const tray = el("ul", { class: "attachment-list draft-attachments", hidden: true, "aria-label": t("attachments") });
      let rendered;
      let locked;
      return {
        add, tray,
        sync(disabled, sending) {
          if (add) add.disabled = disabled;
          const entries = list(sessionId);
          if (rendered === entries && locked === sending) return;
          rendered = entries;
          locked = sending;
          tray.hidden = entries.length === 0;
          tray.replaceChildren(...entries.map((file, index) => el("li", { class: "attachment-chip" }, [
            ...draftLabel(file), el("button", {
              id: `remove-attachment-${index}`, type: "button", class: "icon-btn attachment-remove", disabled: sending,
              "aria-label": t("removeAttachment", { name: file.name }),
              onclick: (event) => {
                if (!event.currentTarget.isConnected || locked) return;
                attempts.delete(sessionId);
                set(sessionId, list(sessionId).filter((candidate) => candidate !== file));
                (tray.querySelector("button") || add)?.focus({ preventScroll: true });
                announce(t("attachmentRemoved", { name: file.name }));
              },
            }, icon("close", "sm")),
          ])));
        },
      };
    }

    return {
      list, set, controls,
      clear() { dismiss(); drafts.clear(); attempts.clear(); selection = null; picker.value = ""; },
      forget(sessionId) { attempts.delete(sessionId); },
      attempt(sessionId, text, files, queue) {
        const previous = attempts.get(sessionId);
        if (previous && previous.text === text && previous.files === files) return previous;
        const next = { text, files, queue, key: messageId() };
        attempts.set(sessionId, next);
        return next;
      },
    };
  }

  window.LanAttachments = { createDrafts, summary, chips, limits };
})();
