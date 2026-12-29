/**
 * Vendor account sign-in started from another device. Desktop runs the flow;
 * its progress waits here until the device that began it asks. The phone leaves
 * for the vendor's page meanwhile, so a dropped connection never ends a login.
 */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type OAuthLoginEvent, type OAuthStartResult, type OAuthVendor } from "@pi-desktop/shared";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;
type Login = { owner: string; events: OAuthLoginEvent[]; answers: string[] };

const MAX_LOGINS = 8;
const MAX_EVENTS = 200;

export function createVendorLogins({ invoke, scrub, changed }: {
  invoke: Invoke; scrub<T>(value: T, secrets: readonly string[]): T; changed(): void;
}) {
  const logins = new Map<string, Login>();
  /** A flow may ask its first question before its id has been returned. */
  const early = new Map<string, OAuthLoginEvent[]>();
  let starting = 0;

  const mine = (loginId: string, owner: string): Login => {
    const login = logins.get(loginId);
    if (!login || login.owner !== owner) throw new RacpError("NOT_FOUND", "this sign-in is not running");
    return login;
  };

  return {
    observe(event: OAuthLoginEvent): void {
      const events = logins.get(event.loginId)?.events ?? (starting ? early.get(event.loginId) ?? [] : null);
      if (!events) return;
      if (events.length < MAX_EVENTS) events.push(event);
      if (!logins.has(event.loginId)) early.set(event.loginId, events);
    },
    operations: {
      "provider/oauthVendors": () => invoke<{ vendors: OAuthVendor[] }>(IPC.invoke.providersOauthVendors),
      "provider/oauthStart": async ({ vendorId }, { subject }) => {
        starting += 1;
        try {
          const { loginId } = await invoke<OAuthStartResult>(IPC.invoke.providersOauthStart, vendorId, { openBrowser: false });
          logins.set(loginId, { owner: subject, events: early.get(loginId) ?? [], answers: [] });
          while (logins.size > MAX_LOGINS) logins.delete(logins.keys().next().value!);
          return { loginId };
        } finally {
          starting -= 1;
          if (!starting) early.clear();
        }
      },
      "provider/oauthEvents": async ({ loginId, after }, { subject }) => {
        const { events, answers } = mine(loginId, subject);
        return { events: scrub(events.slice(after), answers) };
      },
      "provider/oauthRespond": async (input, { subject }) => {
        const { answers } = mine(input.loginId, subject);
        // A short answer is a choice, not a secret, and would blank unrelated text.
        if (input.value && input.value.length >= 8) answers.push(input.value);
        return { ok: (await invoke<{ ok: boolean }>(IPC.invoke.providersOauthRespond, input)).ok };
      },
      "provider/oauthCancel": async ({ loginId }, { subject }) => {
        mine(loginId, subject);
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
