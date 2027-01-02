import { describe, expect, expectTypeOf, it } from "vitest";
import {
  pluginMcpToolKey,
  pluginSkillId,
  pluginThemeId,
  pluginToolName,
  resolvePluginLocalizedString,
  validateContributions,
  validateManifest,
  LEGACY_FS_PERMISSIONS,
  MAX_GLOBAL_SHORTCUTS_PER_PLUGIN,
  MAX_RENDERER_ACTIONS_PER_PLUGIN,
  MAX_RENDERER_CALL_METHODS_PER_PLUGIN,
  PLUGIN_PERMISSIONS,
  PLUGIN_VIEW_ICONS,
  type PluginProviderContrib,
  type PluginManifest,
  type PluginToolExecContext,
  type PluginCompleteInput,
  type PluginCompleteResult,
  type PluginHostApi,
  type PluginViewContrib,
  type PluginViewLayoutRequest,
  type PluginViewPlacementEvent,
  type PluginViewPlacementRequest,
  type PluginRunInput,
  type PluginRunResult,
  type PluginRunControl,
  type PluginRunEvent,
  type PluginRunStatus,
} from "./index.js";

const base = { schemaVersion: 1, id: "demo.x", name: "X", version: "0.1.0", main: "main.js" };

it("keeps the plugin policy contract independent of the PTC execution path", () => {
  expectTypeOf<PluginToolExecContext["mode"]>().toEqualTypeOf<"agent" | "plan" | "goal" | undefined>();
});

it("exposes the headless run contract without changing one-shot completion", () => {
  const run = null as unknown as PluginHostApi["agent"]["run"];
  const input = { modelKey: "test/model", messages: [] } satisfies PluginRunInput;
  const checkCalls = (background: boolean, control: PluginRunControl) => {
    expectTypeOf(run(input)).toEqualTypeOf<Promise<PluginRunResult>>();
    expectTypeOf(run({ ...input, action: "start", background: false })).toEqualTypeOf<Promise<PluginRunResult>>();
    expectTypeOf(run({ ...input, background: true })).toEqualTypeOf<Promise<PluginRunStatus>>();
    expectTypeOf(run(control)).toEqualTypeOf<Promise<PluginRunStatus>>();
    expectTypeOf(run({ action: "send", runId: "run", messages: [{ role: "user", content: "continue" }] }))
      .toEqualTypeOf<Promise<PluginRunStatus>>();
    expectTypeOf(run({ ...input, background })).toEqualTypeOf<Promise<PluginRunResult | PluginRunStatus>>();
  };
  expectTypeOf(checkCalls).returns.toEqualTypeOf<void>();
  expectTypeOf<PluginHostApi["agent"]["complete"]>().toEqualTypeOf<
    (input: PluginCompleteInput) => Promise<PluginCompleteResult>
  >();
  expectTypeOf<PluginRunInput["thinkingLevel"]>().toEqualTypeOf<
    "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined
  >();
  expectTypeOf<PluginRunInput["onEvent"]>().toEqualTypeOf<((event: PluginRunEvent) => void) | undefined>();
  expectTypeOf<PluginRunEvent["type"]>().toEqualTypeOf<"text" | "turn" | "tool" | "state" | "delegate">();
  expectTypeOf<PluginRunControl["action"]>().toEqualTypeOf<"stop" | "pause" | "resume" | "status" | "send">();
  expectTypeOf<PluginRunStatus["acceptedMessageIds"]>().toEqualTypeOf<string[] | undefined>();
  expectTypeOf<PluginRunStatus["state"]>().toEqualTypeOf<"queued" | "running" | "paused" | "stopping" | "finished">();
  expectTypeOf<
    Pick<PluginToolExecContext, "agentId" | "agentRole" | "runId" | "projectId" | "toolCallId">
  >().toEqualTypeOf<{
    agentId?: string;
    agentRole?: string;
    runId?: string;
    projectId?: string;
    toolCallId?: string;
  }>();
  expectTypeOf<PluginRunResult>().toEqualTypeOf<{
    runId: string;
    sessionId?: string;
    saveError?: string;
    error?: {
      code: string;
      stage: "setup" | "context" | "model" | "validation" | "tool" | "finalize";
      retryable: boolean;
      toolName?: string;
      turn?: number;
    };
    recoveredToolErrors?: number;
    retryCount?: number;
    pendingMessageCount?: number;
    undeliveredMessageIds?: string[];
    text: string;
    stopReason: "completed" | "max_turns" | "max_tokens" | "timeout" | "denied" | "failed" | "cancelled";
    turns: number;
    toolCalls: number;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      incomplete: boolean;
    };
  }>();
});

it("exposes the placement and manifest layout contracts", () => {
  expectTypeOf<PluginViewLayoutRequest>().toEqualTypeOf<
    | { mode: "focus" | "split" | "exit" | "trial" }
    | { mode: "edit"; width?: number }
  >();
  expectTypeOf<PluginViewPlacementRequest>().toEqualTypeOf<{ placement: "docked" | "detached" }>();
  expectTypeOf<PluginViewPlacementEvent>().toEqualTypeOf<{ placement: "docked" | "detached" }>();
  expectTypeOf<Pick<PluginViewContrib, "layout" | "sidebarEntry" | "dockTarget">>().toEqualTypeOf<{
    layout?: "focus" | "wideSplit" | "split";
    sidebarEntry?: boolean;
    dockTarget?: string;
  }>();
  expectTypeOf<Extract<keyof PluginViewContrib, "wideSplit">>().toEqualTypeOf<never>();
});

it("types fs.projectRoot as a discriminated union", () => {
  const projectRoot = null as unknown as PluginHostApi["fs"]["projectRoot"];
  expectTypeOf<Parameters<typeof projectRoot>[0]>().toEqualTypeOf<
    | { kind: "workspace" }
    | { kind: "choose" }
    | { kind: "check"; id: string }
    | { kind: "release"; id: string }
  >();
  expectTypeOf<ReturnType<typeof projectRoot>>().toEqualTypeOf<
    Promise<{ id: string; path: string } | null>
  >();
});

