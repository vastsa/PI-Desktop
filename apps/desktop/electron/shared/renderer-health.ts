/** Main transfers a document-scoped port to the sandboxed preload only.
 * Neither the app page nor plugin pages receive a bridge method or the port. */
export const RENDERER_HEALTH_PORT = "pi-desktop/window/event/renderer-health";

export function attachRendererHealthPort(port: MessagePort, page: Window): void {
  let pending: { id: number; frame: number } | undefined;
  function cancelFrame() {
    if (!pending) return;
    page.cancelAnimationFrame(pending.frame);
    pending = undefined;
  }
  function visibilityChanged() {
    if (!pending || !page.document.hidden) return;
    port.postMessage({ id: pending.id, phase: "hidden" });
    cancelFrame();
  }
  port.onmessage = ({ data: id }: MessageEvent<unknown>) => {
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
    cancelFrame();
    if (page.document.hidden) {
      port.postMessage({ id, phase: "hidden" });
      return;
    }
    port.postMessage({ id, phase: "alive" });
    const frame = page.requestAnimationFrame(() => {
      pending = undefined;
      port.postMessage({ id, phase: "frame" });
    });
    pending = { id, frame };
  };
  page.document.addEventListener("visibilitychange", visibilityChanged);
  page.addEventListener("pagehide", () => {
    cancelFrame();
    page.document.removeEventListener("visibilitychange", visibilityChanged);
    port.close();
  }, { once: true });
}
