import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import { PLUGIN_MARK_LABEL_MAX_CHARS, PLUGIN_MARK_SEND_MAX_BYTES } from "@pi-desktop/plugin-sdk";
import type { ComposerReferenceRequest } from "@pi-desktop/shared";
import type { FileManagerComposerContext } from "../file-line-reference";

type Context = Pick<FileManagerComposerContext, "plugins" | "pluginSession" | "pluginActiveInProject">;
const reserved = /[\0\uE000-\uF8FF\uFFFC]/;
const lifetime = 2_000;

export function createComposerReferenceRelay(
  context: Context,
  target: () => WebContents | undefined,
  deliver: (page: WebContents, request: ComposerReferenceRequest) => void,
) {
  const pending = new Map<string, { page: WebContents; finish: (ok: boolean) => void }>();
  return {
    async append(pluginId: string, click: boolean, payload: unknown): Promise<{ ok: true }> {
      const loaded = context.plugins.getLoaded(pluginId);
      const session = context.pluginSession.snapshot();
      if (!click || !loaded?.ready || loaded.disposing || !loaded.manifest.renderer ||
          !loaded.manifest.rendererActions?.includes("composer.replaceDraft") ||
          !["renderer.extension", "ui.view"].every(p => loaded.permissions.has(p) && loaded.manifest.permissions?.includes(p)) ||
          !session || !context.pluginActiveInProject(pluginId, session.projectPath)) {
        throw new Error("Composer reference not permitted");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== 3) {
        throw new Error("Invalid composer reference");
      }
      const { sessionId, label, send } = payload as Partial<ComposerReferenceRequest>;
      if (!sessionId || sessionId !== session.sessionId || typeof label !== "string" || !label.trim() ||
          label.length > PLUGIN_MARK_LABEL_MAX_CHARS * 2 || Array.from(label).length > PLUGIN_MARK_LABEL_MAX_CHARS ||
          reserved.test(label) || /[\r\n\u2028\u2029]/.test(label) || typeof send !== "string" || !send.trim() ||
          reserved.test(send) || Buffer.byteLength(send) > PLUGIN_MARK_SEND_MAX_BYTES) {
        throw new Error("Invalid composer reference or inactive session");
      }
      const page = target();
      if (!page || page.isDestroyed() || page.isLoadingMainFrame() || pending.size >= 32) {
        throw new Error("Composer unavailable");
      }
      const requestId = randomUUID();
      const expiresAt = Date.now() + lifetime;
      return new Promise((resolve, reject) => {
        const finish = (ok: boolean) => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          if (ok) resolve({ ok: true });
          else reject(new Error("Composer reference not confirmed"));
        };
        const timer = setTimeout(() => finish(false), lifetime);
        pending.set(requestId, { page, finish });
        try {
          deliver(page, { requestId, expiresAt, pluginId, sessionId, label, send });
        } catch {
          finish(false);
        }
      });
    },
    answer(page: WebContents, id: unknown, ok: unknown) {
      const entry = typeof id === "string" && pending.get(id);
      if (!entry || entry.page !== page || target() !== page || typeof ok !== "boolean") return false;
      entry.finish(ok);
      return true;
    },
  };
}
