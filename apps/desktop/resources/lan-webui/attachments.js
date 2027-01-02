// Browser-only attachment drafts and chunked RACP image media loading.
"use strict";

(() => {
  const { el, icon } = window.LanKit;
  const noFiles = [];
  /** Mirrors LAN_ATTACHMENT_LIMITS for the new-conversation page, before a conversation reports its own. */
  const limits = Object.freeze({ count: 5, fileBytes: 10 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 });
  /** Multiple of 3 bytes, well under RACP's 1 MiB frame cap. */
  const BLOB_CHUNK_BYTES = 192 * 1024;
  const MAX_BLOB_BYTES = 24 * 1024 * 1024;
  const CACHE_MAX_ENTRIES = 60;
  const BLOB_REF_RE = /(?:^|[/\\])(attachments\/[0-9a-f]{64})$/i;
  const SCRATCH_REF_RE = /(?:^|[/\\])(scratch\/[A-Za-z0-9_-]{1,128}\/[^\0\\?#]+)$/;
  const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);/i;

  const sizeLabel = (size) => size < 1024 ? `${size} B`
    : size < 1024 * 1024 ? `${Math.round(size / 1024)} KiB`
      : `${Math.round(size / (1024 * 1024) * 10) / 10} MiB`;
  const summary = (file) => ({ name: file.name, size: file.size, kind: file.type.startsWith("image/") ? "image" : "file" });

  function extractBlobRef(raw) {
    if (typeof raw !== "string") return null;
    const normalized = raw.trim().replace(/\\/g, "/");
    if (!normalized) return null;
    const att = BLOB_REF_RE.exec(normalized);
    if (att) return att[1].toLowerCase();
    const scratch = SCRATCH_REF_RE.exec(normalized);
    if (!scratch) return null;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(scratch[1])) return null;
    return scratch[1];
  }

  function decodeBase64(input) {
    const binary = atob(String(input || "").replace(/[\r\n\s]/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function sniffImageMime(bytes, fallback) {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return "image/webp";
    if (fallback && /^image\/[a-z0-9.+-]+$/i.test(fallback)) return fallback;
    return "image/png";
  }

  function openPreviewDialog(name, source, t, onDialog) {
    let dialog = null;
    const close = () => dialog?.close();
    const closeBtn = el("button", {
      class: "icon-btn", type: "button", "aria-label": t("closePreview"), onclick: close,
    }, icon("close"));
    dialog = el("dialog", { class: "image-preview", "aria-label": name }, [
      el("div", { class: "preview-bar" }, [el("span", { class: "attachment-name", text: name }), closeBtn]),
      el("img", { src: source, alt: name }),
    ]);
    dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
    dialog.addEventListener("close", () => {
      onDialog?.(null, dialog);
      dialog.remove();
    }, { once: true });
    onDialog?.(dialog, dialog);
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  function createMediaLoader({ call, supports, t }) {
    const cache = new Map();
    const inflight = new Map();
    let preview = null;
    const dismiss = () => preview?.close();
    window.addEventListener("hashchange", dismiss);

    function cachePut(ref, entry) {
      if (cache.has(ref)) cache.delete(ref);
      cache.set(ref, entry);
      while (cache.size > CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        const removed = cache.get(oldest);
        cache.delete(oldest);
        if (removed?.revoke) URL.revokeObjectURL(removed.url);
      }
    }

    function clear() {
      dismiss();
      for (const entry of cache.values()) {
        if (entry?.revoke) URL.revokeObjectURL(entry.url);
      }
      cache.clear();
      inflight.clear();
    }

    function peek(raw) {
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      if (DATA_IMAGE_RE.test(trimmed)) return trimmed;
      const ref = extractBlobRef(trimmed);
      return ref ? cache.get(ref)?.url ?? null : null;
    }

    function load(raw, mimeType) {
      if (typeof raw !== "string") return Promise.resolve(null);
      const trimmed = raw.trim();
      if (!trimmed) return Promise.resolve(null);
      if (DATA_IMAGE_RE.test(trimmed)) return Promise.resolve(trimmed);
      const ref = extractBlobRef(trimmed);
      if (!ref) return Promise.resolve(null);
      const hit = cache.get(ref);
      if (hit) return Promise.resolve(hit.url);
      const existing = inflight.get(ref);
      if (existing) return existing;
      if (!supports("blob/read")) return Promise.resolve(null);

      const task = (async () => {
        try {
          const chunks = [];
          let offset = 0;
          let total = 0;
          for (;;) {
            const page = await call("blob/read", { ref, offset, length: BLOB_CHUNK_BYTES });
            const bytes = decodeBase64(page?.data || "");
            total += bytes.length;
            if (total > MAX_BLOB_BYTES) return null;
            if (bytes.length > 0) chunks.push(bytes);
            offset += bytes.length;
            if (page?.eof || bytes.length === 0) break;
          }
          if (total === 0) return null;
          const mime = sniffImageMime(chunks[0], mimeType);
          const blob = new Blob(chunks, { type: mime });
          const url = URL.createObjectURL(blob);
          cachePut(ref, { url, revoke: true });
          return url;
        } catch {
          return null;
        } finally {
          inflight.delete(ref);
        }
      })();
      inflight.set(ref, task);
      return task;
    }

    function showPreview(name, url) {
      dismiss();
      openPreviewDialog(name || t("imagePlaceholder"), url, t, (next, target) => {
        if (next) preview = next;
        else if (preview === target) preview = null;
      });
    }

    return {
      canResolve: (raw) => typeof raw === "string" && (DATA_IMAGE_RE.test(raw.trim()) || Boolean(extractBlobRef(raw))),
      peek,
      load,
      preview: showPreview,
      clear,
    };
  }

  function label(file) {
    return [icon(file.kind === "image" ? "image" : "clip", "sm"), el("span", { class: "attachment-name", text: file.name, title: file.name }),
      typeof file.size === "number" ? el("span", { class: "attachment-size", text: sizeLabel(file.size) }) : null];
  }

  function chips(items, t) {
    if (!items?.length) return null;
    return el("ul", { class: "attachment-list", "aria-label": t("attachments") }, items.map((item) =>
      el("li", { class: "attachment-chip" }, label(item))));
  }

  function imageTile(item, t, media) {
    const name = item.name || t("imagePlaceholder");
    const fallback = () => el("span", { class: "attachment-chip" }, label(item));
    const renderLoaded = (url) => el("button", {
      type: "button",
      class: "msg-image-btn",
      "aria-label": t("previewImage", { name }),
      onclick: () => media.preview(name, url),
    }, el("img", { src: url, alt: name, loading: "lazy", decoding: "async" }));

    const cached = media.peek(item.ref);
    if (cached) return renderLoaded(cached);

    const slot = el("div", { class: "msg-image-loading", "aria-busy": "true" }, [
      icon("image", "sm"),
      el("span", { class: "attachment-name", text: name }),
    ]);
    void media.load(item.ref, item.mimeType).then((url) => {
      if (!slot.isConnected) return;
      slot.replaceWith(url ? renderLoaded(url) : fallback());
    });
    return slot;
  }

  function gallery(items, t, media) {
    if (!items?.length) return null;
    if (!media) return chips(items, t);
    const images = items.filter((item) => item.kind === "image" && item.ref);
    const files = items.filter((item) => !(item.kind === "image" && item.ref));
    const parts = [];
    if (images.length) {
      parts.push(el("div", {
        class: images.length === 1 ? "msg-images single" : "msg-images",
        "aria-label": t("attachments"),
      }, images.map((item) => imageTile(item, t, media))));
    }
    if (files.length) parts.push(chips(files, t));
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0] : el("div", { class: "msg-attachments" }, parts);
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
      dismiss();
      openPreviewDialog(file.name, source, t, (next, target) => {
        if (next) preview = next;
        else if (preview === target) preview = null;
      });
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

  window.LanAttachments = { createDrafts, createMediaLoader, extractBlobRef, summary, chips, gallery, limits };
})();
