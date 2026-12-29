import { create } from "zustand";

/**
 * Renderer-side request to open one release's update cards.
 *
 * Settings → About lists the shipped releases; a row asks for its own id. The
 * host opens that stack from the first card and keeps the seen record, so a
 * replay never re-arms the automatic first-show.
 *
 * The request is a single id, not a queue: two clicks on the same row are one
 * request, and the host clears it before resolving, so an unknown id can never
 * bounce back through its own effect.
 */
export const useUpdateCardsRequest = create<{
  requested: string | null;
  request: (releaseId: string) => void;
  clear: () => void;
}>((set) => ({
  requested: null,
  request: (requested) => set({ requested }),
  clear: () => set({ requested: null }),
}));
