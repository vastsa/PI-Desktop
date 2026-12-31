/** Lets the RACP Host watch Desktop activity without the emitters knowing about it. */
type Observer = { observeEvent(channel: string, payload: unknown): void; observeInvoke(channel: string): void };
let observer: Observer | null = null;

export function setRacpObserver(next: Observer | null): void {
  observer = next;
}

function safely(work: () => void): void {
  try {
    work();
  } catch {
    // A remote view must never disturb Desktop's own event stream.
  }
}

export const tapRendererEvent = (channel: string, payload: unknown): void => safely(() => observer?.observeEvent(channel, payload));
export const tapInvoke = (channel: string): void => safely(() => observer?.observeInvoke(channel));
