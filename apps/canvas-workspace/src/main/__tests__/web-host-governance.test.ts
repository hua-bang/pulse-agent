import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Web-host / H5 DOM & CSS override ratchet governance.
 *
 * Mirrors ui-reuse-governance and file-size-governance: counters may shrink or
 * hold, never grow. New mobile H5 surfaces should use lazy-loaded Web-only
 * React shells or explicit layout-mode props instead of stacking `!important`
 * overrides in `mobile.css` or imperative DOM patches in `platform/web-host/`.
 */

const WEB_HOST_ROOT = join('src', 'renderer', 'src', 'platform', 'web-host');
const MOBILE_CSS_PATH = join(WEB_HOST_ROOT, 'mobile.css');

const DESKTOP_CHROME_QUERY_PATTERN =
  /(?:querySelector(?:All)?|closest|matches)\s*(?:<[^>]+>)?\s*\([^)]*(?:\.right-dock|\.folder-browser|\.floating-toolbar|\.chat-floating-button|\.chat-input|\.node-add-to-chat|\.node-ask-bar)/g;

const RATCHET_BASELINE = {
  mobileCssImportantDeclarations: 4,
  mobileCssLineCount: 1721,
  webHostInnerHtmlAssignments: 0,
  webHostDesktopDomQueries: 7,
} as const;

function countLines(text: string): number {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  return normalized.endsWith('\n') ? normalized.split('\n').length - 1 : normalized.split('\n').length;
}

function collectProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProductionTsFiles(full));
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.spec.tsx')
    ) {
      results.push(full);
    }
  }
  return results;
}

describe('web-host H5 override ratchet governance', () => {
  it('does not grow mobile.css !important overrides or line count', () => {
    const css = readFileSync(MOBILE_CSS_PATH, 'utf8');
    const importantCount = (css.match(/!important/g) ?? []).length;
    const lineCount = countLines(css);

    expect(
      importantCount,
      `mobile.css !important count grew (${importantCount} > ${RATCHET_BASELINE.mobileCssImportantDeclarations}). Prefer explicit layout-mode classes or lazy Web-only React components.`,
    ).toBeLessThanOrEqual(RATCHET_BASELINE.mobileCssImportantDeclarations);

    expect(
      lineCount,
      `mobile.css line count grew (${lineCount} > ${RATCHET_BASELINE.mobileCssLineCount}). Extract Web-only React views instead of expanding desktop CSS overrides.`,
    ).toBeLessThanOrEqual(RATCHET_BASELINE.mobileCssLineCount);
  });

  it('does not grow imperative innerHTML or desktop-DOM hijacking in platform/web-host', () => {
    const files = collectProductionTsFiles(WEB_HOST_ROOT);
    let innerHtmlCount = 0;
    let desktopDomQueryCount = 0;

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      innerHtmlCount += (source.match(/\.innerHTML\s*=/g) ?? []).length;
      desktopDomQueryCount += (source.match(DESKTOP_CHROME_QUERY_PATTERN) ?? []).length;
    }

    expect(
      innerHtmlCount,
      `platform/web-host .innerHTML assignments grew (${innerHtmlCount} > ${RATCHET_BASELINE.webHostInnerHtmlAssignments}). Render new H5 UI with lazy Web-only React components instead of raw HTML strings.`,
    ).toBeLessThanOrEqual(RATCHET_BASELINE.webHostInnerHtmlAssignments);

    expect(
      desktopDomQueryCount,
      `platform/web-host desktop-DOM queries grew (${desktopDomQueryCount} > ${RATCHET_BASELINE.webHostDesktopDomQueries}). Pass explicit layout props instead of querying desktop chrome from outside React.`,
    ).toBeLessThanOrEqual(RATCHET_BASELINE.webHostDesktopDomQueries);
  });

  it('forbids direct crypto.randomUUID calls in renderer production code outside randomUuid.ts', () => {
    const rendererRoot = join('src', 'renderer', 'src');
    const allowFile = join(rendererRoot, 'utils', 'randomUuid.ts');
    const collectRendererFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__') continue;
          results.push(...collectRendererFiles(full));
        } else if (
          (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
          !entry.name.endsWith('.d.ts') &&
          !entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.test.tsx') &&
          !entry.name.endsWith('.spec.ts')
        ) {
          results.push(full);
        }
      }
      return results;
    };

    const offenders = collectRendererFiles(rendererRoot).filter((file) => {
      if (file === allowFile) return false;
      const source = readFileSync(file, 'utf8');
      return /\brandomUUID\s*\(/.test(source);
    });

    expect(
      offenders,
      `Direct crypto.randomUUID() breaks plain-HTTP LAN/VPS Web clients (non-secure context). Use randomUuid() from src/renderer/src/utils/randomUuid.ts instead: ${offenders.join(', ')}`,
    ).toEqual([]);
  });
});
