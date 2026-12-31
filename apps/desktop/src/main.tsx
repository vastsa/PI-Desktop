import React from "react";
import ReactDOM from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { flattenCatalog } from "@pi-desktop/i18n/locale-info";
import { en } from "@pi-desktop/i18n/locales/en";
import { remoteEn, remoteZh } from "./locales/remote";
import { lanEn, lanZh } from "./locales/lan";
import { MAC_TRAFFIC_LIGHT_EDGE_DIP } from "@pi-desktop/shared";
import { installDevReactMeasureGuard } from "./lib/dev-react-measure-guard";
import { installScrollbarReveal } from "./lib/scrollbar-reveal";
import "./styles/globals.css";

if (import.meta.env.DEV) {
  installDevReactMeasureGuard();
}

const query = new URLSearchParams(window.location.search);
const canvas = location.protocol === "pi-theme-canvas:" && query.get("themeCanvas") === "1" && window.parent !== window;
const preview = canvas || query.get("themePreview") === "1";
const rendererSurface = preview ? null : query.get("surface");
if (rendererSurface) document.documentElement.dataset.surface = rendererSurface;
if (rendererSurface === "plugin-launcher") document.documentElement.dataset.material = query.get("material") ?? "solid";
document.documentElement.dataset.theme = "dark";
// Window-chrome layout differs per OS (traffic lights left on macOS,
// controls overlay right on Windows/Linux); set before first paint.
document.documentElement.dataset.platform =
  preview ? "win32" : window.piDesktop?.platform ?? "darwin";
// The macOS traffic lights are native views with a fixed footprint; the space
// the shell leaves clear for them derives from the same shared constant the
// main process positions them with (styles/tokens.css). Only macOS has them —
// the 0px default keeps Windows/Linux on the renderer-drawn controls.
if (document.documentElement.dataset.platform === "darwin") {
  document.documentElement.style.setProperty(
    "--ds-traffic-light-edge",
    `${MAC_TRAFFIC_LIGHT_EDGE_DIP}px`,
  );
}
// Scrollbars are transparent at rest (base.css); this marks the scrolling
// element so the thumb shows while it moves, not only under the pointer.
if (!preview) installScrollbarReveal(document);

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("root element missing");
}
const rootContainer = rootEl;

function showRendererError(error: unknown): void {
  console.error("Renderer failed to start", error);
  // Build with DOM nodes rather than markup so error text is never interpreted.
  const panel = document.createElement("div");
  panel.style.cssText =
    "padding:24px;font:14px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#181818;color:#fff;height:100%";
  const heading = document.createElement("h1");
  heading.style.cssText = "margin:0 0 8px;font-size:16px";
  heading.textContent = i18n.t("app.uiCrashed", {
    defaultValue: "Something went wrong with the interface",
  });
  const detail = document.createElement("pre");
  detail.style.cssText = "white-space:pre-wrap;color:#fca5a5";
  detail.textContent = String(error);
  panel.append(heading, detail);
  rootContainer.replaceChildren(panel);
}

const PluginLauncher = React.lazy(() =>
  import("./components/PluginLauncher").then((module) => ({
    default: module.PluginLauncher,
  })),
);
const LiveVoiceWidget = React.lazy(() =>
  import("./features/voice/live/LiveVoiceWidget").then((module) => ({
    default: module.LiveVoiceWidget,
  })),
);

async function startRenderer(): Promise<void> {
  const business = preview ? null : Promise.all([
    import("./App"), import("./features/app/chrome"), import("./lib/app-language"),
  ]);
  await i18n.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    resources: {
      en: {
        remote: remoteEn,
        lan: lanEn,
        translation: flattenCatalog(
          en as unknown as Record<string, unknown>,
        ),
      },
      "zh-CN": { remote: remoteZh, lan: lanZh },
      "zh-TW": { remote: remoteZh, lan: lanZh },
    },
    interpolation: { escapeValue: false },
  });
  document.documentElement.lang = "en";
  if (canvas) {
    const { installLiveFrame } = await import("./theme-preview/live-frame");
    return installLiveFrame(rootContainer);
  }
  if (!business) {
    const { installPreview } = await import("./theme-preview/install");
    return installPreview(rootContainer);
  }
  const [{ default: App }, { ErrorBoundary, RoutePending }, { initLanguageSync }] = await business;
  const root = ReactDOM.createRoot(rootContainer);
  root.render(
    <React.StrictMode>
      <RoutePending />
    </React.StrictMode>,
  );
  await initLanguageSync();

  try {
    root.render(
      <React.StrictMode>
        <React.Suspense fallback={<RoutePending />}>
          {rendererSurface === "plugin-launcher" ? (
            <ErrorBoundary>
              <PluginLauncher />
            </ErrorBoundary>
          ) : rendererSurface === "live-voice-widget" ? (
            <ErrorBoundary>
              <LiveVoiceWidget />
            </ErrorBoundary>
          ) : (
            <App />
          )}
        </React.Suspense>
      </React.StrictMode>,
    );
  } catch (error) {
    showRendererError(error);
  }
}

declare global {
  interface Window {
    themePreviewReady?: Promise<void>;
  }
}

const startup = startRenderer();
if (preview) window.themePreviewReady = startup;
void startup.catch(showRendererError);
