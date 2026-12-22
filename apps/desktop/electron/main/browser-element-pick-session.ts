import type { WebContents } from "electron";
import type { BrowserCdp } from "./browser-cdp";
import { withCdpDeadline } from "./browser-cdp-deadline";
import { pickElement, type ElementPickResult, type PickedElement } from "./browser-element-picker";

type Page = { cdp: BrowserCdp };
export type AcceptPick = (element: PickedElement, signal: AbortSignal) => Promise<void>;

function unavailable() {
  return Object.assign(new Error("The Browser page is busy with another input operation."), { code: "UNAVAILABLE" });
}

async function frameCommand(run: () => Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Browser frame inspection timed out.")), 1_500);
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export class BrowserElementPickSession {
  private current?: { page: Page; controller: AbortController; settled: Promise<void> };
  private readonly inspecting = new WeakMap<Page, AbortController>();
  private readonly inputs = new WeakMap<Page, number>();

  async automate<Result>(page: Page, run: () => Promise<Result>): Promise<Result> {
    if (this.inspecting.has(page)) throw unavailable();
    this.inputs.set(page, (this.inputs.get(page) ?? 0) + 1);
    try {
      return await run();
    } finally {
      this.inputs.set(page, (this.inputs.get(page) ?? 1) - 1);
    }
  }

  cancel(page?: Page): void {
    if (!page || this.current?.page === page) this.current?.controller.abort();
  }

  async start(page: Page, guest: WebContents, accept?: AcceptPick, report?: (ready: boolean) => void): Promise<ElementPickResult> {
    if (this.inputs.get(page)) throw unavailable();
    const previous = this.current;
    this.cancel();
    const controller = new AbortController();
    const { signal } = controller;
    const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) controller.abort();
    };
    const cancel = () => controller.abort();
    let ready = false;
    const guard = (event: Electron.Event, input: Electron.MouseInputEvent) => {
      if (!ready && !signal.aborted && input.type === "mouseDown") event.preventDefault();
    };
    guest.on("before-mouse-event", guard);
    guest.on("did-start-navigation", navigate);
    guest.once("destroyed", cancel);
    const run = async (): Promise<ElementPickResult> => {
      await previous?.settled;
      if (signal.aborted) return { status: "cancelled" };
      await withCdpDeadline(page, guest, () => page.cdp.attach(guest), "pick attach");
      if (signal.aborted) return { status: "cancelled" };
      const result = await pickElement(guest, signal, (method, params, frameSession) => {
        const send = () => guest.debugger.sendCommand(method, params ?? {}, frameSession);
        return frameSession || method === "Target.detachFromTarget"
          ? frameCommand(send) : withCdpDeadline(page, guest, send, `pick ${method}`);
      }, active => {
        ready = active;
        if (!signal.aborted) report?.(active);
      });
      if (signal.aborted) return { status: "cancelled" };
      if (result.status === "picked" && accept) await accept(result.element, signal);
      return result;
    };
    const pending = run();
    const pick = { page, controller, settled: pending.then(() => undefined, () => undefined) };
    this.current = pick;
    this.inspecting.set(page, controller);
    try {
      return await pending;
    } catch (error) {
      if (signal.aborted) return { status: "cancelled" };
      throw error;
    } finally {
      guest.removeListener("did-start-navigation", navigate);
      guest.removeListener("before-mouse-event", guard);
      guest.removeListener("destroyed", cancel);
      if (this.inspecting.get(page) === controller) this.inspecting.delete(page);
      if (this.current === pick) this.current = undefined;
    }
  }
}
