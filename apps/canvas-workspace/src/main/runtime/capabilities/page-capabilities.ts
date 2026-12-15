import { z } from 'zod';

import { getWebContentsForNode } from '../../webview/registry';
import { ensureOperable } from '../../webview/ensure-operable';
import { getCanvasWindowPort } from '../../agent/window-port';
import { findDockLinkTab } from '../../dock/tab-actions';
import { readA11y, readDOM, captureScreenshot } from '../../webview/reader';
import {
  cdpClickSelector,
  cdpFillSelector,
  cdpPressKey,
} from '../../../plugins/main/webview-page-control/cdp-actions';
import {
  evalInPage,
  scrollPage,
  waitForCondition,
} from '../../../plugins/main/webview-page-control/js-primitives';
import { evaluateActionPolicy } from '../../../plugins/main/webview-page-control/policy';
import {
  auditPageAction,
  resolvePageControlTarget,
} from '../../../plugins/main/webview-page-control/target';
import { CapabilityError, type AnyCapabilityDefinition } from './types';
import { PAGE_READINESS_HINT } from '../../../shared/page-readiness';
import { webviewRegistryKeyFor } from '../../../shared/webview-registration';
export { PAGE_READINESS_HINT } from '../../../shared/page-readiness';

const READ_TARGET_DESCRIPTION =
  'Iframe canvas node id, right-dock link-tab id, or plugin page id (plugin:<pluginId>/<viewId>).';
const MODIFIER_ENUM = z.enum(['shift', 'ctrl', 'control', 'meta', 'cmd', 'command', 'alt']);

const pageReadInputSchema = z.object({
  nodeId: z.string().min(1).describe(READ_TARGET_DESCRIPTION),
  strategy: z.enum(['auto', 'dom', 'a11y', 'screenshot']).optional(),
  maxChars: z.number().int().positive().optional(),
  fullPage: z.boolean().optional().describe(
    'Screenshots default to the viewport. Set true for up to 8000 px of the page. This can move fixed dialogs.',
  ),
  sparseThreshold: z.number().int().nonnegative().optional(),
});

const pageSelectionInputSchema = z.object({
  nodeId: z.string().min(1).describe(READ_TARGET_DESCRIPTION),
  maxChars: z.number().int().positive().optional(),
});

