/** The embedded browser as pictures and input for the owner's devices (ADR racp-embedded-browser). */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import type { BrowserState, RacpBrowserFrame, RacpBrowserInput } from "@pi-desktop/shared";
import type { BrowserHost } from "../browser-host";
import type { LocalSessions } from "./conversations";
import { capturePage, sendPageInput, type PageCdp } from "./page-remote";

export type RemoteBrowser = Pick<BrowserHost, "getPages" | "navigate" | "openTab" | "action" | "cdpCommand">;
type Page = { sessionId: string; tabId: string };

const unavailable = (error: unknown) => (error as { code?: unknown } | null)?.code === "UNAVAILABLE";

export function createBrowserOperations({ browser, sessions: { local }, shrink }: {
  browser: RemoteBrowser; sessions: LocalSessions;
  /** Makes a high-density JPEG small enough for a phone's link. */
  shrink(jpeg: Buffer): Buffer;
}) {
  const stateOf = ({ sessionId, tabId }: Page): BrowserState => {
    const state = browser.getPages(sessionId).find((page) => page.tabId === tabId);
    if (!state) throw new RacpError("NOT_FOUND", "the browser tab is closed");
    return state;
  };
  /** The browser reports a disabled plugin and an unloaded page with a code of its own. */
  const reach = async <T>(work: () => Promise<T> | T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (unavailable(error)) throw new RacpError("CONFLICT", (error as Error).message);
      throw error;
    }
  };

  const cdpOf = ({ sessionId, tabId }: Page): PageCdp => (method, params) => browser.cdpCommand(method, params, sessionId, tabId);

  async function frame({ after, ...page }: Page & { after?: string }): Promise<RacpBrowserFrame> {
    const state = stateOf(page);
    if (!state.url || state.loadError) return { state };
    try {
      const shot = await capturePage(cdpOf(page), after, shrink);
      return { state: stateOf(page), ...shot };
    } catch (error) {
      if (unavailable(error)) return { state: stateOf(page) };
      throw error;
    }
  }

  return {
    "browser/getPages": local(async ({ sessionId }: { sessionId: string }) => ({ pages: browser.getPages(sessionId) })),
    "browser/getFrame": local(frame),
    "browser/navigate": local(({ sessionId, tabId, url }: { sessionId: string; tabId?: string; url: string }) => reach(async () => {
      if (tabId === undefined) return browser.openTab({ url }, sessionId);
      stateOf({ sessionId, tabId });
      return { tabId, state: await browser.navigate({ url }, sessionId, tabId) };
    })),
    "browser/action": local(({ action, ...page }) => reach(() => {
      stateOf(page);
      browser.action(action, page.sessionId, page.tabId);
      return { ok: true };
    })),
    "browser/input": local(({ input, ...page }: Page & { input: RacpBrowserInput }) => reach(async () => {
      stateOf(page);
      await sendPageInput(cdpOf(page), input);
      return { ok: true };
    })),
  } satisfies RacpAdminAccess;
}
