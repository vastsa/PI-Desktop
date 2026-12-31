import { join } from "node:path";
// Bundled into Main by Vite so the packaged app serves the same files.
import indexHtml from "../../../resources/lan-webui/index.html?raw";
import manifest from "../../../resources/lan-webui/app.webmanifest?raw";
import iconSmall from "../../../src/assets/brand/logo-light.png?inline";
import iconLarge from "../../../build/icon.png?inline";
import appJs from "../../../resources/lan-webui/app.js?raw";
import stylesCss from "../../../resources/lan-webui/styles.css?raw";
import localeJs from "../../../resources/lan-webui/locale.js?raw";
import kitJs from "../../../resources/lan-webui/kit.js?raw";
import phoneJs from "../../../resources/lan-webui/phone.js?raw";
import markdownJs from "../../../resources/lan-webui/markdown.js?raw";
import modelPickerJs from "../../../resources/lan-webui/model-picker.js?raw";
import thinkingPickerJs from "../../../resources/lan-webui/thinking-picker.js?raw";
import attachmentsJs from "../../../resources/lan-webui/attachments.js?raw";
import notificationsJs from "../../../resources/lan-webui/notifications.js?raw";
import pagePictureJs from "../../../resources/lan-webui/page-picture.js?raw";
import pluginPageJs from "../../../resources/lan-webui/plugin-page.js?raw";
import browserJs from "../../../resources/lan-webui/browser.js?raw";
import changesJs from "../../../resources/lan-webui/changes.js?raw";
import workJs from "../../../resources/lan-webui/work.js?raw";
import taskPickerJs from "../../../resources/lan-webui/task-picker.js?raw";
import sessionActionsJs from "../../../resources/lan-webui/session-actions.js?raw";
import decisionsJs from "../../../resources/lan-webui/decisions.js?raw";
import railJs from "../../../resources/lan-webui/rail.js?raw";
import composeJs from "../../../resources/lan-webui/compose.js?raw";
import racpJs from "virtual:lan-webui-client";
import contextJs from "../../../resources/lan-webui/context.js?raw";
// The Desktop home mascot, shared with the new-conversation page.
import mascotDark from "../../../src/assets/home-mascot-dark.gif?inline";
import mascotLight from "../../../src/assets/home-mascot-light.gif?inline";
import mascotStillDark from "../../../src/assets/home-mascot-still-dark.png?inline";
import mascotStillLight from "../../../src/assets/home-mascot-still-light.png?inline";
import { getModuleDirectory } from "../module-path";
import { settingsPageAssets } from "./settings-assets";
import type { LanAsset } from "./server";

/** Vite inlines binary files as data URLs; the page receives their bytes. */
const bytes = (dataUrl: string) => Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");

export function lanWebUiAssets(): ReadonlyMap<string, LanAsset> {
  return new Map<string, LanAsset>([
    ...settingsPageAssets(join(getModuleDirectory(import.meta.url), "../renderer")),
    ["/index.html", { type: "text/html; charset=utf-8", body: indexHtml }],
    ["/app.webmanifest", { type: "application/manifest+json", body: manifest }],
    ["/icon-192.png", { type: "image/png", body: bytes(iconSmall) }],
    ["/icon-512.png", { type: "image/png", body: bytes(iconLarge) }],
    ["/app.js", { type: "text/javascript; charset=utf-8", body: appJs }],
    ["/racp.js", { type: "text/javascript; charset=utf-8", body: racpJs }],
    ["/locale.js", { type: "text/javascript; charset=utf-8", body: localeJs }],
    ["/kit.js", { type: "text/javascript; charset=utf-8", body: kitJs }],
    ["/phone.js", { type: "text/javascript; charset=utf-8", body: phoneJs }],
    ["/markdown.js", { type: "text/javascript; charset=utf-8", body: markdownJs }],
    ["/model-picker.js", { type: "text/javascript; charset=utf-8", body: modelPickerJs }],
    ["/thinking-picker.js", { type: "text/javascript; charset=utf-8", body: thinkingPickerJs }],
    ["/attachments.js", { type: "text/javascript; charset=utf-8", body: attachmentsJs }],
    ["/notifications.js", { type: "text/javascript; charset=utf-8", body: notificationsJs }],
    ["/page-picture.js", { type: "text/javascript; charset=utf-8", body: pagePictureJs }],
    ["/plugin-page.js", { type: "text/javascript; charset=utf-8", body: pluginPageJs }],
    ["/browser.js", { type: "text/javascript; charset=utf-8", body: browserJs }],
    ["/changes.js", { type: "text/javascript; charset=utf-8", body: changesJs }],
    ["/work.js", { type: "text/javascript; charset=utf-8", body: workJs }],
    ["/task-picker.js", { type: "text/javascript; charset=utf-8", body: taskPickerJs }],
    ["/session-actions.js", { type: "text/javascript; charset=utf-8", body: sessionActionsJs }],
    ["/decisions.js", { type: "text/javascript; charset=utf-8", body: decisionsJs }],
    ["/rail.js", { type: "text/javascript; charset=utf-8", body: railJs }],
    ["/compose.js", { type: "text/javascript; charset=utf-8", body: composeJs }],
    ["/context.js", { type: "text/javascript; charset=utf-8", body: contextJs }],
    ["/mascot-dark.gif", { type: "image/gif", body: bytes(mascotDark) }],
    ["/mascot-light.gif", { type: "image/gif", body: bytes(mascotLight) }],
    ["/mascot-still-dark.png", { type: "image/png", body: bytes(mascotStillDark) }],
    ["/mascot-still-light.png", { type: "image/png", body: bytes(mascotStillLight) }],
    ["/styles.css", { type: "text/css; charset=utf-8", body: stylesCss }],
  ]);
}
