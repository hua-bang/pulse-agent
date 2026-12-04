#!/usr/bin/env node
/**
 * Real-app H5 mobile viewport verifier.
 *
 * Launches the real Pulse Canvas web renderer (`vite.web.config.ts`) against an
 * ephemeral mock `vps-daemon`, drives it in Playwright at iPhone viewport
 * (390x844, isMobile: true, hasTouch: true, deviceScaleFactor: 2), verifies
 * zero pageerrors across Chat / Cards / Canvas tabs, and saves real screenshots.
 *
 * Usage:
 *   node apps/canvas-workspace/harness/tools/verify-h5-real.mjs [--out <dir>]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');

function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, '.harness', 'h5-verify');
  let timeoutMs = 30000;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === '--timeout' && argv[i + 1]) {
      timeoutMs = Math.max(5000, Number(argv[++i]) || 30000);
    }
  }
  return { outDir, timeoutMs };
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

function createMockDaemon() {
  const now = Date.now();
  const sampleWorkspace = {
    id: 'ws-h5-verify',
    name: 'Pulse Mobile Verify',
    updatedAt: now,
    createdAt: now - 3600_000,
  };
  const sampleCanvas = {
    version: 2,
    revision: 1,
    updatedAt: now,
    transform: { x: 0, y: 0, scale: 1 },
    nodes: [
      {
        id: 'frame-1',
        type: 'frame',
        title: 'Release Checklist',
        x: 40,
        y: 40,
        width: 560,
        height: 320,
        data: { color: 'blue' },
      },
      {
        id: 'note-1',
        type: 'markdown',
        title: 'H5 Gesture Guard',
        x: 64,
        y: 96,
        width: 240,
        height: 160,
        data: {
          content: 'Long-press 320ms to unlock node drag; quick swipe pans the canvas smoothly.',
        },
      },
      {
        id: 'note-2',
        type: 'markdown',
        title: 'Streaming Timeline',
        x: 332,
        y: 96,
        width: 240,
        height: 160,
        data: {
          content: 'Thinking and tool steps render in one chronological timeline with compact paths.',
        },
      },
    ],
    edges: [
      {
        id: 'edge-1',
        source: 'note-1',
        target: 'note-2',
      },
    ],
  };
  const sampleSession = {
    id: 'sess-h5-1',
    title: 'H5 Verification Chat',
    updatedAt: now,
    createdAt: now - 600_000,
    messages: [
      {
        id: 'msg-1',
        role: 'user',
        content: 'Check the mobile H5 shell across Chat, Cards, and Canvas.',
        timestamp: now - 120_000,
      },
      {
        id: 'msg-2',
        role: 'assistant',
        content: 'All three H5 views are wired against the shared Canvas renderer with mobile touch guards.',
        timestamp: now - 90_000,
        toolCalls: [
          {
            id: 1,
            name: 'canvas_read_node',
            status: 'succeeded',
            args: { title: 'Pulse Canvas 产品截图' },
            result: 'ok',
            startedAt: now - 104_000,
            finishedAt: now - 101_000,
          },
          {
            id: 2,
            name: 'ls',
            status: 'succeeded',
            args: { path: 'apps/canvas-workspace' },
            result: 'ok',
            startedAt: now - 101_000,
            finishedAt: now - 99_000,
          },
          {
            id: 3,
            name: 'bash',
            status: 'succeeded',
            args: { command: 'git status --short' },
            result: 'ok',
            startedAt: now - 99_000,
            finishedAt: now - 95_000,
          },
          {
            id: 4,
            name: 'bash',
            status: 'succeeded',
            args: { command: 'pnpm --filter canvas-workspace test' },
            result: 'ok',
            startedAt: now - 95_000,
            finishedAt: now - 90_000,
          },
        ],
        contentBlocks: [
          {
            type: 'thinking',
            text: '先读取画布里的产品截图节点并检查工作区目录结构，确认 H5 改动范围。',
            startedAt: now - 106_000,
            finishedAt: now - 104_000,
          },
          { type: 'tool', toolId: 1 },
          { type: 'tool', toolId: 2 },
          {
            type: 'thinking',
            text: '目录结构确认完毕，接下来检查 git 状态并运行 canvas-workspace 单元测试确保无回归。',
            startedAt: now - 99_500,
            finishedAt: now - 99_000,
          },
          { type: 'tool', toolId: 3 },
          { type: 'tool', toolId: 4 },
          {
            type: 'text',
            text: 'All three H5 views are wired against the shared Canvas renderer with mobile touch guards.',
          },
        ],
      },
    ],
  };

  const nowIso = new Date(now).toISOString();
  const sampleCanvasDoc = {
    generation: 'gen-verify-1',
    workspaceId: sampleWorkspace.id,
    revision: 1,
    metadata: {
      version: 2,
      name: sampleWorkspace.name,
      transform: sampleCanvas.transform,
      updatedAt: now,
    },
    nodes: sampleCanvas.nodes,
    placements: sampleCanvas.nodes,
    edges: sampleCanvas.edges,
  };
  const manifestCanvasDoc = {
    generation: 'gen-verify-1',
    workspaceId: '__workspaces__',
    revision: 1,
    metadata: {
      version: 2,
      activeWorkspaceId: sampleWorkspace.id,
      workspaces: [sampleWorkspace],
      updatedAt: now,
    },
    nodes: [],
    placements: [],
    edges: [],
  };
  const sampleConversationRecord = {
    generation: 'gen-verify-1',
    scopeId: '__global_chat__',
    sessionId: sampleSession.id,
    revision: 1,
    metadata: {
      title: sampleSession.title,
      pinned: false,
      updatedAt: now,
      createdAt: now - 600_000,
      messageCount: sampleSession.messages.length,
    },
    messages: sampleSession.messages,
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const sendJson = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    if (pathname === '/health') return sendJson(200, { ok: true });
    if (pathname === '/v1/meta' || pathname === '/v1/auth/me') {
      return sendJson(200, {
        ok: true,
        role: 'admin',
        hostId: 'verify-h5-host',
        user: 'verify',
        version: '0.1.0-verify',
      });
    }
    if (pathname === '/v1/storage/rpc' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        try {
          const { method, args = [] } = JSON.parse(raw || '{}');
          if (method === 'canvas.list') {
            return sendJson(200, {
              ok: true,
              result: {
                items: [
                  {
                    workspaceId: sampleWorkspace.id,
                    revision: 1,
                    metadata: {
                      name: sampleWorkspace.name,
                      updatedAt: now,
                      createdAt: sampleWorkspace.createdAt,
                    },
                  },
                ],
                nextCursor: null,
              },
            });
          }
          if (method === 'canvas.read') {
            const wsId = args[0];
            return sendJson(200, {
              ok: true,
              result: wsId === '__workspaces__' ? manifestCanvasDoc : sampleCanvasDoc,
            });
          }
          if (method === 'conversations.list') {
            return sendJson(200, {
              ok: true,
              result: { items: [sampleConversationRecord], nextCursor: null },
            });
          }
          if (method === 'conversations.read') {
            return sendJson(200, { ok: true, result: sampleConversationRecord });
          }
          if (method === 'conversationScopes.read') {
            return sendJson(200, {
              ok: true,
              result: {
                scopeId: '__global_chat__',
                currentSessionId: sampleSession.id,
                revision: 1,
                updatedAt: nowIso,
              },
            });
          }
          if (method === 'conversationScopes.list') {
            return sendJson(200, { ok: true, result: { items: [], nextCursor: null } });
          }
          if (method === 'changes.latestCursor') {
            return sendJson(200, { ok: true, result: 0 });
          }
          if (method === 'changes.read') {
            return sendJson(200, { ok: true, result: { items: [], nextCursor: null } });
          }
          return sendJson(200, { ok: true, result: null });
        } catch {
          return sendJson(200, { ok: true, result: null });
        }
      });
      return;
    }
    if (pathname === '/v1/agent/status') {
      return sendJson(200, { configured: true, model: 'mock-verify', activeRuns: [] });
    }
    if (pathname === '/v1/agent/runs') {
      return sendJson(200, { runs: [] });
    }
    if (pathname === '/v1/presence') {
      return sendJson(200, { peers: [{ id: 'self', label: 'Verify' }] });
    }
    if (pathname === '/v1/web-mounts' || pathname.startsWith('/v1/web-mounts/')) {
      return sendJson(200, { ok: true, mounts: [] });
    }
    return sendJson(200, { ok: true, items: [] });
  });

  return server;
}

async function waitForHttpReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const { outDir, timeoutMs } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = loadPlaywright();
  const executablePath = findChromeExecutable();

  const mockServer = createMockDaemon();
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockServer.address();
  const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0;
  const mockEndpoint = `http://127.0.0.1:${mockPort}`;

  const vitePort = await findFreePort();
  const viteUrl = `http://127.0.0.1:${vitePort}`;
  const viteProc = spawn(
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
      env: { ...process.env, PULSE_VPS_ENDPOINT: mockEndpoint },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );

  let viteStderr = '';
  viteProc.stderr.on('data', (chunk) => {
    viteStderr += String(chunk);
  });

  let browser;
  try {
    await waitForHttpReady(viteUrl, timeoutMs);

    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();

    const pageErrors = [];
    page.on('pageerror', (err) => {
      const detail = err.stack ? err.stack.split('\n').slice(0, 3).join(' <- ') : (err.message || String(err));
      pageErrors.push(detail);
    });

    const targetUrl = `${viteUrl}/?endpoint=${encodeURIComponent(mockEndpoint)}&token=verify-h5-tok`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForSelector('[data-h5-tab="chat"]', { state: 'visible', timeout: timeoutMs });
    await page.waitForTimeout(800);

    const tabs = [];
    for (const tab of ['chat', 'cards', 'canvas']) {
      await page.click(`[data-h5-tab="${tab}"]`);
      await page.waitForTimeout(500);

      const mode = await page.evaluate(() => document.documentElement.dataset.pulseH5Tab || '');
      if (mode !== tab) {
        throw new Error(`Expected data-pulse-h5-tab="${tab}", got "${mode}"`);
      }

      let cardCount = 0;
      if (tab === 'chat') {
        await page
          .waitForSelector('.chat-input-box, [contenteditable="true"], textarea', { timeout: 8000 })
          .catch(() => {});
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(outDir, 'h5-chat-collapsed.png') });
        const toolHeader = page.locator('.chat-tool-calls-section-header, button:has-text("Worked")').first();
        if (await toolHeader.isVisible().catch(() => false)) {
          await toolHeader.click();
          await page.waitForTimeout(300);
        }

        const composerCheck = await page.evaluate(() => {
          const box = document.querySelector('.chat-input-box');
          if (!box) return { found: false };
          const boxRect = box.getBoundingClientRect();
          const buttons = Array.from(box.querySelectorAll('.chat-input-footer button'));
          const clipped = buttons
            .map((btn) => {
              const r = btn.getBoundingClientRect();
              return { label: btn.getAttribute('aria-label') || btn.textContent?.trim() || '', right: r.right, boxRight: boxRect.right };
            })
            .filter((item) => item.right > item.boxRight + 1);
          return { found: true, clipped };
        });
        if (composerCheck.found && composerCheck.clipped.length > 0) {
          throw new Error(`Composer footer button clipped past right edge: ${JSON.stringify(composerCheck.clipped)}`);
        }

        // Simulate iOS soft keyboard open (shrunk visualViewport + offsetTop shift)
        await page.evaluate(() => {
          document.documentElement.dataset.pulseH5Keyboard = 'true';
          document.documentElement.style.setProperty('--h5-vv-height', '390px');
          document.documentElement.style.setProperty('--h5-vv-offset-top', '40px');
        });
        await page.waitForTimeout(250);
        const kbShotPath = path.join(outDir, 'h5-chat-keyboard.png');
        await page.screenshot({ path: kbShotPath });
        const kbCheck = await page.evaluate(() => {
          const topbar = document.querySelector('[data-h5-chat-topbar]');
          const box = document.querySelector('.chat-input-box');
          return {
            topbarTop: topbar ? topbar.getBoundingClientRect().top : null,
            boxBottom: box ? box.getBoundingClientRect().bottom : null,
          };
        });
        if (kbCheck.topbarTop !== null && kbCheck.topbarTop < 40) {
          throw new Error(`Floating topbar drifted above visualViewport offsetTop (top=${kbCheck.topbarTop} < 40)`);
        }
        if (kbCheck.boxBottom !== null && kbCheck.boxBottom > 434) {
          throw new Error(`Composer pushed behind iOS keyboard (bottom=${kbCheck.boxBottom} > 434)`);
        }
        await page.evaluate(() => {
          delete document.documentElement.dataset.pulseH5Keyboard;
          document.documentElement.style.removeProperty('--h5-vv-height');
          document.documentElement.style.removeProperty('--h5-vv-offset-top');
        });
        await page.waitForTimeout(200);
      } else if (tab === 'cards') {
        await page.waitForSelector('.pulse-h5-card', { timeout: 5000 });
        cardCount = await page.locator('.pulse-h5-card').count();
        if (cardCount === 0) {
          throw new Error('Expected at least 1 rendered card on the Cards tab.');
        }
      }

      const shotPath = path.join(outDir, `h5-${tab}.png`);
      await page.screenshot({ path: shotPath });
      tabs.push({ tab, mode, screenshot: shotPath, ...(tab === 'cards' ? { cardCount } : {}) });
    }

    if (pageErrors.length > 0) {
      throw new Error(`Observed ${pageErrors.length} pageerror(s): ${pageErrors.join(' | ')}`);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
          outDir,
          pageErrors: 0,
          tabs,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    if (viteStderr.trim()) {
      console.error('Vite stderr:', viteStderr.trim().slice(-1200));
    }
    process.exitCode = 1;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (viteProc.pid) {
      try {
        process.kill(-viteProc.pid, 'SIGTERM');
      } catch {
        viteProc.kill('SIGTERM');
      }
    }
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
}

await main();
