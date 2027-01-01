import { useSyncExternalStore } from "react";

export function isWindowActive(win: Window) {
  return !win.document.hidden && win.document.hasFocus();
}

export function observeWindowActivity(win: Window, update: () => void) {
  win.addEventListener("focus", update);
  win.addEventListener("blur", update);
  win.document.addEventListener("visibilitychange", update);
  return () => {
    win.removeEventListener("focus", update);
    win.removeEventListener("blur", update);
    win.document.removeEventListener("visibilitychange", update);
  };
}

const subscribe = (update: () => void) => observeWindowActivity(window, update);
const active = () => isWindowActive(window);
const inactive = () => false;
const skip = () => () => {};

/** Settled transcript rows must not subscribe to window events. */
export function useWindowActive(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : skip, enabled ? active : inactive, inactive);
}
