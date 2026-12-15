/**
 * Webview reader — reads a webpage that is already open in a canvas iframe node.
 *
 * Only operates on webviews already registered in the webview registry — i.e.
 * iframe/link canvas nodes whose <webview> is currently mounted and loaded.
 * For reading arbitrary URLs use the existing jina_ai_read / tavily tools.
 *
 * Strategy cascade (default: auto = dom → a11y → screenshot):
 *   1. dom        — executeJavaScript innerText.  Safe on any webContents; returns
 *                   the fully-rendered text the user is looking at right now.
 *   2. a11y       — CDP Accessibility.getFullAXTree.  Richer semantic structure
 *                   (roles, names, descriptions).  Falls back if CDP attach fails.
 *   3. screenshot — save the current viewport as a PNG file by default.
 *                   Explicit fullPage capture can temporarily resize the guest.
 *
 * All strategies operate on the *live* webContents — no extra network request,
 * current auth/session state preserved.
 */

import { ipcMain } from 'electron';
import { tmpdir } from 'os';
import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { getWebContentsForNode } from './registry';
import { createDomElementSnapshotScript, type DomElementSnapshotResult } from './dom-snapshot-script';
import { capturePageWithTimeout } from './snapshot';
import { withCdp, withWebContentsLock, type CdpSender } from './cdp-session';
import { webviewRegistryKeyFor } from '../../shared/webview-registration';
import type {
  WebReadInput,
  WebReadResult,
  WebReadStrategy,
  WebSelectionInput,
} from '../../shared/web';
export type { WebReadInput, WebReadResult, WebReadStrategy } from '../../shared/web';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EXTRACT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_CHARS = 12_000;
const DEFAULT_SPARSE_THRESHOLD = 200;

// ---------------------------------------------------------------------------
// Strategy implementations  (all take a live WebContents)
// ---------------------------------------------------------------------------

export type AnyWebContents = NonNullable<ReturnType<typeof getWebContentsForNode>>;

export async function readDOM(
  wc: AnyWebContents,
  maxChars: number,
): Promise<{ ok: boolean; text: string; title: string; url: string; error?: string }> {
  const script = `
    (function () {
      try {
        return {
          ok: true,
          title: document.title || '',
          text: document.body ? (document.body.innerText || document.body.textContent || '') : '',
          url: location.href,
        };
      } catch (err) {
        return { ok: false, title: '', text: '', url: '', error: String(err) };
      }
    })();
  `;

  try {
    const raw = await Promise.race([
      wc.executeJavaScript(script, false) as Promise<{
        ok: boolean; title: string; text: string; url: string; error?: string;
      }>,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DOM extraction timed out')), EXTRACT_TIMEOUT_MS),
      ),
    ]);

    if (!raw.ok) return { ok: false, text: '', title: '', url: '', error: raw.error };

    const cleaned = (raw.text ?? '').replace(/\s+/g, ' ').trim();
    const truncated = maxChars > 0 && cleaned.length > maxChars;
    const text = truncated ? cleaned.slice(0, maxChars) + '\n\n[…content truncated]' : cleaned;

    return { ok: true, text, title: raw.title, url: raw.url };
  } catch (err) {
    return { ok: false, text: '', title: '', url: '', error: err instanceof Error ? err.message : String(err) };
  }
}

