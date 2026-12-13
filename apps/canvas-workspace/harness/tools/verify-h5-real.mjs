#!/usr/bin/env node
/**
 * Real-app H5 + PC Web end-to-end verifier.
 *
 * Launches a real ephemeral `@pulse-coder/vps-daemon` process serving the built
 * `apps/canvas-workspace/dist/web` bundle (or `vite.web.config.ts` with `--dev`),
 * seeds schema-valid workspace metadata, canvas nodes, and conversation history
 * through `/v1/storage/rpc`, and drives Playwright across:
 *   1. Mobile H5 (`390x844`, touch) — Chat, Drawer + Bind Primary Host sheet,
 *      Cards, and Canvas (Frame child hit-test + half-screen Agent drawer).
 *   2. PC Web (`1280x800`) — verifies mobile shells/handles stay hidden.
 *
 * Usage:
 *   node apps/canvas-workspace/harness/tools/verify-h5-real.mjs
 *   node apps/canvas-workspace/harness/tools/verify-h5-real.mjs --browser both --ensure-build
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const DAEMON_ENTRY = path.join(REPO_ROOT, 'apps', 'vps-daemon', 'dist', 'index.cjs');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'apps', 'canvas-workspace', 'dist', 'web');
const VERIFY_TOKEN = 'verify-h5-admin-token-0123456789';
const WORKSPACE_ID = 'ws-h5-verify';
const WORKSPACE_NAME = 'Pulse Mobile Verify';
const FOLDER_NAME = 'Mobile Engineering';

function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, '.harness', 'h5-verify');
  let timeoutMs = 30_000;
  let browserMode = 'chromium';
  let devMode = false;
  let ensureBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === '--timeout' && argv[i + 1]) {
      timeoutMs = Math.max(5_000, Number(argv[++i]) || 30_000);
    } else if (arg === '--browser' && argv[i + 1]) {
      const value = argv[++i].toLowerCase();
      if (!['chromium', 'webkit', 'both'].includes(value)) {
        throw new Error(`Unsupported --browser value "${value}". Use chromium, webkit, or both.`);
      }
      browserMode = value;
    } else if (arg === '--dev') {
      devMode = true;
    } else if (arg === '--ensure-build') {
      ensureBuild = true;
    }
  }
  const browsers = browserMode === 'both' ? ['chromium', 'webkit'] : [browserMode];
  return { outDir, timeoutMs, browsers, devMode, ensureBuild };
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try {
    return require('playwright-core');
  } catch {
    const pnpmDir = path.join(REPO_ROOT, 'node_modules', '.pnpm');
    if (fs.existsSync(pnpmDir)) {
      const entry = fs.readdirSync(pnpmDir).find((name) => name.startsWith('playwright-core@'));
      if (entry) {
        return require(path.join(pnpmDir, entry, 'node_modules', 'playwright-core'));
      }
    }
    throw new Error('Could not resolve playwright-core from repository node_modules.');
  }
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function runCommand(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 'unknown'}.`);
  }
}

function latestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', '.harness', 'coverage'].includes(entry.name)) continue;
    const child = latestMtimeMs(path.join(targetPath, entry.name));
    if (child > newest) newest = child;
  }
  return newest;
}

function isArtifactStale(artifactPath, sourcePaths) {
  if (!fs.existsSync(artifactPath)) return true;
  const artifactMtime = fs.statSync(artifactPath).mtimeMs;
  return sourcePaths.some((src) => latestMtimeMs(src) > artifactMtime);
}

function ensureArtifacts({ devMode, ensureBuild }) {
  const daemonSources = [
    path.join(REPO_ROOT, 'apps', 'vps-daemon', 'src'),
    path.join(REPO_ROOT, 'apps', 'vps-daemon', 'package.json'),
    path.join(REPO_ROOT, 'apps', 'vps-daemon', 'tsup.config.ts'),
  ];
  const webSources = [
    path.join(REPO_ROOT, 'apps', 'canvas-workspace', 'src', 'renderer'),
    path.join(REPO_ROOT, 'apps', 'canvas-workspace', 'src', 'shared'),
    path.join(REPO_ROOT, 'apps', 'canvas-workspace', 'vite.web.config.ts'),
    path.join(REPO_ROOT, 'apps', 'canvas-workspace', 'package.json'),
  ];

  const missingDaemon = !fs.existsSync(DAEMON_ENTRY);
  const webIndex = path.join(WEB_DIST_DIR, 'index.html');
  const missingWeb = !devMode && !fs.existsSync(webIndex);
  const staleDaemon = ensureBuild && isArtifactStale(DAEMON_ENTRY, daemonSources);
  const staleWeb = ensureBuild && !devMode && isArtifactStale(webIndex, webSources);

  if (!missingDaemon && !missingWeb && !staleDaemon && !staleWeb) return;

  if (!ensureBuild) {
    const hints = [];
    if (missingDaemon) hints.push('pnpm --filter @pulse-coder/vps-daemon build');
    if (missingWeb) hints.push('pnpm --filter canvas-workspace build:web');
    throw new Error(
      `Missing build artifacts for real H5 verification. Run "${hints.join(' && ')}" or pass --ensure-build.`,
    );
  }

  if (missingDaemon || staleDaemon) {
    runCommand('pnpm', ['--filter', '@pulse-coder/vps-daemon', 'build'], 'Build vps-daemon');
  }
  if (missingWeb || staleWeb) {
    runCommand('pnpm', ['--filter', 'canvas-workspace', 'build:web'], 'Build canvas-workspace web bundle');
  }
}

async function waitForHttpReady(url, timeoutMs, headers = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function rpcCall(endpoint, token, method, args) {
  const res = await fetch(`${endpoint}/v1/storage/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, args }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) {
    throw new Error(`RPC ${method} failed (${res.status}): ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function seedRealDaemon(endpoint, token, workDir) {
  const now = Date.now();
  const sampleNodes = [
    {
      id: 'frame-1',
      type: 'frame',
      title: 'Release Checklist',
      x: 40,
      y: 40,
      width: 660,
      height: 320,
      data: { color: '#3b82f6', label: 'Release Checklist' },
    },
    {
      id: 'note-1',
      type: 'text',
      title: 'H5 Gesture Guard',
      x: 68,
      y: 112,
      width: 240,
      height: 160,
      data: {
        content: 'Long-press 320ms unlocks node drag; tapping inside a Frame hits this child node.',
        textColor: '#111827',
        backgroundColor: '#ffffff',
        autoSize: false,
      },
    },
    {
      id: 'note-2',
      type: 'text',
      title: 'Streaming Timeline',
      x: 380,
      y: 112,
      width: 240,
      height: 160,
      data: {
        content: 'Thinking and tool steps render in one chronological timeline with compact paths.',
        textColor: '#111827',
        backgroundColor: '#ffffff',
        autoSize: false,
      },
    },
    {
      id: 'agent-1',
      type: 'agent',
      title: 'Claude Live Session',
      x: 40,
      y: 390,
      width: 220,
      height: 210,
      data: {
        sessionId: 'sess-agent-live',
        agentType: 'claude-code',
        status: 'running',
        viewMode: 'running',
        cwd: workDir,
      },
    },
    {
      id: 'agent-2',
      type: 'agent',
      title: 'Codex E2E',
      x: 276,
      y: 390,
      width: 220,
      height: 210,
      data: {
        sessionId: 'sess-agent-2',
        agentType: 'codex',
        status: 'error',
        viewMode: 'restart',
        cwd: workDir,
        scrollback: 'Running mobile H5 suite...\nAssertionError: zoom hud hidden\nExited with code 1\n',
      },
    },
    {
      id: 'agent-3',
      type: 'agent',
      title: 'Gemini Audit',
      x: 512,
      y: 390,
      width: 220,
      height: 210,
      data: {
        sessionId: 'sess-agent-3',
        agentType: 'gemini-cli',
        status: 'idle',
        viewMode: 'setup',
        cwd: workDir,
        lastInitPrompt: 'Audit mobile LOD thresholds and memory guards',
      },
    },
  ];
  const sampleEdges = [{ id: 'edge-1', source: 'note-1', target: 'note-2' }];

  // 1. Seed __workspaces__ manifest (also exercises vps-daemon rootFolder -> WorkspaceDirRegistry sync).
  await rpcCall(endpoint, token, 'canvas.commit', [
    {
      workspaceId: '__workspaces__',
      expectedRevision: null,
      metadata: {
        version: 2,
        activeId: WORKSPACE_ID,
        activeWorkspaceId: WORKSPACE_ID,
        workspaces: [
          {
            id: WORKSPACE_ID,
            name: WORKSPACE_NAME,
            folderId: 'folder-mobile',
            rootFolder: workDir,
            createdAt: now - 3_600_000,
            updatedAt: now,
          },
        ],
        folders: [{ id: 'folder-mobile', name: FOLDER_NAME }],
        updatedAt: now,
      },
      nodes: { put: [] },
      placements: { put: [] },
      edges: { put: [] },
    },
  ]);

  // 2. Seed workspace canvas with valid CanvasNode types (frame + child text nodes).
  await rpcCall(endpoint, token, 'canvas.commit', [
    {
      workspaceId: WORKSPACE_ID,
      expectedRevision: null,
      metadata: {
        version: 2,
        name: WORKSPACE_NAME,
        transform: { x: 0, y: 0, scale: 1 },
        updatedAt: now,
        __canvasCompatibility: {
          placementIds: sampleNodes.map((n) => n.id),
          edgeIds: sampleEdges.map((e) => e.id),
        },
      },
      nodes: {
        put: sampleNodes.map((n) => ({
          id: n.id,
          schemaVersion: 1,
          type: n.type,
          title: n.title,
          data: n.data,
          updatedAt: now,
        })),
      },
      placements: {
        put: sampleNodes.map(({ data: _data, ...placement }) => placement),
      },
      edges: { put: sampleEdges },
    },
  ]);

  // 3. Seed Global Agent conversation scope + timeline message.
  const messages = [
    {
      id: 'msg-1',
      role: 'user',
      content: 'Check the mobile H5 shell across Chat, Cards, and Canvas.',
      timestamp: now - 120_000,
    },
    {
      id: 'msg-2',
      role: 'assistant',
      content: 'All three H5 views are wired against real vps-daemon storage and runtime.',
      timestamp: now - 90_000,
      toolCalls: [
        {
          id: 1,
          name: 'canvas_read_node',
          status: 'succeeded',
          args: { title: 'H5 Gesture Guard' },
          result: 'ok',
          startedAt: now - 104_000,
          finishedAt: now - 101_000,
        },
        {
          id: 2,
          name: 'bash',
          status: 'succeeded',
          args: { command: 'pnpm --filter canvas-workspace test' },
          result: 'ok',
          startedAt: now - 99_000,
          finishedAt: now - 95_000,
        },
      ],
      contentBlocks: [
        {
          type: 'thinking',
          text: 'Inspect the seeded workspace metadata, Frame hierarchy, and mobile shell bounds.',
          startedAt: now - 106_000,
          finishedAt: now - 104_000,
        },
        { type: 'tool', toolId: 1 },
        { type: 'tool', toolId: 2 },
        {
          type: 'text',
          text: 'All three H5 views are wired against real vps-daemon storage and runtime.',
        },
      ],
    },
  ];

  const history = Array.from({ length: 24 }, (_, index) => ({
    id: `history-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `H5 history entry ${index + 1} for the scroll-restoration check.`,
    timestamp: now - 150_000 + index,
  }));
  const shortMessage = {
    id: 'msg-short',
    role: 'user',
    content: 'Short H5 conversation for the session switch.',
    timestamp: now - 60_000,
  };

  await rpcCall(endpoint, token, 'conversationScopes.commit', [
    {
      scopeId: '__global_chat__',
      expectedRevision: null,
      currentSessionId: 'sess-h5-1',
      conversations: [
        {
          sessionId: 'sess-h5-1',
          expectedRevision: null,
          metadata: {
            title: 'H5 Verification Chat',
            pinned: false,
            createdAt: now - 600_000,
            updatedAt: now,
            messageCount: history.length + messages.length,
          },
          replaceMessages: [...history, ...messages],
        },
        {
          sessionId: 'sess-h5-2',
          expectedRevision: null,
          metadata: {
            title: 'Short H5 Chat',
            pinned: false,
            createdAt: now - 300_000,
            updatedAt: now - 60_000,
            messageCount: 1,
          },
          replaceMessages: [shortMessage],
        },
      ],
    },
  ]);

  // 4. Verify backend protocol parity: manifest rootFolder synced into WorkspaceDirRegistry.
  const statusRes = await fetch(
    `${endpoint}/v1/agent/status?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const statusBody = await statusRes.json().catch(() => null);
  if (!statusRes.ok || statusBody?.cwd !== workDir) {
    throw new Error(
      `Expected /v1/agent/status cwd="${workDir}" after __workspaces__ commit, got status=${statusRes.status} body=${JSON.stringify(statusBody)}`,
    );
  }

  // 5. Spawn a real live PTY on vps-daemon so H5 MobilePtyPreview verifies real /v1/pty/:id/scrollback.
  const spawnRes = await fetch(`${endpoint}/v1/pty/spawn`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id: 'sess-agent-live',
      cols: 80,
      rows: 24,
      cwd: workDir,
      workspaceId: WORKSPACE_ID,
    }),
  });
  if (!spawnRes.ok) {
    throw new Error(`Failed to spawn live verify PTY: HTTP ${spawnRes.status}`);
  }
  await fetch(`${endpoint}/v1/pty/sess-agent-live/write`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data: 'echo H5_REAL_SCROLLBACK_OK\n' }),
  });
  const scrollbackDeadline = Date.now() + 5_000;
  let scrollbackReady = false;
  while (Date.now() < scrollbackDeadline) {
    const sbRes = await fetch(`${endpoint}/v1/pty/sess-agent-live/scrollback?maxChars=1024`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const sbBody = await sbRes.json().catch(() => null);
    if (sbRes.ok && typeof sbBody?.text === 'string' && sbBody.text.includes('H5_REAL_SCROLLBACK_OK')) {
      scrollbackReady = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!scrollbackReady) {
    throw new Error('Live verify PTY did not produce H5_REAL_SCROLLBACK_OK in scrollback');
  }
}

function attachNetworkAndErrorGuards(page) {
  const pageErrors = [];
  const failedRequests = [];
  page.on('pageerror', (err) => {
    const detail = err.stack ? err.stack.split('\n').slice(0, 3).join(' <- ') : err.message || String(err);
    pageErrors.push(detail);
  });
  page.on('response', (res) => {
    const url = res.url();
    if (url.includes('/v1/') && res.status() >= 400) {
      failedRequests.push(`${res.status()} ${res.request().method()} ${url}`);
    }
  });
  return { pageErrors, failedRequests };
}

async function assertNoHorizontalOverflow(page, label, maxWidth = 392) {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  if (scrollWidth > maxWidth) {
    throw new Error(`Horizontal overflow on ${label}: scrollWidth=${scrollWidth} > ${maxWidth}`);
  }
}

async function verifyMobileFlow(browser, browserName, appUrl, outDir, timeoutMs) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);

  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForSelector('[data-h5-tab="chat"]', { state: 'visible', timeout: timeoutMs });
    await page.waitForTimeout(900);

    const tabs = [];

    // --- 1. Chat tab checks ---
    await page.click('[data-h5-tab="chat"]');
    await page.waitForTimeout(400);
    await page.waitForSelector('.chat-input-box, [contenteditable="true"], textarea', { timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(400);

    const toolHeader = page.locator('.chat-tool-calls-section-header, button:has-text("Worked")').first();
    if (await toolHeader.isVisible().catch(() => false)) {
      await toolHeader.click();
      await page.waitForTimeout(300);
    }

    const composerCheck = await page.evaluate(() => {
      const box = document.querySelector('.chat-input-box');
      if (!box) return { found: false, clipped: [] };
      const boxRect = box.getBoundingClientRect();
      const buttons = Array.from(box.querySelectorAll('.chat-input-footer button'));
      const clipped = buttons
        .map((btn) => {
          const r = btn.getBoundingClientRect();
          return {
            label: btn.getAttribute('aria-label') || btn.textContent?.trim() || '',
            right: r.right,
            boxRight: boxRect.right,
          };
        })
        .filter((item) => item.right > item.boxRight + 1);
      return { found: true, clipped };
    });
    if (composerCheck.found && composerCheck.clipped.length > 0) {
      throw new Error(`[${browserName}] Composer footer button clipped: ${JSON.stringify(composerCheck.clipped)}`);
    }

    // Simulated iOS keyboard visualViewport anchor check
    await page.evaluate(() => {
      document.documentElement.dataset.pulseH5Keyboard = 'true';
      document.documentElement.style.setProperty('--h5-vv-height', '390px');
      document.documentElement.style.setProperty('--h5-vv-offset-top', '40px');
    });
    await page.waitForTimeout(250);
    const kbCheck = await page.evaluate(() => {
      const topbar = document.querySelector('[data-h5-chat-topbar]');
      const box = document.querySelector('.chat-input-box');
      return {
        topbarTop: topbar ? topbar.getBoundingClientRect().top : null,
        boxBottom: box ? box.getBoundingClientRect().bottom : null,
      };
    });
    if (kbCheck.topbarTop !== null && kbCheck.topbarTop < 40) {
      throw new Error(`[${browserName}] Floating topbar drifted above visualViewport offsetTop (${kbCheck.topbarTop} < 40)`);
    }
    if (kbCheck.boxBottom !== null && kbCheck.boxBottom > 434) {
      throw new Error(`[${browserName}] Composer pushed behind iOS keyboard (${kbCheck.boxBottom} > 434)`);
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.pulseH5Keyboard;
      document.documentElement.style.removeProperty('--h5-vv-height');
      document.documentElement.style.removeProperty('--h5-vv-offset-top');
    });
    await page.waitForTimeout(200);
    await assertNoHorizontalOverflow(page, `${browserName}/chat`);
    const chatShot = path.join(outDir, `h5-${browserName}-chat.png`);
    await page.screenshot({ path: chatShot });
    tabs.push({ tab: 'chat', screenshot: chatShot });

    const chatScroller = page.locator('.chat-page .chat-messages');
    const sessionRail = page.locator('#chat-page-session-rail');
    const selectSession = async (title) => {
      const railToggle = page.locator('.chat-page-topbar [aria-controls="chat-page-session-rail"]');
      if (await railToggle.getAttribute('aria-expanded') !== 'true') {
        await page.click('[data-h5-action="chat-history"]');
      }
      await sessionRail.getByText(title, { exact: true }).click({ timeout: 5_000 });
    };
    const savedScrollTop = await chatScroller.evaluate((el) => {
      el.scrollTop = 240;
      return el.scrollTop;
    });
    if (savedScrollTop !== 240) throw new Error(`[${browserName}] Long chat fixture cannot scroll to 240px.`);
    await selectSession('Short H5 Chat');
    await chatScroller.getByText('Short H5 conversation for the session switch.').waitFor();
    await selectSession('H5 Verification Chat');
    const firstChatFrame = await (await page.waitForFunction(() => {
      const scroller = document.querySelector('.chat-page .chat-messages');
      return scroller?.clientHeight > 0 && scroller.textContent.includes('H5 history entry 1 for')
        && { scrollTop: scroller.scrollTop };
    }, undefined, { timeout: 5_000 })).jsonValue();
    if (Math.abs(firstChatFrame.scrollTop - savedScrollTop) > 1) {
      throw new Error(`[${browserName}] First Chat frame after session switch: expected scrollTop ${savedScrollTop}, got ${firstChatFrame.scrollTop}`);
    }
    if (await page.locator('.chat-page-topbar [aria-controls="chat-page-session-rail"]').getAttribute('aria-expanded') === 'true') {
      await page.click('[data-h5-action="chat-history"]');
    }

    // --- 2. Mobile Drawer + Bind Primary Host bottom sheet ---
    await page.locator('[data-h5-chat-topbar] [data-h5-action="open-drawer"]').first().click();
    await page.waitForSelector('.pulse-h5-drawer', { state: 'visible', timeout: 5_000 });
    const drawerText = await page.locator('.pulse-h5-drawer').innerText();
    if (!drawerText.includes(WORKSPACE_NAME) || !drawerText.includes(FOLDER_NAME)) {
      throw new Error(
        `[${browserName}] Drawer missing real workspace/folder names ("${WORKSPACE_NAME}", "${FOLDER_NAME}"). Got: ${drawerText.slice(0, 240)}`,
      );
    }
    if (drawerText.includes(WORKSPACE_ID)) {
      throw new Error(`[${browserName}] Drawer leaked raw workspace ID "${WORKSPACE_ID}" instead of display name.`);
    }

    const bindBtn = page.locator('[data-drawer-bind-primary]');
    if (await bindBtn.isVisible().catch(() => false)) {
      await bindBtn.click();
      await page.waitForSelector('#pulse-h5-bind-primary-sheet', { state: 'visible', timeout: 5_000 });
      const sheetStyleCheck = await page.evaluate(() => {
        const input = document.querySelector('#pulse-h5-bind-primary-sheet .pulse-h5-bind-input');
        const submit = document.querySelector('#pulse-h5-bind-primary-sheet .pulse-h5-bind-submit');
        if (!input || !submit) return { ok: false, reason: 'missing .pulse-h5-bind-input or .pulse-h5-bind-submit' };
        const inputCs = getComputedStyle(input);
        const submitCs = getComputedStyle(submit);
        const submitRect = submit.getBoundingClientRect();
        return {
          ok:
            Number.parseFloat(inputCs.paddingLeft) >= 8 &&
            Number.parseFloat(inputCs.borderRadius) >= 6 &&
            Number.parseFloat(submitCs.borderRadius) >= 6 &&
            submitRect.right <= window.innerWidth + 1 &&
            submitRect.width >= 200,
          inputPadding: inputCs.paddingLeft,
          inputRadius: inputCs.borderRadius,
          submitRadius: submitCs.borderRadius,
          submitWidth: submitRect.width,
        };
      });
      if (!sheetStyleCheck.ok) {
        throw new Error(`[${browserName}] Bind Primary Host sheet styling regression: ${JSON.stringify(sheetStyleCheck)}`);
      }
      await page.evaluate(() => {
        document.getElementById('pulse-h5-bind-primary-sheet')?.remove();
      });
    }
    // Close drawer cleanly
    await page.evaluate(() => {
      document.querySelectorAll('.pulse-h5-drawer-backdrop').forEach((el) => el.remove());
    });
    await page.waitForTimeout(200);

    // --- 3. Cards tab checks ---
    await page.click('[data-h5-tab="cards"]');
    await page.waitForSelector('.pulse-h5-card', { timeout: 6_000 });
    await page.waitForTimeout(300);
    const cardsWsLabel = (await page.locator('[data-h5-cards-ws-label]').innerText()).trim();
    if (cardsWsLabel !== WORKSPACE_NAME) {
      throw new Error(`[${browserName}] Expected Cards topbar label "${WORKSPACE_NAME}", got "${cardsWsLabel}"`);
    }
    const cardCount = await page.locator('.pulse-h5-card').count();
    if (cardCount < 2) {
      throw new Error(`[${browserName}] Expected at least 2 rendered cards, got ${cardCount}`);
    }
    await assertNoHorizontalOverflow(page, `${browserName}/cards`);
    const cardsShot = path.join(outDir, `h5-${browserName}-cards.png`);
    await page.screenshot({ path: cardsShot });
    tabs.push({ tab: 'cards', cardCount, screenshot: cardsShot });

    // --- 4. Canvas tab checks (Frame child hit-test + half-screen Agent drawer) ---
    await page.click('[data-h5-tab="canvas"]');
    await page.waitForSelector('[data-node-id="note-1"]', { state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(400);
    const canvasWsLabel = (await page.locator('[data-h5-canvas-ws-label]').innerText()).trim();
    if (canvasWsLabel !== WORKSPACE_NAME) {
      throw new Error(`[${browserName}] Expected Canvas topbar label "${WORKSPACE_NAME}", got "${canvasWsLabel}"`);
    }

    // Verify child node inside Frame is hit-testable (not occluded by Frame stacking context).
    const hitCheck = await page.evaluate(() => {
      const child = document.querySelector('[data-node-id="note-1"]');
      if (!child) return { ok: false, reason: 'child node-1 not found' };
      const rect = child.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const hitNode = hit?.closest('[data-node-id]');
      return {
        ok: hitNode?.getAttribute('data-node-id') === 'note-1',
        hitNodeId: hitNode?.getAttribute('data-node-id') ?? null,
        hitClass: hit?.className ?? null,
      };
    });
    if (!hitCheck.ok) {
      throw new Error(`[${browserName}] Frame child node-1 occluded in hit-test: ${JSON.stringify(hitCheck)}`);
    }

    // Select the child node inside the Frame, then tap Add-to-Chat to open the half-screen Pulse Agent drawer.
    await page.locator('[data-node-id="note-1"]').click();
    await page.waitForTimeout(250);
    const addToChatBtn = page.locator('[data-node-id="note-1"] .node-add-to-chat').first();
    await addToChatBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await addToChatBtn.click();
    await page.waitForFunction(() => document.documentElement.dataset.pulseH5CanvasChat === 'half', { timeout: 5_000 });
    await page.waitForTimeout(300);
    const drawerRect = await page.evaluate(() => {
      const dock = document.querySelector('.right-dock');
      const handle = document.querySelector('.pulse-h5-canvas-chat-handle');
      return {
        dockTop: dock ? dock.getBoundingClientRect().top : null,
        handleDisplay: handle ? getComputedStyle(handle).display : null,
      };
    });
    if (drawerRect.dockTop === null || drawerRect.dockTop < 120 || drawerRect.handleDisplay === 'none') {
      throw new Error(`[${browserName}] Half-screen canvas chat drawer layout invalid: ${JSON.stringify(drawerRect)}`);
    }
    await page.locator('[data-h5-canvas-chat="close"]').click();
    await page.waitForFunction(() => !document.documentElement.dataset.pulseH5CanvasChat, { timeout: 5_000 });

    // Verify persistent zoom group is hidden on phones, and 3 Coding Agents are readable without xterm.
    const persistentZoomCount = await page.locator('.zoom-indicator-group').count();
    if (persistentZoomCount !== 0) {
      throw new Error(`[${browserName}] Expected persistent .zoom-indicator-group to be hidden on mobile, found ${persistentZoomCount}`);
    }

    // Open Canvas "更多" menu, verify single-hand zoom controls, fit all to see multi-node + 3 Coding Agents, then zoom in.
    const canvasMoreBtn = page.locator('[data-h5-canvas-topbar] [data-h5-action="more"]');
    await canvasMoreBtn.click();
    await page.waitForSelector('[data-h5-canvas-zoom-section]', { state: 'visible', timeout: 5_000 });
    await page.waitForTimeout(220);
    const zoomMenuShot = path.join(outDir, `h5-${browserName}-canvas-zoom-menu.png`);
    await page.screenshot({ path: zoomMenuShot });

    await page.locator('[data-canvas-zoom="fit-all"]').click();
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('.canvas-node-mobile-pty')).some(
        (el) => (el.textContent ?? '').includes('H5_REAL_SCROLLBACK_OK'),
      ),
      undefined,
      { timeout: 6_000 },
    );
    await page.waitForTimeout(250);
    const multiAgentCheck = await page.evaluate(() => {
      const ptyCards = Array.from(document.querySelectorAll('.canvas-node-mobile-pty'));
      const xtermCount = document.querySelectorAll('.xterm').length;
      const summaries = ptyCards.map((el) => ({
        status: el.getAttribute('data-mobile-pty-status'),
        text: el.textContent ?? '',
      }));
      return {
        ptyCount: ptyCards.length,
        xtermCount,
        hasLiveOnlineScrollback: summaries.some(
          (s) => s.status === 'online' && s.text.includes('会话在线') && s.text.includes('H5_REAL_SCROLLBACK_OK'),
        ),
        hasCodexError: summaries.some((s) => s.status === 'error' && s.text.includes('Exited with code 1')),
        hasGeminiEmpty: summaries.some((s) => s.status === 'setup' && s.text.includes('暂无可用输出')),
      };
    });
    if (
      multiAgentCheck.ptyCount < 3 ||
      multiAgentCheck.xtermCount !== 0 ||
      !multiAgentCheck.hasLiveOnlineScrollback ||
      !multiAgentCheck.hasCodexError ||
      !multiAgentCheck.hasGeminiEmpty
    ) {
      throw new Error(`[${browserName}] Multi-agent mobile preview check failed: ${JSON.stringify(multiAgentCheck)}`);
    }
    const agentsShot = path.join(outDir, `h5-${browserName}-canvas-agents.png`);
    await page.screenshot({ path: agentsShot });

    // Record the first rendered canvas frame after a tab switch with a custom zoom (via "更多" menu).
    const canvasTransform = page.locator('.canvas-host[data-active="on"] .canvas-transform');
    const initialTransform = await canvasTransform.evaluate((el) => el.style.transform);
    await canvasMoreBtn.click();
    await page.waitForSelector('[data-canvas-zoom="zoom-in"]', { state: 'visible', timeout: 5_000 });
    await page.locator('[data-canvas-zoom="zoom-in"]').click();
    await page.waitForFunction((initial) => {
      const layer = document.querySelector('.canvas-host[data-active="on"] .canvas-transform');
      return layer && layer.style.transform !== initial && !layer.classList.contains('canvas-transform--moving');
    }, initialTransform, { timeout: 5_000 });
    const hudVisibleNow = await page.locator('.zoom-indicator-mobile-hud').getAttribute('data-visible');
    if (hudVisibleNow !== 'true') {
      throw new Error(`[${browserName}] Expected transient .zoom-indicator-mobile-hud to show after zoom, got data-visible=${hudVisibleNow}`);
    }
    // Close the "更多" sheet and confirm HUD auto-hides after ~1s.
    await page.locator('[data-sheet-close]').click();
    await page.waitForFunction(
      () => document.querySelector('.zoom-indicator-mobile-hud')?.getAttribute('data-visible') === 'false',
      undefined,
      { timeout: 3_000 },
    );
    const zoomedTransform = await canvasTransform.evaluate((el) => getComputedStyle(el).transform);
    for (const tab of ['cards', 'chat']) {
      await page.click(`[data-h5-tab="${tab}"]`);
      await canvasTransform.waitFor({ state: 'detached', timeout: 5_000 });
      await page.click('[data-h5-tab="canvas"]');
      const firstFrame = await (await page.waitForFunction(() => {
        const node = document.querySelector('.canvas-host[data-active="on"] [data-node-id="note-1"]');
        const layer = node?.closest('.canvas-transform');
        return layer && node.getBoundingClientRect().width > 0 && { transform: getComputedStyle(layer).transform };
      }, undefined, { timeout: 5_000 })).jsonValue();
      if (firstFrame.transform !== zoomedTransform) {
        throw new Error(`[${browserName}] First Canvas frame after ${tab}: expected ${zoomedTransform}, got ${firstFrame.transform}`);
      }
    }

    await assertNoHorizontalOverflow(page, `${browserName}/canvas`);
    const canvasShot = path.join(outDir, `h5-${browserName}-canvas.png`);
    await page.screenshot({ path: canvasShot });
    tabs.push({ tab: 'canvas', frameChildHitOk: true, canvasChatDrawerOk: true, screenshot: canvasShot });

    if (pageErrors.length > 0) {
      throw new Error(`[${browserName}/mobile] Observed ${pageErrors.length} pageerror(s): ${pageErrors.join(' | ')}`);
    }
    if (failedRequests.length > 0) {
      throw new Error(`[${browserName}/mobile] Observed failed /v1/ API requests: ${failedRequests.join(' | ')}`);
    }

    return { viewport: '390x844', tabs };
  } finally {
    await context.close();
  }
}

async function verifyDesktopWebRegression(browser, browserName, appUrl, timeoutMs) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    isMobile: false,
    hasTouch: false,
  });
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);

  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForSelector('#root', { state: 'attached', timeout: timeoutMs });
    await page.waitForTimeout(1_000);

    const desktopLeak = await page.evaluate(() => {
      const shell = document.querySelector('.pulse-h5-shell');
      const shellDisplay = shell ? getComputedStyle(shell).display : 'absent';
      // Probe computed style of .pulse-h5-canvas-chat-handle on desktop width (> 768px)
      const probe = document.createElement('div');
      probe.className = 'pulse-h5-canvas-chat-handle';
      document.body.appendChild(probe);
      const handleDisplay = getComputedStyle(probe).display;
      probe.remove();
      return { shellDisplay, handleDisplay };
    });

    if (desktopLeak.shellDisplay !== 'none' && desktopLeak.shellDisplay !== 'absent') {
      throw new Error(`[${browserName}/pc-web] .pulse-h5-shell leaked on 1280x800 (display=${desktopLeak.shellDisplay})`);
    }
    if (desktopLeak.handleDisplay !== 'none') {
      throw new Error(
        `[${browserName}/pc-web] .pulse-h5-canvas-chat-handle leaked on 1280x800 (display=${desktopLeak.handleDisplay})`,
      );
    }
    if (pageErrors.length > 0) {
      throw new Error(`[${browserName}/pc-web] Observed ${pageErrors.length} pageerror(s): ${pageErrors.join(' | ')}`);
    }
    if (failedRequests.length > 0) {
      throw new Error(`[${browserName}/pc-web] Observed failed /v1/ API requests: ${failedRequests.join(' | ')}`);
    }
    return { viewport: '1280x800', desktopLeakFree: true };
  } finally {
    await context.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  ensureArtifacts(opts);

  const playwright = loadPlaywright();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-h5-verify-'));
  const homeDir = path.join(tmpRoot, 'home');
  const dataDir = path.join(tmpRoot, 'data');
  const workDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Pulse Mobile Verify\nReal workspace directory fixture.\n');

  const daemonPort = await findFreePort();
  const daemonEndpoint = `http://127.0.0.1:${daemonPort}`;
  const daemonEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PULSE_VPS_HOST: '127.0.0.1',
    PULSE_VPS_PORT: String(daemonPort),
    PULSE_VPS_TOKEN: VERIFY_TOKEN,
    PULSE_VPS_DATA_DIR: dataDir,
    PULSE_VPS_WORKDIR: workDir,
    ...(opts.devMode ? {} : { PULSE_VPS_WEB_DIR: WEB_DIST_DIR }),
  };

  const daemonProc = spawn(process.execPath, [DAEMON_ENTRY], {
    cwd: REPO_ROOT,
    env: daemonEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let daemonStderr = '';
  daemonProc.stderr.on('data', (chunk) => {
    daemonStderr += String(chunk);
  });

  let viteProc = null;
  let viteStderr = '';
  const openBrowsers = [];

  try {
    await waitForHttpReady(`${daemonEndpoint}/health`, opts.timeoutMs);
    await seedRealDaemon(daemonEndpoint, VERIFY_TOKEN, workDir);

    let appOrigin = daemonEndpoint;
    if (opts.devMode) {
      const vitePort = await findFreePort();
      appOrigin = `http://127.0.0.1:${vitePort}`;
      viteProc = spawn(
        'pnpm',
        [
          '--filter',
          'canvas-workspace',
          'exec',
          'vite',
          '--config',
          'vite.web.config.ts',
          '--host',
          '127.0.0.1',
          '--port',
          String(vitePort),
          '--strictPort',
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, PULSE_VPS_ENDPOINT: daemonEndpoint },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        },
      );
      viteProc.stderr.on('data', (chunk) => {
        viteStderr += String(chunk);
      });
      await waitForHttpReady(appOrigin, opts.timeoutMs);
    }

    const appUrl = `${appOrigin}/?endpoint=${encodeURIComponent(daemonEndpoint)}&token=${encodeURIComponent(VERIFY_TOKEN)}`;
    const results = [];

    for (const browserName of opts.browsers) {
      const launcher = playwright[browserName];
      if (!launcher) {
        throw new Error(`Playwright browser "${browserName}" is unavailable.`);
      }
      const launchOptions = { headless: true };
      if (browserName === 'chromium') {
        const executablePath = findChromeExecutable();
        if (executablePath) launchOptions.executablePath = executablePath;
        launchOptions.args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
      }
      const browser = await launcher.launch(launchOptions);
      openBrowsers.push(browser);
      const mobile = await verifyMobileFlow(browser, browserName, appUrl, opts.outDir, opts.timeoutMs);
      const desktop = await verifyDesktopWebRegression(browser, browserName, appUrl, opts.timeoutMs);
      await browser.close();
      results.push({ browser: browserName, mobile, desktop });
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: opts.devMode ? 'vite-dev + real-vps-daemon' : 'dist-web + real-vps-daemon',
          outDir: opts.outDir,
          results,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    if (daemonStderr.trim()) console.error('vps-daemon stderr:', daemonStderr.trim().slice(-1200));
    if (viteStderr.trim()) console.error('vite stderr:', viteStderr.trim().slice(-1200));
    process.exitCode = 1;
  } finally {
    for (const browser of openBrowsers) {
      await browser.close().catch(() => {});
    }
    for (const proc of [viteProc, daemonProc]) {
      if (proc?.pid) {
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          proc.kill('SIGTERM');
        }
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
