import { app, net, protocol } from "electron";
import { isAbsolute, join, normalize, sep } from "path";
import { pathToFileURL } from "url";
import type { WriteLog } from "../logging";

// Custom scheme for serving local image/file assets to the renderer.
// Chromium blocks `file://` URLs in renderer-loaded pages for security
// reasons, so any <img src="file://..."> from disk fails to load. We expose
// the same bytes under `pulse-canvas://local/<absolute-path>` so the
// renderer can reference local files without disabling webSecurity.
//
// This MUST run before `app.whenReady()`. Privileged scheme registration
// is only effective during app startup.
export function registerPulseCanvasSchemesAsPrivileged(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "pulse-canvas",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
      },
    },
    {
      scheme: 'pulse-mcp-app',
      privileges: {
        standard: true,
        secure: true,
      },
    },
  ]);
}

export function registerPulseCanvasProtocol(writeLog: WriteLog): void {
  protocol.handle('pulse-mcp-app', async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'sandbox' || url.pathname !== '/index.html') {
      return new Response('Not found', { status: 404 });
    }
    const { createMcpAppSandboxResponse } = await import('./mcp-app-sandbox');
    return createMcpAppSandboxResponse(request.url);
  });
  protocol.handle("pulse-canvas", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname === "app") {
        const appAssetsRoot = normalize(app.getAppPath());
        const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
        if (relativePath !== "download-site" && !relativePath.startsWith("download-site/")) {
          return new Response("Forbidden", { status: 403 });
        }
        const assetPath = normalize(join(appAssetsRoot, relativePath));
        if (assetPath !== appAssetsRoot && !assetPath.startsWith(`${appAssetsRoot}${sep}`)) {
          return new Response("Forbidden", { status: 403 });
        }
        return net.fetch(pathToFileURL(assetPath).toString());
      }
      if (url.hostname === "remote") {
        const decodedParts = url.pathname
          .replace(/^\/+/, "")
          .split("/")
          .filter(Boolean)
          .map((s) => {
            try {
              return decodeURIComponent(s);
            } catch {
              return s;
            }
          });
        if (decodedParts.length < 2 || decodedParts.some((part) => part === ".." || part === ".")) {
          return new Response("Forbidden", { status: 403 });
        }
        const remoteUri = `pulse-remote:///${decodedParts.join("/")}`;
        const remoteRes = await (await import("../../remote/workspace-files")).tryServeRemoteProtocolFile(remoteUri);
        if (remoteRes) return remoteRes;
        // Host Mac whole-machine local-host: serve directly from local canvas store.
        const { STORE_DIR } = await import("../../canvas/persistence/paths");
        const storeRoot = normalize(STORE_DIR);
        const localPath = normalize(join(storeRoot, ...decodedParts));
        if (!localPath.startsWith(`${storeRoot}${sep}`)) {
          return new Response("Forbidden", { status: 403 });
        }
        return net.fetch(pathToFileURL(localPath).toString());
      }
      if (url.hostname !== "local") {
        return new Response("Unsupported host", { status: 400 });
      }
      // pathname is like "/Users/foo/.pulse-coder/canvas/ws-x/images/img.png":
      // percent-decode each segment, then join with the platform separator.
      const segments = url.pathname.split("/").map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });
      const joined = segments.join("/");
      const normalized = normalize(joined);
      if (!isAbsolute(normalized)) {
        return new Response("Path must be absolute", { status: 400 });
      }
      // Reject path traversal attempts after normalization.
      if (normalized.includes("..")) {
        return new Response("Forbidden", { status: 403 });
      }
      const remoteRes = await (await import("../../remote/workspace-files")).tryServeRemoteProtocolFile(normalized);
      if (remoteRes) return remoteRes;
      // Cross-device fallback: if another machine persisted its own local
      // `.../.pulse-coder/canvas/<wsId>/<relPath>`, resolve it against this
      // host's STORE_DIR when the foreign path does not exist locally.
      const foreignCanvasMatch = /\/\.pulse-coder\/canvas\/([^/]+\/.+)$/.exec(normalized.replace(/\\/g, "/"));
      if (foreignCanvasMatch) {
        const { existsSync } = await import("fs");
        if (!existsSync(normalized)) {
          const { STORE_DIR } = await import("../../canvas/persistence/paths");
          const storeRoot = normalize(STORE_DIR);
          const localFallback = normalize(join(storeRoot, foreignCanvasMatch[1]));
          if (localFallback.startsWith(`${storeRoot}${sep}`) && existsSync(localFallback)) {
            return net.fetch(pathToFileURL(localFallback).toString());
          }
        }
      }
      // Defer existence checks to fetch; it returns the right status code.
      return net.fetch(pathToFileURL(normalized).toString());
    } catch (error) {
      void writeLog("protocol", "pulse-canvas handler failed", String(error));
      return new Response("Internal error", { status: 500 });
    }
  });
}