export async function readDOMElement(
  wc: AnyWebContents,
  selector: string,
  maxChars: number,
): Promise<DomElementSnapshotResult> {
  const script = createDomElementSnapshotScript(selector, maxChars);

  try {
    const raw = await Promise.race([
      wc.executeJavaScript(script, false) as Promise<DomElementSnapshotResult>,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DOM element extraction timed out')), EXTRACT_TIMEOUT_MS),
      ),
    ]);

    return raw.ok ? raw : { ...raw, ok: false };
  } catch (err) {
    return {
      ok: false,
      title: '',
      url: '',
      selector,
      text: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Flatten an AX node tree into indented readable text. */
function flattenA11yNodes(
  nodes: Array<{
    nodeId: string;
    role?: { value?: string };
    name?: { value?: string };
    description?: { value?: string };
    value?: { value?: string };
    childIds?: string[];
  }>,
  idMap: Map<string, (typeof nodes)[number]>,
  nodeId: string,
  depth = 0,
  lines: string[] = [],
): string[] {
  const node = idMap.get(nodeId);
  if (!node) return lines;

  const role = node.role?.value ?? '';
  const name = node.name?.value?.trim() ?? '';
  const desc = node.description?.value?.trim() ?? '';
  const val = node.value?.value?.trim() ?? '';

  if (role && role !== 'none' && role !== 'unknown' && role !== 'generic') {
    const parts: string[] = [role];
    if (name) parts.push(`"${name}"`);
    if (desc) parts.push(`(${desc})`);
    if (val) parts.push(`= ${val}`);
    lines.push(`${'  '.repeat(depth)}${parts.join(' ')}`);
  }

  for (const childId of node.childIds ?? []) {
    flattenA11yNodes(nodes, idMap, childId, depth + 1, lines);
  }

  return lines;
}

export async function readA11y(
  wc: AnyWebContents,
): Promise<{ ok: boolean; text: string; error?: string }> {
  try {
    // Go through the per-wc mutex so a concurrent screenshot read or
    // CDP-based click can't race us on `debugger.attach`.
    const result = await withCdp(wc, async (send: CdpSender) => {
      await send('Accessibility.enable');
      return (await Promise.race([
        send<{
          nodes: Array<{
            nodeId: string;
            role?: { value?: string };
            name?: { value?: string };
            description?: { value?: string };
            value?: { value?: string };
            childIds?: string[];
          }>;
        }>('Accessibility.getFullAXTree'),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('a11y extraction timed out')), EXTRACT_TIMEOUT_MS),
        ),
      ]));
    });

    const { nodes } = result;
    const idMap = new Map(nodes.map((n) => [n.nodeId, n]));
    const root = nodes[0];
    const lines = root ? flattenA11yNodes(nodes, idMap, root.nodeId) : [];
    return { ok: true, text: lines.join('\n') || '(empty a11y tree)' };
  } catch (err) {
    return { ok: false, text: '', error: err instanceof Error ? err.message : String(err) };
  }
}

async function captureCdpPng(send: CdpSender): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Screenshot timed out')), EXTRACT_TIMEOUT_MS);
      }),
    ]);
    return Buffer.from(result.data, 'base64');
  } finally {
    clearTimeout(timer);
  }
}

