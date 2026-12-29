/*
  Shortcut demo: a real keybinding row, operated for real.

  The whole section is the shipped `KeyboardShortcutsSection`. It renders the
  real rows, the real recorder button and the real disable / reset controls, and
  it writes through the `saveSettings` the demo hands it — a local mirror, so a
  review visit never edits the reader's settings.

  The action is a real `keydown` on the real recorder: pressing it, then typing
  the chord, is what a person does in Settings. The demo dispatches that same
  event, so the component's own `recordBinding` path runs — validation,
  conflict detection and the "read the binding back from settings" repaint all
  included. It never assigns a binding directly.

  Target row: `openPluginLauncher` is the eighth navigation group entry, and the
  group label is the group's first child, so the row is `:nth-child(9)`. That
  number is the only place this demo depends on a catalog order; `README.md`
  records it so a reorder is a one-line fix here.
*/
import { useEffect, useRef } from "react";
import type { AppSettings } from "@pi-desktop/shared";
import { KeyboardShortcutsSection } from "@renderer/components/settings/KeyboardShortcutsSection";
import { useDrivenState } from "../demo-state";
import type { DemoState } from "../fixtures";

type Keybindings = Record<string, string | null>;

const TARGET_ROW = ".shortcut-group:first-child .shortcut-row:nth-child(9)";

/** Selectors a scene may name, kept next to the markup they describe. */
export const SHORTCUT_SELECTORS = {
  row: TARGET_ROW,
  recorder: `${TARGET_ROW} .shortcut-recorder`,
  chip: `${TARGET_ROW} .shortcut-keybinding`,
  reset: `${TARGET_ROW} .shortcut-reset`,
  disable: `${TARGET_ROW} .shortcut-disable`,
} as const;

function keybindingsOf(value: unknown): Keybindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Keybindings = {};
  for (const [id, binding] of Object.entries(value as Record<string, unknown>)) {
    if (binding === null || typeof binding === "string") result[id] = binding;
  }
  return result;
}

/** The keyboard half of `keybindingFromEvent`, from the binding's own spelling. */
function chordOf(binding: string) {
  const parts = binding.split("+");
  const last = parts[parts.length - 1] ?? "K";
  const key = last.length === 1 ? last.toLowerCase() : last === "Space" ? " " : last;
  return {
    key,
    metaKey: parts.includes("Mod"),
    ctrlKey: parts.includes("Ctrl"),
    shiftKey: parts.includes("Shift"),
    altKey: parts.includes("Alt"),
  };
}

export function ShortcutStage({ state }: { state: DemoState }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [keybindings, setKeybindings] = useDrivenState<Keybindings>(
    keybindingsOf(state.keybindings),
  );
  const press = typeof state.press === "string" ? state.press : "";

  // One recorded chord per beat. The recorder is a real button: it is pressed
  // first, and the key event lands on it after React has painted the recording
  // state, so the component's own handler is the one that runs.
  useEffect(() => {
    if (!press) return;
    const timers: number[] = [];
    timers.push(
      window.setTimeout(() => {
        const recorder = rootRef.current?.querySelector<HTMLButtonElement>(
          SHORTCUT_SELECTORS.recorder,
        );
        if (!recorder) return;
        if (recorder.getAttribute("aria-pressed") !== "true") recorder.click();
        timers.push(
          window.setTimeout(() => {
            recorder.dispatchEvent(
              new KeyboardEvent("keydown", {
                ...chordOf(press),
                bubbles: true,
                cancelable: true,
              }),
            );
          }, 60),
        );
      }, 60),
    );
    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [press]);

  const saveSettings = async (patch: Partial<AppSettings>): Promise<void> => {
    if (patch.keybindings) setKeybindings(keybindingsOf(patch.keybindings));
  };

  return (
    <div className="demo-shortcut" ref={rootRef}>
      <KeyboardShortcutsSection
        settings={{ defaultMode: "agent", theme: "system", keybindings } as unknown as AppSettings}
        platform="darwin"
        saveSettings={saveSettings}
      />
    </div>
  );
}
