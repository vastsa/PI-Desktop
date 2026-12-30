/**
 * Browser sign-ins started from another device. Desktop runs the flow; its
 * progress waits here until the device that began it asks. The phone leaves for
 * the sign-in page meanwhile, so a dropped connection never ends one.
 */
import { RacpError } from "@pi-desktop/agent-host";

export type Scrub = <T>(value: T, secrets: readonly string[]) => T;
type Login<Event> = { owner: string; events: Event[]; answers: string[] };

const MAX_LOGINS = 8;
const MAX_EVENTS = 200;
/** A short answer is a choice, not a secret, and would blank unrelated text. */
const MIN_SECRET = 8;

export function createLoginMailbox<Event extends { loginId: string }>(scrub: Scrub) {
  const logins = new Map<string, Login<Event>>();
  /** A flow may report before its id has been returned. */
  const early = new Map<string, Event[]>();
  let starting = 0;

  const mine = (loginId: string, owner: string): Login<Event> => {
    const login = logins.get(loginId);
    if (!login || login.owner !== owner) throw new RacpError("NOT_FOUND", "this sign-in is not running");
    return login;
  };

  return {
    observe(event: Event): void {
      const events = logins.get(event.loginId)?.events ?? (starting ? early.get(event.loginId) ?? [] : null);
      if (!events) return;
      if (events.length < MAX_EVENTS) events.push(event);
      if (!logins.has(event.loginId)) early.set(event.loginId, events);
    },
    async start(owner: string, run: () => Promise<{ loginId: string }>): Promise<{ loginId: string }> {
      starting += 1;
      try {
        const { loginId } = await run();
        logins.set(loginId, { owner, events: early.get(loginId) ?? [], answers: [] });
        while (logins.size > MAX_LOGINS) logins.delete(logins.keys().next().value!);
        return { loginId };
      } finally {
        starting -= 1;
        if (!starting) early.clear();
      }
    },
    read(loginId: string, owner: string, after: number): Event[] {
      const { events, answers } = mine(loginId, owner);
      return scrub(events.slice(after), answers);
    },
    /** Checks the owner and keeps `answer` out of later progress text. */
    answer(loginId: string, owner: string, answer?: string): void {
      const { answers } = mine(loginId, owner);
      if (answer && answer.length >= MIN_SECRET) answers.push(answer);
    },
  };
}
