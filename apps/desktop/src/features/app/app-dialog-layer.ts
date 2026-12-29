import { create } from "zustand";

/**
 * Whether an app-level dialog owns the screen right now.
 *
 * Settings and the startup guide are modals mounted by `AppOverlayHost`; they
 * publish their occupancy here. The release update cards are a dialog too, but
 * they must not read this as "someone else is up" — they come back afterwards,
 * at the same card — so the flag is written by the dialog host, never derived
 * from the shared blocking-overlay counter the cards also register in.
 */
export const useAppDialogLayer = create<{
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
}>((set) => ({
  dialogOpen: false,
  setDialogOpen: (dialogOpen) => set({ dialogOpen }),
}));
