import { describe, expect, it } from "vitest";
import { sidebarViews, workPanelViews } from "./plugin-views.js";

describe("plugin view placement split", () => {
  const views = [
    { ref: "a/docked", placement: "workPanel" as const },
    { ref: "a/page", placement: "sidebar" as const },
    { ref: "b/legacy" },
    { ref: "b/page", placement: "sidebar" as const },
  ];

  it("docks every view that is not a sidebar page, including legacy ones", () => {
    expect(workPanelViews(views).map((view) => view.ref)).toEqual(["a/docked", "b/legacy"]);
  });

  it("lists sidebar pages in the given order", () => {
    expect(sidebarViews(views).map((view) => view.ref)).toEqual(["a/page", "b/page"]);
  });
});
