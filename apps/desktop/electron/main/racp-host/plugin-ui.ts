/** Plugin views, panels, context cards and text actions for the owner's devices (ADR racp-plugin-ui). */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import type { RacpBrowserInput } from "@pi-desktop/shared";
import type { RemotePluginUi } from "../plugin-remote-ui";
import type { LocalSessions } from "./conversations";
import { wireError } from "./operations";
import { capturePage, sendPageInput } from "./page-remote";

type Caller = { subject: string };

export function createPluginUiOperations({ ui, sessions: { known }, shrink }: { ui: RemotePluginUi; sessions: LocalSessions; shrink(jpeg: Buffer): Buffer }) {
  const run = <Input, Result>(work: (input: Input, device: string) => Result | Promise<Result>) => async (input: Input, { subject }: Caller): Promise<Result> => {
    try {
      return await work(input, subject);
    } catch (error) {
      return wireError(error);
    }
  };
  /** For an operation that names one of this computer's conversations. */
  const inSession = <Input extends { sessionId: string }, Result>(work: (input: Input, device: string) => Result | Promise<Result>) =>
    run(async (input: Input, device) => { await known(input.sessionId); return work(input, device); });
  return {
    "plugin/views": inSession(({ sessionId }: { sessionId: string }) => ui.list(sessionId)),
    "plugin/viewOpen": inSession((input: Parameters<typeof ui.openView>[1], device) => ui.openView(device, input)),
    "plugin/openPanel": inSession((input: Parameters<typeof ui.openPanel>[1], device) => ui.openPanel(device, input)),
    "plugin/viewClose": run(({ pageId }: { pageId: string }, device) => { ui.close(device, pageId); return { ok: true }; }),
    "plugin/getFrame": run(async ({ pageId, after }: { pageId: string; after?: string }, device) => {
      const { title, cdp } = ui.page(device, pageId);
      return { title, ...(await capturePage(cdp, after, shrink)) };
    }),
    "plugin/input": run(async ({ pageId, input }: { pageId: string; input: RacpBrowserInput }, device) => {
      await sendPageInput(ui.page(device, pageId).cdp, input);
      return { ok: true };
    }),
    "plugin/contextCardsRead": inSession(async ({ sessionId }: { sessionId: string }, device) => ({ cards: await ui.readCards(device, sessionId) })),
    "plugin/contextCardsAction": inSession(async (input: Parameters<typeof ui.actOnCard>[1], device) => { await ui.actOnCard(device, input); return { ok: true }; }),
    "plugin/composerTransform": run(async (input: Parameters<typeof ui.transform>[0]) => ({ text: await ui.transform(input) })),
  } satisfies RacpAdminAccess;
}