const pageClickInputSchema = z.object({
  nodeId: z.string().min(1).describe('Iframe canvas node id or right-dock link-tab id.'),
  selector: z.string().min(1).describe('CSS selector for the target element.'),
  button: z.enum(['left', 'middle', 'right']).optional(),
  clickCount: z.number().int().positive().optional(),
  modifiers: z.array(MODIFIER_ENUM).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const pageFillInputSchema = z.object({
  nodeId: z.string().min(1).describe('Iframe canvas node id or right-dock link-tab id.'),
  selector: z.string().min(1).describe('CSS selector for an editable element.'),
  value: z.string().describe('Replacement text.'),
  clearFirst: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const pagePressInputSchema = z.object({
  nodeId: z.string().min(1).describe('Iframe canvas node id or right-dock link-tab id.'),
  key: z.string().min(1).describe('Key name (e.g. "Enter", "ArrowDown") or single character.'),
  selector: z.string().optional(),
  modifiers: z.array(MODIFIER_ENUM).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const pageScrollInputSchema = z.object({
  nodeId: z.string().min(1).describe('Iframe canvas node id or right-dock link-tab id.'),
  top: z.boolean().optional(),
  bottom: z.boolean().optional(),
  selector: z.string().optional(),
  by: z.object({ x: z.number().optional(), y: z.number().optional() }).optional(),
  block: z.enum(['start', 'center', 'end', 'nearest']).optional(),
  timeoutMs: z.number().int().positive().optional(),
}).refine(
  (v) => Boolean(v.top || v.bottom || v.selector || (v.by && (typeof v.by.x === 'number' || typeof v.by.y === 'number'))),
  { message: 'Provide one of: top, bottom, selector, or by{x,y}.' },
);

const pageWaitForInputSchema = z.object({
  nodeId: z.string().min(1).describe('Iframe canvas node id or right-dock link-tab id.'),
  selector: z.string().optional(),
  predicate: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  intervalMs: z.number().int().positive().optional(),
}).refine((v) => Boolean(v.selector || v.predicate), {
  message: 'Provide either selector or predicate.',
});

export const pageEvalInputSchema = z.object({
  nodeId: z
    .string()
    .describe('ID of the iframe canvas node (or dock link-tab id) whose page to script.'),
  code: z
    .string()
    .describe(
      'JS function body to run inside the page. Use `return` to send a value back. ' +
        'Example: "return document.querySelectorAll(\'a\').length"',
    ),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Max time to wait for the script to settle. Default 5000.'),
});

export type PageReadInput = z.infer<typeof pageReadInputSchema>;
export type PageSelectionInput = z.infer<typeof pageSelectionInputSchema>;
export type PageClickInput = z.infer<typeof pageClickInputSchema>;
export type PageFillInput = z.infer<typeof pageFillInputSchema>;
export type PagePressInput = z.infer<typeof pagePressInputSchema>;
export type PageScrollInput = z.infer<typeof pageScrollInputSchema>;
export type PageWaitForInput = z.infer<typeof pageWaitForInputSchema>;
export type PageEvalInput = z.infer<typeof pageEvalInputSchema>;

export interface PageCapabilityDependencies {
  readPage: (workspaceId: string, input: PageReadInput) => Promise<unknown>;
  clickPage: (workspaceId: string, input: PageClickInput) => Promise<unknown>;
  fillPage: (workspaceId: string, input: PageFillInput) => Promise<unknown>;
  evalPage: (workspaceId: string, input: PageEvalInput) => Promise<unknown>;
  readSelection?: (workspaceId: string, input: PageSelectionInput) => Promise<unknown>;
  pressPage?: (workspaceId: string, input: PagePressInput) => Promise<unknown>;
  scrollPage?: (workspaceId: string, input: PageScrollInput) => Promise<unknown>;
  waitForPage?: (workspaceId: string, input: PageWaitForInput) => Promise<unknown>;
}

const defaultDependencies: PageCapabilityDependencies = {
  readPage: readLivePage,
  clickPage: clickLivePage,
  fillPage: fillLivePage,
  evalPage: evalLivePage,
  readSelection: readLiveSelection,
  pressPage: pressLivePage,
  scrollPage: scrollLivePage,
  waitForPage: waitForLivePage,
};

export interface PageCapabilityOptions {
  includePageControl?: boolean;
}

export function createPageCapabilities(
  dependencies: PageCapabilityDependencies = defaultDependencies,
  options: PageCapabilityOptions = {},
): AnyCapabilityDefinition[] {
  const definitions: AnyCapabilityDefinition[] = [
    {
      name: 'browser.page.read',
      description: 'Read the rendered contents of an open iframe node, dock link tab, or plugin page.',
      risk: 'read',
      inputSchema: pageReadInputSchema,
      execute: (input, context) => dependencies.readPage(context.workspaceId, input),
    },
    {
      name: 'browser.page.selection',
      description:
        'Read the text the user selected in an open iframe node, dock link tab, or plugin page, '
        + 'with a short piece of the text around it.',
      risk: 'read',
      inputSchema: pageSelectionInputSchema,
      execute: (input, context) => (
        dependencies.readSelection ?? readLiveSelection
      )(context.workspaceId, input),
    },
  ];
  if (options.includePageControl !== false) definitions.push(
    {
      name: 'browser.page.click',
      description: 'Click a CSS-selected element in an open iframe node or dock link tab.',
      risk: 'operate',
      inputSchema: pageClickInputSchema,
      execute: (input, context) => dependencies.clickPage(context.workspaceId, input),
    },
    {
      name: 'browser.page.fill',
      description: 'Fill a CSS-selected editable element in an open iframe node or dock link tab.',
      risk: 'operate',
      inputSchema: pageFillInputSchema,
      execute: (input, context) => dependencies.fillPage(context.workspaceId, input),
    },
    {
      name: 'browser.page.press',
      description: 'Send a key press to an open iframe node or dock link tab.',
      risk: 'operate',
      inputSchema: pagePressInputSchema,
      execute: (input, context) => (
        dependencies.pressPage ?? pressLivePage
      )(context.workspaceId, input),
    },
    {
      name: 'browser.page.scroll',
      description: 'Scroll an open iframe node or dock link tab.',
      risk: 'operate',
      inputSchema: pageScrollInputSchema,
      execute: (input, context) => (
        dependencies.scrollPage ?? scrollLivePage
      )(context.workspaceId, input),
    },
    {
      name: 'browser.page.wait_for',
      description: 'Wait for a CSS selector or JS predicate in an open iframe node or dock link tab.',
      risk: 'operate',
      inputSchema: pageWaitForInputSchema,
      execute: (input, context) => (
        dependencies.waitForPage ?? waitForLivePage
      )(context.workspaceId, input),
    },
    {
      name: 'browser.page.eval',
      description:
        'Execute arbitrary JavaScript in an open iframe node or dock link tab. Experimental.',
      risk: 'unsafe',
      inputSchema: pageEvalInputSchema,
      execute: (input, context) => dependencies.evalPage(context.workspaceId, input),
    },
  );
  return definitions;
}

type LiveWebContents = NonNullable<ReturnType<typeof getWebContentsForNode>>;

/**
 * Find the live guest for a read. Plugin pages and dock link tabs are
 * app-level surfaces: do not activate a workspace just because the guest is
 * temporarily unmounted, because that changes the user's current route while
 * a read is in flight. Canvas nodes are activated first.
 */
async function resolveReadTarget(
  workspaceId: string,
  nodeId: string,
  mode: 'read' | 'operate',
  details: Record<string, unknown> = {},
): Promise<LiveWebContents> {
  const key = webviewRegistryKeyFor(workspaceId, nodeId);
  const isDockTab = !key.isPluginPage
    && Boolean(findDockLinkTab(workspaceId, nodeId) || nodeId.startsWith('link:'));
  const wc = key.isPluginPage || isDockTab
    ? getWebContentsForNode(key.workspaceId, key.nodeId)
    : await ensureOperable({
        lookup: () => getWebContentsForNode(workspaceId, nodeId),
        activate: () => getCanvasWindowPort().activateWorkspaceWindow(workspaceId),
        mode,
      });
  if (wc) return wc;
  if (key.isPluginPage) {
    throw new CapabilityError(
      'webview_not_found',
      `Plugin page ${nodeId} is not open. Ask the user to open the plugin page, then retry.`,
      details,
    );
  }
  throw new CapabilityError(
    'webview_not_found',
    `No active webview for node ${nodeId} in workspace ${workspaceId} ` +
      (isDockTab
        ? '(the dock tab is not mounted or is still loading).'
        : '(auto-activation attempted). Make sure the iframe node exists and is in URL mode.'),
    details,
  );
}

async function readLivePage(workspaceId: string, input: PageReadInput): Promise<unknown> {
  const strategy = input.strategy ?? 'auto';
  const maxChars = input.maxChars ?? 12_000;
  const sparseThreshold = input.sparseThreshold ?? 200;
  const wc = await resolveReadTarget(
    workspaceId,
    input.nodeId,
    strategy === 'screenshot' ? 'operate' : 'read',
    { strategy },
  );

  if (strategy === 'dom' || strategy === 'auto') {
    const result = await readDOM(wc, maxChars);
    if (strategy === 'dom') {
      if (!result.ok) throw pageReadError('dom', result.error);
      return {
        strategy: 'dom',
        title: result.title,
        url: result.url,
        text: result.text,
        textLength: result.text.trim().length,
        hint: PAGE_READINESS_HINT,
      };
    }
    if (result.ok && result.text.trim().length >= sparseThreshold) {
      return {
        strategy: 'dom',
        title: result.title,
        url: result.url,
        text: result.text,
        textLength: result.text.trim().length,
        hint: PAGE_READINESS_HINT,
      };
    }
  }

  if (strategy === 'a11y' || strategy === 'auto') {
    const result = await readA11y(wc);
    if (strategy === 'a11y') {
      if (!result.ok) throw pageReadError('a11y', result.error);
      return {
        strategy: 'a11y',
        text: result.text,
        textLength: result.text.trim().length,
        hint: PAGE_READINESS_HINT,
      };
    }
    if (result.ok && result.text.trim().length >= sparseThreshold) {
      return {
        strategy: 'a11y',
        text: result.text,
        textLength: result.text.trim().length,
        hint: PAGE_READINESS_HINT,
      };
    }
  }

  const screenshot = await captureScreenshot(wc, input.fullPage === true);
  if (!screenshot.ok) throw pageReadError('screenshot', screenshot.error);
  return {
    strategy: 'screenshot',
    imagePath: screenshot.imagePath,
    ...(strategy === 'auto'
      ? {
          sparseTextFallback: true,
          hint:
            'DOM and a11y text were sparse, so this fell back to a screenshot. ' +
            'The page may still be loading. ' +
            'Call image_analyze({ imagePaths: [imagePath] }) to get a vision description; ' +
            'if the expected content is missing, page_wait_for it and read again.',
        }
      : {
          hint: 'Call image_analyze({ imagePaths: [imagePath] }) to get a vision description.',
        }),
  };
}

async function readLiveSelection(workspaceId: string, input: PageSelectionInput): Promise<unknown> {
  const wc = await resolveReadTarget(workspaceId, input.nodeId, 'read');
  const { readSelection } = await import('../../webview/selection/read-selection');
  const result = await readSelection(wc, input.maxChars);
  if (!result.ok) throw new CapabilityError('page_read_failed', result.error, { strategy: 'selection' });
  return {
    ...result.selection,
    hasSelection: result.selection.text.trim().length > 0,
  };
}

async function runAuditedPageAction(
  action: string,
  workspaceId: string,
  nodeId: string,
  run: (wc: LiveWebContents) => Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string; timedOut?: boolean }>,
  fallbackError: string,
): Promise<unknown> {
  const resolved = await resolvePageControlTarget(workspaceId, nodeId);
  if (!resolved.ok) throw pageActionError(action, resolved.error);
  const result = await run(resolved.target.wc);
  auditPageAction(action, nodeId, resolved.target.url, {
    ok: result.ok,
    ...(result.error ? { error: result.error } : {}),
  });
  if (!result.ok) {
    throw pageActionError(action, result.error ?? fallbackError, {
      url: resolved.target.url,
      timedOut: result.timedOut,
    });
  }
  return { action, url: resolved.target.url, ...result.data };
}

async function clickLivePage(workspaceId: string, input: PageClickInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_click',
    workspaceId,
    input.nodeId,
    (wc) => cdpClickSelector(wc, input.selector, {
      button: input.button,
      clickCount: input.clickCount,
      modifiers: input.modifiers,
      timeoutMs: input.timeoutMs,
    }),
    'page click failed',
  );
}

async function fillLivePage(workspaceId: string, input: PageFillInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_fill',
    workspaceId,
    input.nodeId,
    (wc) => cdpFillSelector(wc, input.selector, input.value, {
      clearFirst: input.clearFirst,
      timeoutMs: input.timeoutMs,
    }),
    'page fill failed',
  );
}

async function pressLivePage(workspaceId: string, input: PagePressInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_press',
    workspaceId,
    input.nodeId,
    (wc) => cdpPressKey(wc, input.key, {
      selector: input.selector,
      modifiers: input.modifiers,
      timeoutMs: input.timeoutMs,
    }),
    'page press failed',
  );
}

async function scrollLivePage(workspaceId: string, input: PageScrollInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_scroll',
    workspaceId,
    input.nodeId,
    (wc) => scrollPage(wc, {
      top: input.top,
      bottom: input.bottom,
      selector: input.selector,
      by: input.by,
      block: input.block,
    }, input.timeoutMs),
    'page scroll failed',
  );
}

async function waitForLivePage(workspaceId: string, input: PageWaitForInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_wait_for',
    workspaceId,
    input.nodeId,
    (wc) => waitForCondition(wc, {
      selector: input.selector,
      predicate: input.predicate,
      timeoutMs: input.timeoutMs,
      intervalMs: input.intervalMs,
      abortCheck: () => {
        try {
          const liveUrl = wc.getURL();
          const decision = evaluateActionPolicy(liveUrl);
          return decision.allow ? null : `policy blocked action on ${liveUrl}: ${decision.reason}`;
        } catch (err) {
          return `failed to re-validate URL policy: ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    }),
    'page wait failed',
  );
}

async function evalLivePage(workspaceId: string, input: PageEvalInput): Promise<unknown> {
  return runAuditedPageAction(
    'page_eval',
    workspaceId,
    input.nodeId,
    (wc) => evalInPage(wc, input.code, input.timeoutMs),
    'page script failed',
  );
}

function pageReadError(strategy: string, error?: string): CapabilityError {
  return new CapabilityError('page_read_failed', error ?? `${strategy} read failed`, { strategy });
}

function pageActionError(
  action: string,
  error: string,
  details: Record<string, unknown> = {},
): CapabilityError {
  return new CapabilityError('page_action_failed', error, { action, ...details });
}
