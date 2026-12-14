import { join } from "node:path";
import { isModeId } from "@pi-desktop/shared";
import { readModeBundleFile, writeModePreference } from "./mode-bundle-storage";

/** Preferences belong to the catalog, not a recipe, session or run snapshot. */
export function modeEnablement(root: string) {
  const dir = join(root, ".availability");
  function filename(id: string) {
    if (!isModeId(id)) throw Object.assign(new Error("Invalid mode id"), { errorCode: "MODE_ID_INVALID" });
    return `mode-${id}.json`;
  }
  async function enabled(id: string): Promise<boolean> {
    const file = await readModeBundleFile(dir, filename(id), 16);
    if (!file.problem && file.text === null) return true; // Existing installations have no preference.
    if (!file.problem && file.text?.trim() === "true") return true;
    if (!file.problem && file.text?.trim() === "false") return false;
    throw Object.assign(new Error(`Cannot read availability of mode "${id}": ${file.problem ?? "expected a boolean"}`), { errorCode: "MODE_PREFERENCE_INVALID" });
  }
  return {
    enabled,
    set: (id: string, value: boolean) => writeModePreference(dir, filename(id), value ? "true\n" : "false\n"),
    async assertEnabled(id: string) {
      if (!(await enabled(id))) throw Object.assign(new Error(`Mode "${id}" is disabled`), { errorCode: "MODE_DISABLED" });
    },
  };
}
