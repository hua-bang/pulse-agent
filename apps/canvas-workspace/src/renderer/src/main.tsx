import { createRoot } from "react-dom/client";
import { Router, type AroundNavHandler } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { isMobileWebViewport } from "./shared/canvasMotion";
import App from "./app/App";
import "./styles.css";
import {
  activateCanvasPlugins,
  BUILT_IN_RENDERER_PLUGINS,
} from "../../plugins/renderer";
import { installPerfMonitor, markOnce } from "./perf/monitor";
import { installJankMonitor } from "./perf/jank-monitor";
import { installBeforeQuitFlush } from "./modules/canvas/document/beforeQuit";
import { runViewTransition } from "./shared/viewTransition";
import { installTheme } from "./shared/theme";
import { getInitialLanguage } from "./i18n";
import { loadMessages } from "./i18n/messages";

installTheme();
installPerfMonitor();
installJankMonitor();
installBeforeQuitFlush();
markOnce("renderer:main-start");

const root = document.getElementById("root");
console.log("Renderer bootstrap", { rootFound: Boolean(root) });

if (!root) {
  throw new Error("Root element not found");
}

// Activate renderer-side built-in plugins synchronously before the first
// React render so any registered routes / chat cards are visible to the
// host on initial mount.
activateCanvasPlugins(BUILT_IN_RENDERER_PLUGINS);
// Federated plugins load after the first render anyway, so their loader is a
// separate chunk instead of part of the startup entry.
void import("../../plugins/renderer/federation")
  .then((federation) => federation.activateConfiguredFederatedRendererPlugins())
  .catch((err) => {
    console.error('[canvas-plugins] federated renderer bootstrap failed', err);
  });

// Every route change cross-fades the old page into the new one.
const aroundNav: AroundNavHandler = (navigate, to, options) => {
  // The mobile shell owns each history entry. Project its route synchronously
  // so a queued transition cannot overwrite a subsequent browser traversal.
  if (__PULSE_WEB_HOST__ && isMobileWebViewport() && (to === "/" || to === "/chat")) {
    navigate(to, { ...options, replace: true, state: history.state });
    return;
  }
  runViewTransition(() => navigate(to, options));
};

// A non-English catalog is a separate chunk. Load it before the first render
// so the first frame is already in the user's language, and seed <html lang>
// synchronously so the Web/H5 shell renders localized labels on initial paint.
const initialLanguage = getInitialLanguage();
if (typeof document !== "undefined") {
  document.documentElement.lang = initialLanguage === "zh" ? "zh-CN" : "en";
}

const ensureHostBridge =
  __PULSE_WEB_HOST__ && typeof window !== "undefined" && !window.canvasWorkspace
    ? import("./platform/web-host").then((mod) => mod.bootstrapWebHost(root))
    : Promise.resolve();

const ensureInitialMessages = loadMessages(initialLanguage).catch((err) =>
  console.error('[i18n] failed to load the initial language', err),
);

void Promise.all([ensureHostBridge, ensureInitialMessages])
  .then(() => {
    markOnce("renderer:render-called");
    createRoot(root).render(
      <Router hook={useHashLocation} aroundNav={aroundNav}>
        <App />
      </Router>,
    );
    requestAnimationFrame(() => markOnce("renderer:first-frame"));
  });
