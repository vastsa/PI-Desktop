export const scenes = ["chat", "tools", "sidebar", "markdown", "code", "home", "settings", "composer", "workspace", "dialog", "menu"] as const;
export type Scene = typeof scenes[number];
export type Request = {
  action: "render" | "inspect" | "components" | "hitTest" | "interact";
  css?: string;
  approvedAssets?: string[];
  base?: "light" | "dark";
  scene?: Scene;
  component?: string;
  states?: string[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};

const pointer = ["hover", "focus", "active"];
const tool = ["expanded", "collapsed", "running", "success", "error", "denied"];
function entry(id: string, label: string, selector: string, type: string, scene: Scene, states: string[] = [], parent?: string) {
  return { id, label, selector, type, scene, states, parent };
}

// These selectors are also valid in the application, without preview instrumentation.
export const catalog = [
  entry("sidebar.session", "Session", ".thread-item", "row", "sidebar", [...pointer, "selected", "pinned", "running", "archived"]),
  entry("sidebar.session.title", "Session title", ".thread-item-title", "text", "sidebar", [], "sidebar.session"),
  entry("sidebar.nav", "Navigation", ".sidebar-primary-item", "button", "sidebar", pointer),
  entry("chat.tool", "Tool call", ".tool-row", "disclosure", "tools", [...tool, "hover"]),
  entry("chat.tool.header", "Tool header", ".tool-row-header", "button", "tools", [...tool, ...pointer], "chat.tool"),
  entry("chat.tool.content", "Tool output", ".tool-row-body", "content", "tools", ["expanded"], "chat.tool"),
  entry("chat.tool.status", "Tool status", ".tool-row-state, .tool-row-status, .tool-row .tool-spinner", "status", "tools", tool.slice(2), "chat.tool.header"),
  entry("chat.message.user", "User message", ".message-row.user", "message", "chat", ["hover"]),
  entry("chat.message.assistant", "Assistant message", ".message-row.assistant", "message", "chat", ["hover"]),
  entry("composer", "Composer", ".composer-shell", "group", "composer", ["focus", "hover", "disabled"]),
  entry("composer.input", "Message input", ".composer-input", "textbox", "composer", ["focus", "disabled"], "composer"),
  entry("home", "Home", ".empty-hero", "group", "home"),
  entry("markdown", "Markdown", ".prose-chat", "document", "markdown"),
  entry("code", "Code block", ".code-block", "code", "code", ["hover"], "markdown"),
  entry("settings", "Settings", ".settings-card-block", "group", "settings"),
  entry("settings.toggle", "Toggle", ".settings-toggle", "switch", "settings", [...pointer, "checked", "disabled"], "settings"),
  entry("notification", "Notification", ".toast", "status", "settings", ["success", "error"]),
  entry("button", "Button", ".btn", "button", "settings", [...pointer, "disabled"]),
  entry("workspace", "Work panel", ".work-panel", "panel", "workspace"),
  entry("workspace.review", "Review toolbar", ".review-round-toolbar", "toolbar", "workspace", [], "workspace"),
  entry("overlay", "Overlay", ".overlay", "overlay", "dialog"),
  entry("dialog", "Dialog", ".dialog", "dialog", "dialog", [], "overlay"),
  entry("menu", "Context menu", ".context-menu", "menu", "menu"),
  entry("menu.item", "Menu action", ".context-menu-item", "menuitem", "menu", [...pointer, "disabled", "checked"], "menu"),
];

export function resolveComponent(id?: string) {
  return catalog.find((item) => item.id === id);
}

export function resolveScene(scene: unknown, fallback: Scene): Scene {
  return scenes.find((candidate) => candidate === scene) ?? fallback;
}