describe("validateManifest", () => {
  it.each(["modelContext", "sessionContext"])("gates %s behind the model-context grant", (name) => {
    const input = { ...base, contributes: { [name]: true } };
    expect(validateManifest(input).error).toMatch(/agent.modelContext/);
    expect(validateManifest({ ...input, permissions: ["agent.modelContext"] }).ok).toBe(true);
    expect(validateManifest({ ...input, contributes: { [name]: false } }).ok).toBe(false);
  });
  it("accepts only an explicit data-free collaboration sidebar opt-in", () => {
    expect(validateManifest(base).ok).toBe(true);
    expect(validateManifest({ ...base, contributes: { sessionCollaborationSidebar: true } }).ok).toBe(true);
    for (const value of [false, null, "true", { component: "custom" }]) {
      expect(validateManifest({ ...base, contributes: { sessionCollaborationSidebar: value } }).error)
        .toMatch(/sessionCollaborationSidebar/);
    }
  });

  it("accepts and resolves English/Chinese panel titles", () => {
    const result = validateManifest({
      ...base,
      ui: { panel: "renderer/index.html", title: { en: "Hello", "zh-CN": "你好" } },
    });
    expect(result.ok).toBe(true);
    expect(resolvePluginLocalizedString(result.manifest?.ui?.title, "en-US")).toBe("Hello");
    expect(resolvePluginLocalizedString(result.manifest?.ui?.title, "zh-CN")).toBe("你好");
  });

  it("falls back to English for shell locales without a plugin translation", () => {
    const value = { en: "History", "zh-CN": "历史" };
    expect(resolvePluginLocalizedString(value, "zh-TW")).toBe("History");
    expect(resolvePluginLocalizedString(value, "zh-Hant")).toBe("History");
    expect(resolvePluginLocalizedString(value, "zh-CN")).toBe("历史");
  });

  it("requires both supported locales for localized panel titles", () => {
    expect(
      validateManifest({ ...base, ui: { title: { en: "Hello" } } }).error,
    ).toMatch(/zh-CN is required/);
  });

  it("validates the floating widget placement fields", () => {
    expect(validateManifest({ ...base, ui: { shape: "widget" } }).ok).toBe(true);
    expect(validateManifest({ ...base, ui: { shape: "panel" } }).ok).toBe(true);
    expect(validateManifest({ ...base, ui: { shape: "orb" } }).error).toMatch(
      /manifest\.ui\.shape/,
    );
    expect(
      validateManifest({ ...base, ui: { alwaysOnTop: "yes" } }).error,
    ).toMatch(/manifest\.ui\.alwaysOnTop must be a boolean/);
    expect(validateManifest({ ...base, ui: { resizable: 1 } }).error).toMatch(
      /manifest\.ui\.resizable must be a boolean/,
    );
    const widget = validateManifest({
      ...base,
      ui: {
        panel: "renderer/index.html",
        shape: "widget",
        alwaysOnTop: true,
        resizable: false,
      },
    });
    expect(widget.ok).toBe(true);
    expect(widget.manifest?.ui?.shape).toBe("widget");
    expect(widget.manifest?.ui?.alwaysOnTop).toBe(true);
    expect(widget.manifest?.ui?.resizable).toBe(false);
  });

  it("accepts the new contribution shapes", () => {
    const result = validateManifest({
      ...base,
      contributes: {
        skills: ["./skills/a.md", { path: "skills/b.md", id: "b", name: "B" }],
        themes: [{ id: "midnight", label: "Midnight", path: "themes/midnight.css", base: "dark" }],
        mcpServers: [{ id: "files", transport: "stdio", command: "mcp-files" }],
        services: [{ id: "watcher", autoRestart: true }],
        bus: { publish: ["notes.created"], subscribe: ["notes.**"] },
        sessionSources: [{ id: "legacy", label: { en: "Legacy", "zh-CN": "旧会话" } }],
      },
    });
    expect(result.ok).toBe(true);
  });

  it("rejects ids that would share another plugin's directory or partition", () => {
    for (const id of ["foo!bar", "foo/bar", "foo bar", "插件", ".", ".."]) {
      expect(validateManifest({ ...base, id })).toEqual({
        ok: false,
        error: "manifest.id may only contain letters, digits, '.', '-' and '_'",
      });
    }
    expect(validateManifest({ ...base, id: "e2e.foo." }).error).toBe("manifest.id must not end with '.'");
    for (const id of ["con", "NUL.plugin", "com1.x"]) {
      expect(validateManifest({ ...base, id }).error).toBe(
        "manifest.id must not start with a Windows device name",
      );
    }
    for (const id of [
      "foo_bar",
      "pi.browser",
      "io.github.b1eight.pi-desktop-claude-theme",
      "a..b",
      "console.tools",
      "com.example.x",
      "com10.x",
    ]) {
      expect(validateManifest({ ...base, id }).ok).toBe(true);
    }
  });

  it("accepts enabledByDefault as a boolean", () => {
    expect(validateManifest({ ...base, enabledByDefault: false }).ok).toBe(true);
    expect(validateManifest({ ...base, enabledByDefault: "no" }).error).toMatch(
      /enabledByDefault must be a boolean/,
    );
  });

  it("accepts author as a string or contact object plus homepage/repository", () => {
    expect(validateManifest({ ...base, author: "PI-Desktop" }).ok).toBe(true);
    expect(
      validateManifest({
        ...base,
        author: { name: "PI", email: "pi@example.com", url: "https://example.com" },
        homepage: "https://example.com",
        repository: "https://github.com/example/pi",
      }).ok,
    ).toBe(true);
    expect(validateManifest({ ...base, author: { email: "x" } }).error).toMatch(/author\.name/);
    expect(validateManifest({ ...base, author: 42 }).error).toMatch(/manifest\.author/);
    expect(validateManifest({ ...base, homepage: 7 }).error).toMatch(/homepage/);
    expect(validateManifest({ ...base, repository: "" }).error).toMatch(/repository/);
  });

  it("keeps main and ui.panel inside the plugin directory", () => {
    expect(validateManifest({ ...base, main: "../main.js" }).error).toMatch(/manifest\.main.*\.\./);
    expect(validateManifest({ ...base, main: "/abs/main.js" }).error).toMatch(/manifest\.main.*absolute/);
    expect(validateManifest({ ...base, main: "C:\\main.js" }).error).toMatch(/manifest\.main.*absolute/);
    expect(validateManifest({ ...base, ui: { panel: "../panel.html" } }).error).toMatch(
      /manifest\.ui\.panel.*\.\./,
    );
    expect(validateManifest({ ...base, ui: { panel: "/panel.html" } }).error).toMatch(
      /manifest\.ui\.panel.*absolute/,
    );
    expect(validateManifest({ ...base, ui: { panel: 3 } }).error).toMatch(/manifest\.ui\.panel/);
    expect(validateManifest({ ...base, ui: { panel: "renderer/index.html" } }).ok).toBe(true);
  });

  it("couples a renderer entry and its whitelists to renderer.extension", () => {
    const granted = { ...base, permissions: ["renderer.extension"] };
    expect(
      validateManifest({
        ...granted,
        renderer: "renderer/index.mjs",
        rendererActions: ["plugin.call", "demo.future-word"],
        rendererCallMethods: ["stats.summary"],
      }).ok,
    ).toBe(true);
    expect(validateManifest({ ...base, renderer: "renderer.js" }).error).toMatch(
      /renderer\.extension permission/,
    );
    expect(validateManifest({ ...granted, rendererActions: ["plugin.call"] }).error).toMatch(
      /require manifest\.renderer/,
    );
    // Empty whitelists declare nothing, exactly as host-core reads them.
    expect(validateManifest({ ...base, rendererActions: [] }).ok).toBe(true);
    expect(validateManifest({ ...granted, renderer: "../renderer.js" }).error).toMatch(
      /manifest\.renderer.*\.\./,
    );
    expect(validateManifest({ ...granted, renderer: "/abs/renderer.js" }).error).toMatch(
      /manifest\.renderer.*absolute/,
    );
    expect(validateManifest({ ...granted, renderer: "renderer.css" }).error).toMatch(
      /\.js or \.mjs module/,
    );
    expect(validateManifest({ ...granted, renderer: " " }).error).toMatch(/non-empty string/);
  });

  it("bounds the renderer whitelists", () => {
    const granted = { ...base, permissions: ["renderer.extension"], renderer: "renderer.js" };
    const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`);
    expect(
      validateManifest({
        ...granted,
        rendererActions: words(MAX_RENDERER_ACTIONS_PER_PLUGIN),
        rendererCallMethods: words(MAX_RENDERER_CALL_METHODS_PER_PLUGIN),
      }).ok,
    ).toBe(true);
    expect(
      validateManifest({ ...granted, rendererActions: words(MAX_RENDERER_ACTIONS_PER_PLUGIN + 1) })
        .error,
    ).toMatch(/rendererActions allows at most 16/);
    expect(
      validateManifest({
        ...granted,
        rendererCallMethods: words(MAX_RENDERER_CALL_METHODS_PER_PLUGIN + 1),
      }).error,
    ).toMatch(/rendererCallMethods allows at most 32/);
    expect(validateManifest({ ...granted, rendererCallMethods: ["ok", ""] }).error).toMatch(
      /rendererCallMethods must be an array of non-empty strings/,
    );
    expect(validateManifest({ ...granted, rendererActions: "plugin.call" }).error).toMatch(
      /rendererActions must be an array/,
    );
  });

  it("surfaces contribution errors", () => {
    expect(
      validateManifest({ ...base, contributes: { themes: [{ id: "a", label: "A", path: "a.json" }] } })
        .error,
    ).toMatch(/\.css file/);
    expect(validateManifest({ ...base, contributes: { skills: ["../escape.md"] } }).error).toMatch(
      /\.\./,
    );
    expect(
      validateManifest({
        ...base,
        contributes: { sessionSources: [{ id: "legacy" }, { id: "legacy" }] },
      }).error,
    ).toMatch(/duplicate session source/);
  });

  it("validates typed theme variables and data-only scenic Settings contributions", () => {
    expect(
      validateContributions({
        themes: [{
          id: "scenic",
          label: "Scenic",
          path: "themes/scenic.css",
          variables: [{ name: "--nexus-backdrop-blur", type: "length", unit: "px", min: 0, max: 20, default: 6 }],
        }],
        scenicThemes: {
          id: "scenic-themes",
          label: { en: "Scenic themes", "zh-CN": "风景主题" },
          description: { en: "Scenic cards", "zh-CN": "风景卡片" },
          icon: "palette",
          themes: [{
            themeId: "scenic",
            label: { en: "Scenic", "zh-CN": "风景" },
            description: { en: "Scenic card", "zh-CN": "风景卡片" },
            previewAsset: "assets/scenic.png",
          }],
        },
      }),
    ).toBeUndefined();
    expect(
      validateContributions({
        themes: [{ id: "scenic", label: "Scenic", path: "themes/scenic.css", variables: [{ name: "--pi-bg", type: "color", default: "#000000" }] }],
      }),
    ).toMatch(/variable declaration/);
  });

  it("validates host-rendered scenic Settings contributions", () => {
    const scenicThemes = {
      id: "nexus-scenic-themes",
      label: { en: "Nexus Scenic Themes", "zh-CN": "Nexus 风景主题" },
      description: { en: "Four scenic themes", "zh-CN": "四款风景主题" },
      icon: "palette" as const,
      themes: [{
        themeId: "twilight-mountains",
        label: { en: "Twilight Mountains", "zh-CN": "暮光山脉" },
        description: { en: "Twilight glass", "zh-CN": "暮光玻璃" },
        previewAsset: "assets/twilight-mountains.png",
      }],
    };
    expect(validateContributions({ scenicThemes })).toBeUndefined();
    expect(validateContributions({ scenicThemes: { ...scenicThemes, themes: [] } })).toMatch(/1 to 12 cards/);
    expect(validateContributions({ scenicThemes: { ...scenicThemes, themes: [{ ...scenicThemes.themes[0], previewAsset: "../escape.png" }] } })).toMatch(/previewAsset/);
    expect(validateContributions({ scenicThemes: { ...scenicThemes, themes: [{ ...scenicThemes.themes[0], label: "Twilight" as unknown as typeof scenicThemes.themes[number]["label"] }] } })).toMatch(/localized label/);
    expect(validateContributions({ scenicThemes: { ...scenicThemes, keywords: ["scenic" as unknown as { en: string; "zh-CN": string }] } })).toMatch(/keywords/);
  });
});

describe("validateContributions", () => {
  it("passes when absent", () => {
    expect(validateContributions(undefined)).toBeUndefined();
  });

  it("rejects duplicate ids", () => {
    expect(
      validateContributions({
        themes: [
          { id: "a", label: "A", path: "a.css" },
          { id: "a", label: "A2", path: "b.css" },
        ],
      }),
    ).toMatch(/duplicate theme id/);
    expect(
      validateContributions({ services: [{ id: "s" }, { id: "s" }] }),
    ).toMatch(/duplicate service id/);
    expect(
      validateContributions({
        mcpServers: [
          { id: "m", transport: "stdio", command: "x" },
          { id: "m", transport: "stdio", command: "y" },
        ],
      }),
    ).toMatch(/duplicate mcp server id/);
  });

  it("rejects invalid bus declarations", () => {
    expect(validateContributions({ bus: { publish: ["notes.*"] } })).toMatch(/valid topic/);
    expect(validateContributions({ bus: { subscribe: ["notes.**.x"] } })).toMatch(/not valid/);
  });

  it("rejects malformed skill and service entries", () => {
    expect(validateContributions({ skills: [{ path: "" } as never] })).toMatch(/need a path/);
    expect(validateContributions({ services: [{ id: "1bad" }] })).toMatch(/id must match/);
  });

  it("validates Composer transform declarations and their permission", () => {
    const transform = {
      id: "enhance",
      title: { en: "Enhance prompt", "zh-CN": "增强提示词" },
      undoTitle: { en: "Undo enhancement", "zh-CN": "撤销增强" },
    };
    expect(validateContributions({ composerTransforms: [transform] })).toBeUndefined();
    expect(
      validateContributions({ composerTransforms: [transform, transform] }),
    ).toMatch(/duplicate composer transform id/);
    expect(
      validateContributions({
        composerTransforms: [{ ...transform, title: undefined } as never],
      }),
    ).toMatch(/requires a title/);
    expect(
      validateManifest({ ...base, contributes: { composerTransforms: [transform] } }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("composer.transform permission") });
    expect(
      validateManifest({
        ...base,
        permissions: ["composer.transform"],
        contributes: { composerTransforms: [transform] },
      }).ok,
    ).toBe(true);
  });

  it("reports a null or malformed command entry instead of throwing", () => {
    expect(() => validateContributions({ commands: [null as never] })).not.toThrow();
    expect(validateContributions({ commands: [null as never] })).toMatch(/commands entries/);
    expect(validateContributions({ commands: [{ title: "No id" } as never] })).toMatch(/need an id/);
    expect(validateContributions({ commands: [{ id: "x.open" } as never] })).toMatch(/requires a title/);
    expect(
      validateContributions({
        commands: [
          { id: "x.open", title: "A" },
          { id: "x.open", title: "B" },
        ],
      }),
    ).toMatch(/duplicate command id/);
    const result = validateManifest({ ...base, contributes: { commands: [null] } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/commands entries/);
  });

  it("accepts plugin-local shortcut settings and rejects undeclared commands", () => {
    expect(
      validateContributions({
        commands: [{ id: "demo.open", title: "Open" }],
        settings: [
          {
            key: "openShortcut",
            title: "Open shortcut",
            type: "shortcut",
            default: "Mod+Shift+O",
            command: "demo.open",
            scope: "plugin",
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      validateContributions({
        settings: [
          { key: "openShortcut", title: "Open shortcut", type: "shortcut", command: "demo.open" },
        ],
      }),
    ).toMatch(/undeclared command/);
  });
});

describe("contributes.views", () => {
  const view = { id: "changes", title: "Changes", entry: "views/changes.html" };

  it("accepts plain and localized titles, icons, and order", () => {
    expect(
      validateContributions({
        views: [
          view,
          {
            id: "history",
            title: { en: "History", "zh-CN": "历史" },
            icon: "clock",
            entry: "views/history.html",
            order: 10,
          },
        ],
      }),
    ).toBeUndefined();
  });

  it("requires an id, a title, and an entry", () => {
    expect(validateContributions({ views: [{ ...view, id: "1bad" }] })).toMatch(/views id/);
    expect(validateContributions({ views: [{ ...view, title: undefined as never }] })).toMatch(
      /requires a title/,
    );
    expect(validateContributions({ views: [{ ...view, title: "  " }] })).toMatch(
      /requires a title/,
    );
    expect(validateContributions({ views: [{ ...view, entry: "" }] })).toMatch(
      /requires an entry/,
    );
  });

  it("requires an explicit boolean for transcript selection", () => {
    expect(validateContributions({
      views: [{ ...view, acceptsTranscriptSelection: true }],
    })).toBeUndefined();
    expect(validateContributions({
      views: [{ ...view, acceptsTranscriptSelection: "true" as never }],
    })).toMatch(/acceptsTranscriptSelection must be a boolean/);
  });

  it("accepts focus, wideSplit and split layouts only on work panel views", () => {
    for (const layout of ["focus", "wideSplit", "split"] as const) {
      expect(validateContributions({ views: [{ ...view, layout }] })).toBeUndefined();
      expect(
        validateContributions({ views: [{ ...view, placement: "workPanel", layout }] }),
      ).toBeUndefined();
    }
    const shortcut = { ...view, layout: "focus" as const, sidebarEntry: true };
    expect(validateContributions({ views: [shortcut] })).toBeUndefined();
    for (const invalid of [{ layout: "wide" }, { layout: true }, { layout: null }, { sidebarEntry: 1 }]) {
      expect(validateContributions({ views: [{ ...view, ...invalid } as never] })).toMatch(
        /layout must be one of|sidebarEntry must be a boolean/,
      );
    }
    for (const invalid of [
      { placement: "sidebar", layout: "focus" },
      { placement: "sidebar", layout: "wideSplit" },
      { placement: "sidebar", layout: "split" },
      { placement: "sidebar", sidebarEntry: true },
    ]) {
      expect(validateContributions({ views: [{ ...view, ...invalid } as never] })).toMatch(
        /layout and sidebarEntry require workPanel placement/,
      );
    }
  });

  it("validates view placement and scope", () => {
    expect(validateContributions({ views: [{ ...view, placement: "sidebar" }] })).toBeUndefined();
    for (const scope of ["global", "project", "session"] as const) {
      expect(validateContributions({ views: [{ ...view, scope }] })).toBeUndefined();
      expect(validateContributions({ views: [{ ...view, placement: "sidebar", scope }] })).toBeUndefined();
    }
    expect(validateContributions({ views: [{ ...view, placement: "composer" as never }] })).toMatch(
      /placement must be one of/,
    );
    expect(validateContributions({ views: [{ ...view, scope: "window" as never }] })).toMatch(
      /scope must be one of: global, project, session/,
    );
  });

  it("keeps sidebar pages out of the transcript selection menu", () => {
    expect(
      validateContributions({ views: [{ ...view, placement: "sidebar", acceptsTranscriptSelection: true }] }),
    ).toMatch(/cannot accept transcript selection in the sidebar/);
    expect(
      validateContributions({ views: [{ ...view, placement: "workPanel", acceptsTranscriptSelection: true }] }),
    ).toBeUndefined();
  });

  it("allows dockTarget only on sidebar views, as another local view id", () => {
    const sidebar = {
      id: "side",
      title: "Side",
      entry: "views/side.html",
      placement: "sidebar" as const,
    };
    expect(
      validateContributions({ views: [view, { ...sidebar, dockTarget: "changes" }] }),
    ).toBeUndefined();
    // The target is resolved by the host, not checked across entries here.
    expect(
      validateContributions({ views: [view, { ...sidebar, dockTarget: "notDeclared" }] }),
    ).toBeUndefined();
    expect(
      validateContributions({
        views: [view, { ...sidebar, placement: "workPanel", dockTarget: "changes" }],
      }),
    ).toMatch(/dockTarget is only supported in the sidebar/);
    expect(
      validateContributions({
        views: [view, { ...sidebar, placement: undefined, dockTarget: "changes" }],
      }),
    ).toMatch(/dockTarget is only supported in the sidebar/);
    for (const dockTarget of ["", "1bad", "other/view", "pi.other/view", null, 7]) {
      expect(
        validateContributions({
          views: [view, { ...sidebar, dockTarget: dockTarget as never }],
        }),
      ).toMatch(/dockTarget must be a valid view id of this plugin/);
    }
    expect(
      validateContributions({ views: [view, { ...sidebar, dockTarget: "side" }] }),
    ).toMatch(/dockTarget cannot point to itself/);
  });

  it("requires both locales for a localized title", () => {
    expect(
      validateContributions({ views: [{ ...view, title: { en: "Changes" } as never }] }),
    ).toMatch(/zh-CN is required/);
  });

  it("rejects duplicate ids and escaping entry paths", () => {
    expect(validateContributions({ views: [view, view] })).toMatch(/duplicate view id/);
    expect(
      validateContributions({ views: [{ ...view, entry: "../outside.html" }] }),
    ).toMatch(/\.\./);
    expect(
      validateContributions({ views: [{ ...view, entry: "/etc/passwd" }] }),
    ).toMatch(/absolute path/);
  });

  it("accepts an unknown icon token, because it degrades to a letter tile", () => {
    expect(
      validateContributions({ views: [{ ...view, icon: "not-a-real-icon" }] }),
    ).toBeUndefined();
    expect(PLUGIN_VIEW_ICONS).toContain("diff");
    expect(new Set(PLUGIN_VIEW_ICONS).size).toBe(PLUGIN_VIEW_ICONS.length);
  });
});

describe("naming helpers", () => {
  it("keeps the forced plugin tool prefix", () => {
    expect(pluginToolName("demo.hello", "echo-text")).toBe("plugin_demo_hello_echo_text");
    expect(pluginToolName("demo.hello", pluginMcpToolKey("files", "read_file"))).toBe(
      "plugin_demo_hello_files_read_file",
    );
  });

  it("namespaces skills and themes by plugin", () => {
    expect(pluginSkillId("demo.hello", "release")).toBe("demo.hello/release");
    expect(pluginThemeId("demo.hello", "midnight")).toBe("plugin:demo.hello:midnight");
  });
});

describe("planSafeActions contract (ADR 0211)", () => {
  it("accepts a planSafeActions list on a manifest agentTool", () => {
    const result = validateManifest({
      ...base,
      contributes: {
        agentTools: [
          {
            name: "Browser",
            description: "browser tool",
            risk: "medium",
            planSafeActions: ["navigate", "snapshot"],
            schema: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["navigate", "snapshot", "click"] },
              },
              required: ["action"],
            },
          },
        ],
      },
    });
    expect(result.ok).toBe(true);
  });

  it("treats an absent planSafeActions as plan-denied", () => {
    const result = validateManifest({
      ...base,
      contributes: {
        agentTools: [
          {
            name: "Browser",
            description: "browser tool",
            schema: {
              type: "object",
              properties: { action: { type: "string", enum: ["navigate"] } },
            },
          },
        ],
      },
    });
    expect(result.ok).toBe(true);
  });
});

describe("contributed theme assets and window appearance", () => {
  it("accepts whitelisted package-relative and absolute asset lists", () => {
    expect(
      validateContributions({
        themes: [
          {
            id: "midnight",
            label: "Midnight",
            path: "a.css",
            assets: ["assets/bg.png", "fonts/ui.woff2", "assets/sheen.svg", "C:/art/external.png"],
          },
        ],
      }),
    ).toBeUndefined();
  });

  it("rejects an escape, an unknown scheme or a wrong extension", () => {
    for (const asset of [
      "../bg.png",
      "art/../bg.png",
      "C:/art/../bg.png",
      "C:/art/bg.gif",
      "https://x/bg.png",
      "",
    ]) {
      expect(
        validateContributions({
          themes: [{ id: "midnight", label: "Midnight", path: "a.css", assets: [asset] }],
        }),
      ).toMatch(/asset/);
    }
  });

  it("rejects the same asset declared twice", () => {
    expect(
      validateContributions({
        themes: [
          {
            id: "m",
            label: "M",
            path: "a.css",
            assets: ["assets/bg.png", "./assets/bg.png", "C:/art/external.png", "file:///C:/art/external.png"],
          },
        ],
      }),
    ).toMatch(/twice/);
  });

  it("accepts #rrggbb and #rrggbbaa window backgrounds", () => {
    expect(
      validateContributions({
        windowAppearance: { backgroundColor: { light: "#ffffff", dark: "#0d1424cc" } },
      }),
    ).toBeUndefined();
    expect(validateContributions({ windowAppearance: {} })).toBeUndefined();
    expect(validateContributions({ windowAppearance: { cornerRadius: 4 } })).toBeUndefined();
  });

  it("bounds the native window corner radius", () => {
    for (const cornerRadius of [-1, 1.5, 25, "4"]) {
      expect(validateContributions({ windowAppearance: { cornerRadius } } as never))
        .toMatch(/cornerRadius/);
    }
    expect(validateContributions({ windowAppearance: { cornerRadius: 0 } })).toBeUndefined();
    expect(validateContributions({ windowAppearance: { cornerRadius: 24 } })).toBeUndefined();
  });

  it("rejects a window background that is not #rrggbb or #rrggbbaa", () => {
    for (const color of ["#fff", "0d1424", "#0d1424z", "#0d1424ccc"]) {
      expect(
        validateContributions({ windowAppearance: { backgroundColor: { dark: color } } }),
      ).toMatch(/backgroundColor/);
    }
    expect(
      validateContributions({ windowAppearance: { backgroundColor: "dark" } } as never),
    ).toMatch(/backgroundColor/);
    expect(validateContributions({ windowAppearance: [] } as never)).toMatch(/windowAppearance/);
  });

  it("requires ui.window.appearance for a declared window background", () => {
    const contributes = { windowAppearance: { backgroundColor: { dark: "#0d1424" } } };
    expect(validateManifest({ ...base, contributes }).error).toMatch(
      /ui\.window\.appearance permission/,
    );
    expect(
      validateManifest({ ...base, permissions: ["ui.window.appearance"], contributes }).ok,
    ).toBe(true);
    const radiusOnly = { windowAppearance: { cornerRadius: 4 } };
    expect(validateManifest({ ...base, contributes: radiusOnly }).error).toMatch(
      /ui\.window\.appearance permission/,
    );
    expect(
      validateManifest({ ...base, permissions: ["ui.window.appearance"], contributes: radiusOnly }).ok,
    ).toBe(true);
  });
});

describe("contributes.globalShortcuts", () => {
  const command = { id: "voice.pushToTalk", title: "Push to talk" };
  const withShortcuts = (globalShortcuts: unknown) =>
    ({ commands: [command], globalShortcuts }) as never;

  it("accepts a declared shortcut with a dotted id and a default", () => {
    const result = validateManifest({
      ...base,
      permissions: ["keyboard.globalShortcut"],
      contributes: withShortcuts([
        { id: "voice.pushToTalk", command: "voice.pushToTalk", default: "Alt+Space" },
      ]),
    });
    expect(result.ok).toBe(true);
    expect(result.manifest?.contributes?.globalShortcuts).toEqual([
      { id: "voice.pushToTalk", command: "voice.pushToTalk", default: "Alt+Space" },
    ]);
  });

  it("requires the keyboard.globalShortcut permission", () => {
    expect(
      validateManifest({
        ...base,
        contributes: withShortcuts([{ id: "voice.pushToTalk", command: "voice.pushToTalk" }]),
      }).error,
    ).toMatch(/globalShortcuts requires the keyboard\.globalShortcut permission/);
  });

  it("accepts an empty list without the permission, because nothing is registered", () => {
    expect(validateManifest({ ...base, contributes: withShortcuts([]) }).ok).toBe(true);
  });

  it("rejects a command that contributes.commands never declares", () => {
    expect(
      validateContributions(withShortcuts([{ id: "voice.pushToTalk", command: "voice.other" }])),
    ).toMatch(/undeclared command/);
  });

  it("rejects a duplicate id", () => {
    expect(
      validateContributions(
        withShortcuts([
          { id: "voice.pushToTalk", command: "voice.pushToTalk" },
          { id: "voice.pushToTalk", command: "voice.pushToTalk", default: "F2" },
        ]),
      ),
    ).toMatch(/duplicate global shortcut id/);
  });

  it("rejects ids outside the dotted id grammar", () => {
    for (const id of ["1voice", "voice push"]) {
      expect(validateContributions(withShortcuts([{ id, command: "voice.pushToTalk" }]))).toMatch(
        /globalShortcuts entries need an id/,
      );
    }
  });

  it("rejects a default the shortcut grammar cannot parse", () => {
    for (const value of ["Ctrl+", "Alt+Ctrl", "NopeBig", 42]) {
      expect(
        validateContributions(
          withShortcuts([{ id: "voice.pushToTalk", command: "voice.pushToTalk", default: value }]),
        ),
      ).toMatch(/invalid default/);
    }
  });

  it("caps the list at MAX_GLOBAL_SHORTCUTS_PER_PLUGIN entries", () => {
    const shortcuts = Array.from({ length: MAX_GLOBAL_SHORTCUTS_PER_PLUGIN + 1 }, (_, index) => ({
      id: `voice.slot${index}`,
      command: "voice.pushToTalk",
    }));
    expect(validateContributions(withShortcuts(shortcuts))).toMatch(
      new RegExp(`globalShortcuts is limited to ${MAX_GLOBAL_SHORTCUTS_PER_PLUGIN} entries`),
    );
    expect(
      validateContributions(withShortcuts(shortcuts.slice(0, MAX_GLOBAL_SHORTCUTS_PER_PLUGIN))),
    ).toBeUndefined();
  });
});

describe("contributes.launcherTriggers", () => {
  it("types a declared trigger and keeps it on the parsed manifest", () => {
    const contributes: NonNullable<PluginManifest["contributes"]> = {
      launcherTriggers: [
        {
          id: "calculator",
          pattern: "^[0-9+\\-*/(). ]+$",
          title: { en: "Calculator", "zh-CN": "计算器" },
        },
        { id: "kilometres", pattern: "^\\d+\\s*km$", flags: "iu", title: "Kilometres" },
      ],
    };
    expect(validateContributions(contributes)).toBeUndefined();
    const result = validateManifest({ ...base, permissions: ["ui.panel"], contributes });
    expect(result.ok).toBe(true);
    expect(result.manifest?.contributes?.launcherTriggers).toEqual(contributes.launcherTriggers);
  });
});

describe("PLUGIN_PERMISSIONS", () => {
  it("declares the capability permissions and stays unique", () => {
    for (const permission of [
      "ui.theme",
      "ui.window.appearance",
      "ui.view",
      "mcp.server.local",
      "mcp.server.remote",
      "background.service",
      "bus.publish",
      "bus.subscribe",
      "agent.prompt.inject",
      "agent.complete",
      "agent.run.mcp",
      "agent.run",
      "agent.run.session",
      "agent.run.project",
      "agent.run.project.write",
      "agent.run.tools",
      "agent.run.delegate",
      "composer.transform",
      "composer.suggest",
      "models.list",
      "project.create",
      "session.read",
      "session.artifacts.read",
      "session.artifacts.preview",
      "session.autoTitle",
      "usage.read",
      "fs.read",
      "fs.write",
      "fs.delete",
      "browser.cdp",
      "audio.capture.background",
      "audio.playback.background",
      "speech.adapter.register",
      "keyboard.globalShortcut",
      "net.websocket",
    ]) {
      expect(PLUGIN_PERMISSIONS).toContain(permission);
    }
    expect(new Set(PLUGIN_PERMISSIONS).size).toBe(PLUGIN_PERMISSIONS.length);
  });

  it("no longer advertises the unscoped workspace-wide fs names", () => {
    for (const legacy of Object.keys(LEGACY_FS_PERMISSIONS)) {
      expect(PLUGIN_PERMISSIONS).not.toContain(legacy);
    }
  });
});

describe("validateManifest net.domains", () => {
  it("accepts an omitted or well-formed allowlist", () => {
    expect(validateManifest(base).ok).toBe(true);
    expect(
      validateManifest({ ...base, net: { domains: ["api.github.com", "*.example.com"] } }).ok,
    ).toBe(true);
  });

  it("rejects a malformed allowlist at install instead of at call time", () => {
    for (const net of [
      { domains: "api.github.com" },
      { domains: ["*"] },
      { domains: ["https://api.github.com"] },
    ]) {
      const result = validateManifest({ ...base, net });
      expect(result.ok, JSON.stringify(net)).toBe(false);
      expect(result.error).toMatch(/^manifest\.net\.domains/);
    }
    expect(validateManifest({ ...base, net: [] }).ok).toBe(false);
  });
});

describe("validateManifest fs scope", () => {
  it("accepts a scoped policy backed by its permissions", () => {
    expect(
      validateManifest({
        ...base,
        permissions: ["fs.read", "fs.write", "fs.delete"],
        fs: {
          read: { scope: ["**/*"] },
          write: { scope: ["docs/**"] },
          delete: { own: true, scope: ["dist/**"] },
        },
      }).ok,
    ).toBe(true);
  });

  it("rejects a write or delete scope that covers the whole root", () => {
    const result = validateManifest({
      ...base,
      permissions: ["fs.write"],
      fs: { write: { scope: ["**/*"] } },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^manifest\.fs\.write\.scope/);
  });

  it("rejects a scope whose permission was never declared", () => {
    const result = validateManifest({ ...base, fs: { write: { scope: ["docs/**"] } } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/needs the fs\.write permission/);
  });

  it("accepts a legacy permission name as the scope's backing", () => {
    // The old name still resolves to fs.read, so an author can add scope
    // before renaming and neither step breaks on its own.
    expect(
      validateManifest({
        ...base,
        permissions: ["fs.read.workspace"],
        fs: { read: { scope: ["docs/**"] } },
      }).ok,
    ).toBe(true);
  });
});

describe("contributes.agentExtensions", () => {
  const base = { schemaVersion: 1, id: "demo.ax", name: "AX", version: "0.1.0", main: "main.js" };

  it("accepts only versioned, unique context strategies owned by a trusted extension", () => {
    const strategy = { id: "notes", name: "Notes", apiVersion: 1 };
    const check = (contextStrategies: unknown, agentExtensions = ["agent.ts"]) => validateManifest({
      ...base, permissions: ["agent.extension"], contributes: { contextStrategies, agentExtensions },
    }).ok;
    expect(check([strategy])).toBe(true);
    expect(check([strategy], [])).toBe(false);
    expect(check([strategy, strategy])).toBe(false);
    for (const patch of [{ apiVersion: 2 }, { id: "x/y" }, { name: " " }, { description: 42 }]) {
      expect(check([{ ...strategy, ...patch }])).toBe(false);
    }
  });

  it("accepts relative .ts/.js entries when agent.extension is declared", () => {
    const result = validateManifest({
      ...base,
      permissions: ["agent.extension"],
      contributes: { agentExtensions: ["src/index.ts", "lib/hooks.mjs"] },
    });
    expect(result.ok).toBe(true);
    expect(result.manifest?.contributes?.agentExtensions).toEqual(["src/index.ts", "lib/hooks.mjs"]);
  });

  it("rejects entries without the permission, outside the plugin, non-script, or too many", () => {
    expect(validateManifest({ ...base, contributes: { agentExtensions: ["src/index.ts"] } }).error).toMatch(
      /agent\.extension permission/,
    );
    const perm = { ...base, permissions: ["agent.extension"] };
    expect(validateManifest({ ...perm, contributes: { agentExtensions: ["../out.ts"] } }).ok).toBe(false);
    expect(validateManifest({ ...perm, contributes: { agentExtensions: ["notes.md"] } }).error).toMatch(/\.ts or \.js/);
    expect(
      validateManifest({ ...perm, contributes: { agentExtensions: Array.from({ length: 9 }, (_, i) => `e${i}.ts`) } })
        .error,
    ).toMatch(/at most/);
    expect(PLUGIN_PERMISSIONS).toContain("agent.extension");
  });
});

describe("contributes.providers", () => {
  const base = { schemaVersion: 1, id: "demo.providers", name: "P", version: "0.1.0", main: "main.js" };
  // Annotated so a deliberate bad value in one test does not widen the literal
  // type for every other call.
  const provider: PluginProviderContrib = {
    id: "demo",
    name: "Demo",
    baseUrl: "https://api.example.com/v1",
    apiStyle: "chat_completions",
    authKind: "api_key",
    models: [
      { id: "demo-large", name: "Demo Large", contextWindow: 200000, maxTokens: 8192 },
      { id: "demo-small" },
    ],
  };

  it("accepts a declaration when provider.register is declared", () => {
    const result = validateManifest({
      ...base,
      permissions: ["provider.register"],
      contributes: { providers: [provider] },
    });
    expect(result.ok).toBe(true);
    expect(result.manifest?.contributes?.providers?.[0]?.id).toBe("demo");
    expect(result.manifest?.contributes?.providers?.[0]?.models).toHaveLength(2);
  });

  it("accepts a custom or localized Add Service category", () => {
    const permission = { ...base, permissions: ["provider.register"] };
    expect(
      validateManifest({
        ...permission,
        contributes: { providers: [{ ...provider, category: "Community" }] },
      }).ok,
    ).toBe(true);
    expect(
      validateManifest({
        ...permission,
        contributes: {
          providers: [{
            ...provider,
            category: { en: "Community", "zh-CN": "公益站" },
          }],
        },
      }).ok,
    ).toBe(true);
    expect(
      validateManifest({
        ...permission,
        contributes: { providers: [{ ...provider, category: { en: "Community" } as never }] },
      }).error,
    ).toMatch(/category\.zh-CN is required/);
    expect(
      validateManifest({
        ...permission,
        contributes: { providers: [{ ...provider, category: "  " }] },
      }).error,
    ).toMatch(/category must not be empty/);
    expect(
      validateManifest({
        ...permission,
        contributes: {
          providers: [{
            ...provider,
            category: { en: "", "zh-CN": "公益站" },
          }],
        },
      }).error,
    ).toMatch(/category\.en is required/);
    expect(
      validateManifest({
        ...permission,
        contributes: { providers: [{ ...provider, category: "c".repeat(129) }] },
      }).error,
    ).toMatch(/category must be at most 128 characters/);
    expect(
      validateManifest({
        ...permission,
        contributes: {
          providers: [{
            ...provider,
            category: { en: "Community", "zh-CN": "公".repeat(129) },
          }],
        },
      }).error,
    ).toMatch(/category\.zh-CN must be at most 128 characters/);
  });

  it("accepts a short localized introduction and rejects malformed or oversized copy", () => {
    expect(validateContributions({ providers: [{
      ...provider,
      description: { en: "A community API.", "zh-CN": "社区公益 API 服务。" },
    }] })).toBeUndefined();
    expect(validateContributions({ providers: [{
      ...provider,
      description: { en: "A community API." } as never,
    }] })).toMatch(/description\.zh-CN is required/);
    expect(validateContributions({ providers: [{
      ...provider,
      description: "x".repeat(281),
    }] })).toMatch(/description must be at most 280 characters/);
  });

  it("rejects a declaration without the provider.register permission", () => {
    expect(validateManifest({ ...base, contributes: { providers: [provider] } }).error).toMatch(
      /provider\.register permission/,
    );
    expect(PLUGIN_PERMISSIONS).toContain("provider.register");
  });

  it("rejects an unsupported apiStyle or authKind", () => {
    const perm = { ...base, permissions: ["provider.register"] };
    expect(
      validateManifest({
        ...perm,
        contributes: { providers: [{ ...provider, apiStyle: "grpc" as never }] },
      }).error,
    ).toMatch(/unsupported apiStyle/);
    expect(
      validateManifest({
        ...perm,
        contributes: { providers: [{ ...provider, authKind: "basic" as never }] },
      }).error,
    ).toMatch(/unsupported authKind/);
  });

  it("validates endpoint, model counts, ids, empty dynamic lists and unlimited providers", () => {
    expect(
      validateContributions({
        providers: [{ ...provider, baseUrl: "file:///etc/passwd" }],
      }),
    ).toMatch(/http\(s\) URL/);
    expect(validateContributions({ providers: [{ ...provider, models: [] }] })).toBeUndefined();
    expect(validateContributions({ providers: [{ ...provider, authKind: "oauth", models: [] }] }))
      .toMatch(/may omit models only for an API-key provider/);
    expect(
      validateContributions({
        providers: [{ ...provider, models: [{ id: "m" }, { id: "m" }] }],
      }),
    ).toMatch(/declares model m twice/);
    expect(validateContributions({ providers: [{ ...provider, id: "1bad" }] })).toMatch(
      /id is missing or invalid/,
    );
    expect(validateContributions({ providers: [provider, provider] })).toMatch(
      /duplicate provider declaration id/,
    );
    expect(
      validateContributions({
        providers: Array.from({ length: 24 }, (_, index) => ({ ...provider, id: `p${index}` })),
      }),
    ).toBeUndefined();
    expect(
      validateContributions({
        providers: [{ ...provider, models: [{ id: "" }] }],
      }),
    ).toMatch(/without a valid id/);
  });

  it("validates thinking-level fields and optional reasoning-effort support", () => {
    const perm = { ...base, permissions: ["provider.register"] };
    for (const supportsReasoningEffort of [undefined, true, false]) {
      expect(validateContributions({ providers: [{
        ...provider,
        models: [{ ...provider.models[0], supportsReasoningEffort }],
      }] })).toBeUndefined();
    }
    expect(validateContributions({ providers: [{
      ...provider,
      models: [{ ...provider.models[0], supportsReasoningEffort: "true" as never }],
    }] })).toMatch(/supportsReasoningEffort must be a boolean/);
    expect(
      validateManifest({
        ...perm,
        contributes: {
          providers: [
            { ...provider, models: [{ ...provider.models[0], thinkingLevels: "high" as never }] },
          ],
        },
      }).error,
    ).toMatch(/thinkingLevels must be an array of strings/);
    expect(
      validateManifest({
        ...perm,
        contributes: {
          providers: [
            { ...provider, models: [{ ...provider.models[0], thinkingLevels: ["high", 7] as never }] },
          ],
        },
      }).error,
    ).toMatch(/thinkingLevels must be an array of strings/);
    expect(
      validateManifest({
        ...perm,
        contributes: {
          providers: [
            { ...provider, models: [{ ...provider.models[0], defaultThinkingLevel: 7 as never }] },
          ],
        },
      }).error,
    ).toMatch(/defaultThinkingLevel must be a string/);
    expect(
      validateManifest({
        ...perm,
        contributes: { providers: [{ ...provider, models: [{ ...provider.models[0], allowEmptyThinkingSignature: "yes" as never }] }] },
      }).error,
    ).toMatch(/allowEmptyThinkingSignature must be a boolean/);
  });
  it("requires provider.oauth and accepts a declared OAuth provider", () => {
    const oauthProvider: PluginProviderContrib = {
      ...provider,
      authKind: "oauth",
      oauth: { loginLabel: "Continue in browser", isSubscription: true },
    };
    expect(
      validateManifest({
        ...base,
        permissions: ["provider.register"],
        contributes: { providers: [oauthProvider] },
      }).error,
    ).toMatch(/OAuth providers require the provider.oauth permission/);
    expect(
      validateManifest({
        ...base,
        permissions: ["provider.register", "provider.oauth"],
        contributes: { providers: [oauthProvider] },
      }).ok,
    ).toBe(true);
    expect(
      validateContributions({
        providers: [{ ...oauthProvider, oauth: { label: "Demo" } } as never],
      }),
    ).toMatch(/oauth has unsupported field label/);
    expect(PLUGIN_PERMISSIONS).toContain("provider.oauth");
  });

  it("requires a name", () => {
    expect(validateContributions({ providers: [{ ...provider, name: "  " }] })).toMatch(
      /requires a name/,
    );
  });
});

describe("manifest i18n", () => {
  it("keeps a per-locale display block on the manifest", () => {
    const result = validateManifest({
      ...base,
      description: "小清新待办",
      i18n: {
        en: { name: "Todo List", description: "A calm todo list" },
        "zh-CN": {
          name: "小清新待办",
          description: "轻盈的待办清单",
          safetyNotes: "只读写自己的数据",
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(result.manifest?.i18n?.en.name).toBe("Todo List");
    expect(result.manifest?.i18n?.["zh-CN"].name).toBe("小清新待办");
  });

  it("accepts a partial block, which falls back per field", () => {
    expect(validateManifest({ ...base, i18n: { en: { name: "Hello" } } }).ok).toBe(true);
    // A locale the shell does not read, and an unknown display field, are the
    // author's business rather than a load failure.
    expect(validateManifest({ ...base, i18n: { ja: { name: "ハロー" } } }).ok).toBe(true);
    expect(
      validateManifest({ ...base, i18n: { en: { name: "Hello", tagline: "x" } } as never }).ok,
    ).toBe(true);
  });

  it("refuses a malformed block", () => {
    expect(validateManifest({ ...base, i18n: [] as never }).error).toMatch(
      /manifest\.i18n must be an object/,
    );
    expect(validateManifest({ ...base, i18n: { "zh-CN": "小清新待办" } as never }).error).toMatch(
      /manifest\.i18n\.zh-CN must be an object/,
    );
    expect(validateManifest({ ...base, i18n: { en: { name: 7 } } as never }).error).toMatch(
      /manifest\.i18n\.en\.name must be a string/,
    );
  });
});