export async function captureScreenshot(
  wc: AnyWebContents,
  fullPage = false,
): Promise<{ ok: boolean; imagePath: string; error?: string }> {
  const MAX_HEIGHT_PX = 8_000;
  const DEFAULT_WIDTH_PX = 1_280;

  try {
    // Resizing reflows fixed dialogs and can hide login codes. Keep the native
    // frame at its original resolution, including on high-DPI displays.
    const viewport = fullPage ? undefined : await withWebContentsLock(wc, async () => {
      const image = await capturePageWithTimeout(wc);
      return image && !image.isEmpty() ? image.toPNG() : undefined;
    });
    const png = viewport?.length ? viewport : await withCdp(wc, async (send: CdpSender) => {
      if (!fullPage) return captureCdpPng(send);

      // Read both the full content size and the current visual viewport
      // size so we can restore the exact original dimensions after.
      const metrics = await send<{
        contentSize: { width: number; height: number };
        visualViewport: { clientWidth: number; clientHeight: number };
      }>('Page.getLayoutMetrics');

      const origWidth = metrics.visualViewport.clientWidth || DEFAULT_WIDTH_PX;
      const origHeight = metrics.visualViewport.clientHeight || 900;
      const fullWidth = Math.max(Math.ceil(metrics.contentSize.width), DEFAULT_WIDTH_PX);
      const fullHeight = Math.min(Math.ceil(metrics.contentSize.height), MAX_HEIGHT_PX);

      const needsExpansion = fullHeight > origHeight;
      let viewportOverrideSet = false;

      try {
        if (needsExpansion) {
          await send('Emulation.setDeviceMetricsOverride', {
            width: fullWidth,
            height: fullHeight,
            deviceScaleFactor: 1,
            mobile: false,
          });
          viewportOverrideSet = true;
        }

        return await captureCdpPng(send);
      } finally {
        // Always restore viewport — even on screenshot failure — so the
        // webview doesn't stay stretched.
        if (viewportOverrideSet) {
          try {
            await send('Emulation.setDeviceMetricsOverride', {
              width: origWidth,
              height: origHeight,
              deviceScaleFactor: 1,
              mobile: false,
            });
            await send('Emulation.clearDeviceMetricsOverride');
          } catch {
            /* best-effort cleanup */
          }
        }
      }
    });

    const imagePath = `${tmpdir()}/pulse-screenshot-${randomUUID()}.png`;
    if (!png.length) throw new Error('Empty screenshot');
    await fs.writeFile(imagePath, png);
    return { ok: true, imagePath };
  } catch (err) {
    return { ok: false, imagePath: '', error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// IPC payload types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// IPC setup
// ---------------------------------------------------------------------------

export function setupWebpageReaderIpc(): void {
  ipcMain.handle(
    'web:read',
    async (_event: unknown, payload: WebReadInput): Promise<WebReadResult> => {
      const { workspaceId, nodeId } = payload ?? {};

      if (!workspaceId || !nodeId) {
        return { ok: false, nodeId: nodeId ?? '', strategy: 'dom', error: 'workspaceId and nodeId are required' };
      }

      const key = webviewRegistryKeyFor(workspaceId, nodeId);
      const wc = getWebContentsForNode(key.workspaceId, key.nodeId);
      if (!wc) {
        return { ok: false, nodeId, strategy: 'dom', error: `No active webview found for node ${workspaceId}::${nodeId}` };
      }

      const strategy: WebReadStrategy = payload.strategy ?? 'auto';
      const maxChars = payload.maxChars ?? DEFAULT_MAX_CHARS;
      const sparseThreshold = payload.sparseThreshold ?? DEFAULT_SPARSE_THRESHOLD;

      // ── DOM ──────────────────────────────────────────────────────────────
      if (strategy === 'dom' || strategy === 'auto') {
        const result = await readDOM(wc, maxChars);
        if (strategy === 'dom') {
          return result.ok
            ? { ok: true, nodeId, strategy: 'dom', text: result.text, title: result.title, url: result.url }
            : { ok: false, nodeId, strategy: 'dom', error: result.error! };
        }
        if (result.ok && result.text.trim().length >= sparseThreshold) {
          return { ok: true, nodeId, strategy: 'dom', text: result.text, title: result.title, url: result.url };
        }
      }

      // ── a11y ─────────────────────────────────────────────────────────────
      if (strategy === 'a11y' || strategy === 'auto') {
        const result = await readA11y(wc);
        if (strategy === 'a11y') {
          return result.ok
            ? { ok: true, nodeId, strategy: 'a11y', text: result.text }
            : { ok: false, nodeId, strategy: 'a11y', error: result.error! };
        }
        if (result.ok && result.text.trim().length >= sparseThreshold) {
          return { ok: true, nodeId, strategy: 'a11y', text: result.text };
        }
      }

      // ── Screenshot ───────────────────────────────────────────────────────
      const result = await captureScreenshot(wc, payload.fullPage === true);
      return result.ok
        ? { ok: true, nodeId, strategy: 'screenshot', imagePath: result.imagePath }
        : { ok: false, nodeId, strategy: 'screenshot', error: result.error! };
    },
  );

  // Loaded on first use to keep the page script out of the startup bundle.
  ipcMain.handle('web:read-selection', async (_event: unknown, payload: WebSelectionInput) => (
    (await import('./selection/read-selection')).readSelectionForTarget(payload)
  ));
}
