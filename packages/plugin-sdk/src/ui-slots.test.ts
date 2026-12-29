import { describe, expect, it } from "vitest";
import { validateManifest, slotRegistrationRefusal } from "./index.js";

const command = { id: "demo.run", title: "Run" };
const button = { id: "run", slot: "composerControl", position: "right", title: { en: "Run", "zh-CN": "执行" }, command: command.id };
const manifest = { schemaVersion: 1, id: "demo.lab", version: "1.0.0", name: "Lab", main: "main.js", permissions: [] };

describe("host UI and renderer demand", () => {
  it("accepts localized commands without renderer privilege, but not other commands or HTML", () => {
    const check = (uiSlots: unknown) => validateManifest({ ...manifest, contributes: { uiSlots, commands: [command] } });
    expect(check([button, { ...button, id: "menu", command: undefined, items: [{ title: "Run", command: command.id }] }]).ok).toBe(true);
    for (const id of ["builtin.settings", "extension:run"]) {
      expect(validateManifest({ ...manifest, contributes: { commands: [{ ...command, id }], uiSlots: [{ ...button, command: id }] } }).ok).toBe(false);
    }
    for (const bad of [null, [button, button], [{ ...button, html: "html" }], [{ ...button, command: "other" }],
      [{ ...button, slot: "toolCard" }], [{ ...button, slot: ["userAction"] }], [{ ...button, slot: { toString: null } }],
      [{ ...button, title: { en: "missing locale" } }], [{ ...button, items: [] }]]) {
      expect(check(bad).ok).toBe(false);
    }
  });

  it("activation only accepts owned keys on an authorized renderer", () => {
    const event = { slot: "blockRenderer", key: "demo.lab:chart" };
    const check = (rendererActivation: unknown, renderer?: string) => validateManifest({ ...manifest,
      renderer, permissions: ["renderer.extension"], contributes: { rendererActivation } });
    expect(check([event])).toMatchObject({ ok: false });
    expect(check([event, { slot: "composerTrigger", key: "#" }], "index.mjs").ok).toBe(true);
    for (const bad of [[], [event, event], [{ ...event, key: "other:chart" }], [{ slot: "toolCard", key: "read" }]]) {
      expect(check(bad, "index.mjs").ok).toBe(false);
    }
  });

  it("rejects executable filters, unknown predicates and competing component sources", () => {
    const entry = { slot: "entryExtra", load: async () => () => null };
    expect(slotRegistrationRefusal("demo.lab", entry, [])).toBeNull();
    for (const invalid of [{ when: () => true }, { when: { path: true } }, { component: () => null }, { visibility: "never" }]) {
      expect(slotRegistrationRefusal("demo.lab", { ...entry, ...invalid }, [])).not.toBeNull();
    }
  });
});
