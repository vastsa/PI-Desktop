/** Vendor account sign-in for the owner's devices. */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type OAuthLoginEvent, type OAuthStartResult, type OAuthVendor } from "@pi-desktop/shared";
import { createLoginMailbox, type Scrub } from "./login-mailbox";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

export function createVendorLogins({ invoke, scrub, changed }: { invoke: Invoke; scrub: Scrub; changed(): void }) {
  const mailbox = createLoginMailbox<OAuthLoginEvent>(scrub);
  return {
    observe: mailbox.observe,
    operations: {
      "provider/oauthVendors": () => invoke<{ vendors: OAuthVendor[] }>(IPC.invoke.providersOauthVendors),
      "provider/oauthStart": ({ vendorId }, { subject }) =>
        mailbox.start(subject, () => invoke<OAuthStartResult>(IPC.invoke.providersOauthStart, vendorId, { openBrowser: false })),
      "provider/oauthEvents": async ({ loginId, after }, { subject }) => ({ events: mailbox.read(loginId, subject, after) }),
      "provider/oauthRespond": async (input, { subject }) => {
        mailbox.answer(input.loginId, subject, input.value);
        return { ok: (await invoke<{ ok: boolean }>(IPC.invoke.providersOauthRespond, input)).ok };
      },
      "provider/oauthCancel": async ({ loginId }, { subject }) => {
        mailbox.answer(loginId, subject);
        return { ok: (await invoke<{ ok: boolean }>(IPC.invoke.providersOauthCancel, loginId)).ok };
      },
      "provider/oauthDelete": async ({ providerId }) => {
        await invoke(IPC.invoke.providersOauthDelete, providerId);
        changed();
        return { ok: true };
      },
    } satisfies RacpAdminAccess,
  };
}
