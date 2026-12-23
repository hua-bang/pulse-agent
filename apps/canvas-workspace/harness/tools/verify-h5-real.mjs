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
import assert from 'node:assert/strict';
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
const WORKSPACE_NAME = '移动端体验改进 · 产品设计与工程协作工作区';
const LONG_NODE_TITLE = 'Streaming Timeline · 移动端长标题引用与输入可达性回归记录';
const shortConversationText = 'Short H5 conversation for the session switch.';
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
      title: LONG_NODE_TITLE,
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
          { id: 'ws-review', name: 'Review', createdAt: now, updatedAt: now },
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
    content: shortConversationText,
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
            messageCount: 2,
          },
          replaceMessages: [
            shortMessage,
            { id: 'short-reply', role: 'assistant', content: '周报发给哪个团队？', timestamp: now - 59_000 },
          ],
        },
      ],
    },
  ]);

  await rpcCall(endpoint, token, 'canvas.commit', [{
    workspaceId: 'ws-review',
    expectedRevision: null,
    metadata: { version: 2, name: 'Review', updatedAt: now },
    nodes: { put: [] },
    placements: { put: [] },
    edges: { put: [] },
    allowEmpty: true,
  }]);
  await rpcCall(endpoint, token, 'conversationScopes.commit', [{
    scopeId: 'ws-review',
    expectedRevision: null,
    currentSessionId: 'review-session',
    conversations: [{
      sessionId: 'review-session',
      expectedRevision: null,
      metadata: { title: 'Release', createdAt: now, updatedAt: now, messageCount: 2, pinned: false },
      replaceMessages: [
        { ...shortMessage, content: 'Review release notes' },
        { id: 'review-reply', role: 'assistant', content: 'Release notes ready for review.', timestamp: now },
      ],
    }],
  }]);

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

// WebKit reports a page error if navigation tears down an in-flight presence POST.
// Let the request finish before changing fixtures, keeping error guards active.
const presenceRequests = new WeakMap();
async function navigateFixture(page, url, options) {
  // CanvasPresenceOverlay debounces selection/viewport updates by 700 ms.
  if (page.url() !== 'about:blank' && page.context().browser()?.browserType().name() === 'webkit') {
    await page.waitForTimeout(800);
  }
  const pending = presenceRequests.get(page);
  if (pending?.size) await Promise.all([...pending].map(request => request.response().then(res => res?.finished())));
  return page.goto(url, options);
}

function attachNetworkAndErrorGuards(page) {
  const pending = new Set();
  presenceRequests.set(page, pending);
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/v1/presence') pending.add(request);
  });
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => pending.delete(request));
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

async function simulateKeyboard(page, height, offsetTop = 40) {
  await page.evaluate(({ height, offsetTop }) => {
    const viewport = window.visualViewport;
    if (height) {
      Object.defineProperties(viewport, {
        height: { value: height, configurable: true },
        offsetTop: { value: offsetTop, configurable: true },
      });
    } else {
      delete viewport.height;
      delete viewport.offsetTop;
    }
    viewport.dispatchEvent(new Event('resize'));
  }, { height, offsetTop });
  await page.waitForTimeout(300);
  const active = await page.evaluate(() => document.documentElement.dataset.pulseH5Keyboard === 'true');
  if (active !== Boolean(height)) throw new Error('H5 did not follow the simulated visual viewport');
}

async function captureMobile(page, file) {
  const clip = await page.evaluate(() => {
    if (document.documentElement.dataset.pulseH5Keyboard !== 'true') return null;
    const { height, width, offsetTop, offsetLeft } = window.visualViewport;
    return { x: offsetLeft, y: offsetTop, width, height };
  });
  if (clip) {
    await page.screenshot({ path: file.replace(/\.png$/, '-raw.png') });
    const png = await page.screenshot({ path: file, clip });
    const scale = await page.evaluate(() => devicePixelRatio);
    if (png.readUInt32BE(16) !== clip.width * scale || png.readUInt32BE(20) !== clip.height * scale) {
      throw new Error(`Keyboard screenshot does not match visual viewport: ${file}`);
    }
  } else {
    await page.screenshot({ path: file });
  }
}

async function checkDrawer(editor, nodeId, stage) {
  const metrics = await editor.evaluate((input, id) => {
    const dock = input.closest('.right-dock');
    const handle = dock.querySelector('.pulse-h5-canvas-chat-handle');
    const box = input.closest('.chat-input-box');
    const chip = input.querySelector(`[data-mention-kind="node"][data-node-id="${id}"]`);
    const label = chip.querySelector('.chat-mention-chip-label');
    const { offsetTop, height, width } = window.visualViewport;
    const visible = element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return rect.left >= 0 && rect.right <= width && rect.top >= offsetTop
        && rect.bottom <= offsetTop + height && element.contains(hit);
    };
    const reference = dock.querySelector('.pulse-h5-reference');
    const row = reference?.getBoundingClientRect();
    const gaps = row?.height
      ? [row.top - handle.getBoundingClientRect().bottom, box.getBoundingClientRect().top - row.bottom]
      : [box.getBoundingClientRect().top - handle.getBoundingClientRect().bottom];
    const referenceAccessible = !row?.height || (visible(reference)
      && [...reference.querySelectorAll('button')].filter(button => button.offsetWidth).every(visible));
    const controls = [...handle.querySelectorAll('button'), ...box.querySelectorAll('.chat-input-footer button')]
      .filter(button => button.offsetWidth);
    const rect = chip.getBoundingClientRect();
    const bounds = input.getBoundingClientRect();
    return {
      viewport: [offsetTop, offsetTop + height],
      headerHeight: handle.offsetHeight,
      gap: Math.round(Math.max(...gaps)), gaps, referenceAccessible,
      editorHeight: input.clientHeight,
      chipBounds: [rect.top, rect.bottom],
      label: label.textContent,
      chipVisible: visible(chip) && rect.top >= bounds.top && rect.bottom <= bounds.bottom
        && label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight + 1,
      controls: controls.length,
      hit: visible(input) && controls.every(button => visible(button) && button.offsetHeight >= 44 && button.offsetWidth >= 44),
      actions: controls.map(button => button.dataset.h5CanvasChat).filter(Boolean),
    };
  }, nodeId);
  const keyboard = stage.includes('keyboard');
  if (!metrics.hit || !metrics.chipVisible || metrics.controls < 6
    || !metrics.actions.includes('close') || !metrics.actions.includes(keyboard ? 'keyboard' : 'toggle')
    || (keyboard && (!metrics.referenceAccessible || metrics.gaps.some(gap => gap < 0 || gap > 12)))
    || (nodeId === 'note-2' && metrics.label !== LONG_NODE_TITLE)) {
    throw new Error(`${stage}: drawer content clipped or unreachable ${JSON.stringify(metrics)}`);
  }
  return { stage, ...metrics };
}

async function ensureOrbTabVisible(page, selector) {
  if (!selector.includes('data-h5-tab') && !selector.includes('data-h5-today-tab')) return;
  const orb = page.locator('[data-h5-nav-orb]');
  const expanded = await orb.evaluate((el) => el.classList.contains('is-expanded')).catch(() => true);
  if (!expanded) {
    await page.locator('[data-h5-orb-trigger]').tap({ timeout: 5000 }).catch(() => page.click('[data-h5-orb-trigger]'));
    await page.locator(selector).waitFor({ state: 'visible', timeout: 5000 });
  }
}

async function openCanvasAsk(page, tap, capture) {
  await tap('[data-h5-tab="canvas"]');
  const note = page.locator('.canvas-node[data-node-id="note-1"]');
  await note.waitFor();
  await page.waitForTimeout(350);
  const title = note.locator('.canvas-node-mobile-lite__title');
  if (await title.isVisible()) {
    await capture('preview');
    await title.tap();
  } else {
    await note.tap();
    await capture('node-tapped');
  }
  await page.locator('[data-ns-action="ask"]').waitFor({ timeout: 4000 });
  await page.waitForTimeout(320);
  await capture('sheet');
  await tap('[data-ns-action="ask"]');
  await page.locator('.right-dock .chat-input:visible [data-node-id="note-1"]').waitFor({ timeout: 5000 });
  await page.waitForTimeout(350);
}

async function closeCanvasAsk(page) {
  await page.locator('[data-h5-canvas-chat="close"]').tap({ timeout: 4000 });
  await page.waitForFunction(() => !document.documentElement.hasAttribute('data-pulse-h5-canvas-chat'),
    undefined, { timeout: 4000 });
  await page.locator('.right-dock').waitFor({ state: 'hidden', timeout: 4000 });
  assert.equal(await page.locator('.pulse-h5-canvas-chat-handle:visible, .right-dock .chat-input:visible').count(), 0);
  assert.equal(await page.locator('[data-h5-orb-trigger]').isVisible(), true);
}

async function mockDrawerSend(context, appUrl, reply) {
  const app = new URL(appUrl);
  const daemon = new URL(app.searchParams.get('endpoint'));
  for (const url of [app, daemon]) assert.equal(url.hostname, '127.0.0.1');
  const requests = [];
  const blocked = [];
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', route => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    const method = request.method();
    if (origin === daemon.origin && pathname === '/v1/chat-room/release' && method === 'POST') {
      return route.fulfill({ json: { ok: true }, headers: { 'Access-Control-Allow-Origin': app.origin } });
    }
    if (origin === daemon.origin && pathname === '/v1/agent/chat' && method === 'POST') {
      const { workspaceId, sessionId, runId, message, requestContext } = request.postDataJSON();
      requests.push({ workspaceId, sessionId, runId, message, scope: requestContext?.scope, nodes: requestContext?.selectedNodes });
      const events = [['started', {}], ['text_delta', { delta: reply }], ['complete', { ok: true, response: reply, runId }]];
      return route.fulfill({
        contentType: 'text/event-stream',
        headers: { 'Access-Control-Allow-Origin': app.origin },
        body: events.map(([event, data], index) =>
          `id: ${index + 1}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
      });
    }
    if (origin === app.origin || origin === daemon.origin) {
      if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.continue();
      if (origin === daemon.origin && (
        (method === 'POST' && ['/v1/storage/rpc', '/v1/presence', '/v1/chat-room/typing'].includes(pathname))
        || (method === 'DELETE' && pathname.startsWith('/v1/presence/'))
      )) return route.continue();
    }
    blocked.push(`${method} ${pathname}`);
    return route.abort('blockedbyclient');
  });
  return { requests, blocked };
}

async function verifyDrawerTaps(browser, appUrl, width, browserName, outDir) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width, height: width === 320 ? 640 : 844 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: 'block',
  });
  const prefix = path.join(outDir, `${browserName}-${width}-tap`);
  const reply = `本地回显 ${width}`;
  const { requests, blocked } = await mockDrawerSend(context, appUrl, reply);
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);
  page.setDefaultTimeout(6000);
  const tap = async (selector) => {
    await ensureOrbTabVisible(page, selector);
    await page.locator(selector).tap();
  };
  const capture = name => captureMobile(page, `${prefix}-${name}.png`);
  const editor = page.locator('.right-dock .chat-input:visible');
  const send = page.locator('.right-dock .chat-send-btn:visible');
  const close = page.locator('[data-h5-canvas-chat="close"]');
  const draft = '保留这段草稿';
  const extra = `请核对${width}`;
  const checks = [];
  const inspect = async (locator, action) => {
    const bounds = await locator.evaluate(element => {
      const { offsetTop, height, width } = window.visualViewport;
      const { left, top, right, bottom } = element.getBoundingClientRect();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return { offsetTop, height, width, left, top, right, bottom, hit: element.contains(hit) };
    });
    assert.deepEqual([bounds.width, bounds.height, bounds.offsetTop], [width, 260, 40]);
    assert.ok(bounds.hit && bounds.left >= 0 && bounds.right <= width && bounds.top >= 40 && bounds.bottom <= 300,
      `${action} obstructed: ${JSON.stringify(bounds)}`);
    checks.push({ action, ...bounds });
  };
  try {
    await navigateFixture(page, appUrl, { waitUntil: 'domcontentloaded' });
    await tap('[data-h5-tab="cards"]');
    await tap('[data-h5-node="note-1"]');
    await tap('[data-h5-action="ask-node"]');
    await editor.locator('[data-node-id="note-1"]').waitFor();
    await editor.fill(draft);
    await openCanvasAsk(page, tap, capture);
    await editor.blur();
    await simulateKeyboard(page, 260);
    const focused = () => editor.evaluate(input => input === document.activeElement);
    const beforeTap = await focused();
    assert.equal(beforeTap, false);
    assert.ok(!(await editor.textContent()).includes(extra));
    await inspect(editor, 'input');
    await editor.tap();
    const afterTap = await focused();
    assert.equal(afterTap, true);
    await page.keyboard.insertText(extra);
    const typed = await editor.textContent();
    assert.ok(typed.includes(draft) && typed.includes(extra), `Unexpected draft: ${typed}`);
    const layout = await checkDrawer(editor, 'note-1', 'tap-keyboard');
    await capture('typed');
    assert.equal(requests.length, 0);
    await inspect(send, 'send');
    await send.tap();
    const thread = page.locator('.right-dock .chat-messages:visible');
    const answer = thread.locator('.chat-message-assistant').getByText(reply, { exact: true });
    await answer.waitFor();
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.workspaceId, WORKSPACE_ID);
    assert.ok(request.sessionId && request.runId);
    assert.equal(request.message.trim().replace(/\s+/gu, ' '), `${draft} @[node:note-1|H5 Gesture Guard] ${extra}`);
    assert.equal(request.scope, 'selected_nodes');
    assert.deepEqual(request.nodes, [{ id: 'note-1', title: 'H5 Gesture Guard', type: 'text' }]);
    const user = thread.locator('.chat-message-user');
    assert.equal(await user.count(), 1);
    const rendered = await user.innerText();
    assert.ok([draft, 'H5 Gesture Guard', extra].every(part => rendered.includes(part)), `Unexpected user row: ${rendered}`);
    assert.equal(await answer.count(), 1);
    assert.equal((await editor.textContent()).trim(), '');
    assert.equal(await editor.locator('[data-mention-kind]').count(), 0);
    await page.waitForTimeout(350);
    await capture('after-send');
    const measureReply = () => answer.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const { left, top, right, bottom } = range.getBoundingClientRect();
      const { offsetTop, height, width } = window.visualViewport;
      const visible = left >= 0 && right <= width && top >= offsetTop && bottom <= offsetTop + height
        && [left + 1, (left + right) / 2, right - 1].every(horizontal =>
          [top + 1, bottom - 1].every(vertical => element.contains(document.elementFromPoint(horizontal, vertical))));
      const panel = element.closest('.chat-panel');
      const boxes = ['.chat-messages', '.chat-message-assistant', '.chat-input-container', '.chat-input'].map(selector => {
        const item = panel.querySelector(selector);
        const rect = item.getBoundingClientRect();
        return { selector, top: rect.top, height: rect.height, scrollTop: item.scrollTop, scrollHeight: item.scrollHeight };
      });
      return { left, top, right, bottom, visible, boxes };
    });
    const initialReply = await measureReply();
    assert.ok(initialReply.visible, `Reply obscured: ${JSON.stringify(initialReply)}`);
    await thread.evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(350);
    assert.ok(await thread.evaluate(element => element.scrollHeight > element.clientHeight && element.scrollTop <= 1));
    await inspect(close, 'close');
    await closeCanvasAsk(page);
    await capture('closed');
    assert.deepEqual(await page.evaluate(() => [visualViewport.height, visualViewport.offsetTop]), [260, 40]);
    assert.deepEqual(blocked, []);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(failedRequests, []);
    assert.equal(requests.length, 1);
    const result = {
      width, checks, layout, beforeTap, afterTap, typed, requests, rendered, reply, initialReply,
      cleared: true, closed: true, blocked,
    };
    fs.writeFileSync(`${prefix}.json`, JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    await capture('failure').catch(() => {});
    throw new Error(`${browserName}/${width} drawer taps: ${error.message} ${JSON.stringify({ checks, requests, blocked, pageErrors, failedRequests })}`);
  } finally {
    await context.close();
  }
}

async function verifyNodeAsk(page, appUrl, width, outDir, browserName) {
  let pending = true;
  const attentionUrl = /\/v1\/agent\/runs\?attention=1/;
  await page.route(attentionUrl, route => route.fulfill({
    json: { ok: true, attention: pending ? [{
      workspaceId: 'ws-review', sessionId: 'review-session', runId: 'review-run',
      requestId: 'review-approval', kind: 'approval', title: 'Release',
    }] : [] },
  }));
  const draft = '保留这段草稿';
  const editor = page.locator('.right-dock .chat-input:visible');
  const chip = editor.locator('[data-mention-kind="node"][data-node-id="note-1"]');
  const tap = async (selector) => {
    await ensureOrbTabVisible(page, selector);
    await page.locator(selector).tap({ timeout: 6000 });
  };
  const capture = name => captureMobile(page, path.join(outDir, `${browserName}-${width}-${name}.png`));
  const ask = async () => {
    await tap('[data-h5-action="ask-node"]');
    await chip.waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    if (await chip.count() !== 1 || !await editor.evaluate(element => element === document.activeElement)) {
      throw new Error(`${width}: expected one focused workspace mention`);
    }
  };
  await page.setViewportSize({ width, height: width === 320 ? 640 : 844 });
  await navigateFixture(page, appUrl, { waitUntil: 'domcontentloaded' });
  await tap('[data-h5-tab="cards"]');
  await tap('[data-h5-node="note-1"]');
  const today = '[data-h5-today-tab]';
  const badge = page.locator('[data-h5-today-badge]');
  await page.locator('[data-h5-orb-badge]').waitFor({ state: 'visible', timeout: 6000 });
  await ensureOrbTabVisible(page, today);
  await badge.filter({ hasText: /^1$/ }).waitFor({ timeout: 6000 });
  await page.locator('[data-h5-orb-scrim]').tap();
  await capture('reader');
  await ask();
  await capture('ask');
  await editor.fill(draft);
  for (let attempt = 0; attempt < 2; attempt++) {
    await tap('[data-h5-tab="cards"]');
    await ask();
  }
  await capture('draft');
  await tap(today);
  await tap('.pulse-h5-attention button:has-text("Review")');
  await page.getByText('Review release notes', { exact: true }).first().waitFor({ timeout: 6000 });
  if (await page.locator('.chat-page .chat-input [data-mention-kind="node"]').count()) {
    throw new Error('Workspace mention leaked into another project');
  }
  await tap(today);
  await tap('[data-h5-action="close-today"]');
  await capture('task');
  pending = false;
  await tap('.pulse-h5-return');
  await badge.waitFor({ state: 'hidden', timeout: 5000 });
  await chip.waitFor({ timeout: 5000 });
  await page.waitForTimeout(400);
  await capture('return');
  const restored = await editor.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return {
      left: Math.round(rect.left),
      hit: element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      text: element.textContent,
    };
  });
  if (!restored.hit || !restored.text.startsWith(draft) || await chip.count() !== 1) {
    throw new Error(`${width}: failed to restore workspace draft ${JSON.stringify(restored)}`);
  }
  await editor.fill(draft.repeat(28));
  await simulateKeyboard(page, 260);
  await capture('keyboard');
  const controls = await page.locator('.right-dock .chat-input-footer button:visible').evaluateAll(buttons =>
    buttons.map(button => {
      const { left, top, right, bottom, width, height } = button.getBoundingClientRect();
      const hit = button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      return { name: button.className, width, height, bottom, hit: hit && left >= 0 && right <= innerWidth && top >= 40 };
    }));
  if (!controls.some(item => item.name.includes('chat-send-btn'))
    || controls.some(item => !item.hit || item.width < 44 || item.height < 44 || item.bottom > 300)) {
    throw new Error(`${width}: unreachable controls ${JSON.stringify(controls)}`);
  }
  await simulateKeyboard(page, 0);
  await editor.fill(draft);
  await openCanvasAsk(page, tap, capture);
  await capture('drawer');
  const drawer = [await checkDrawer(editor, 'note-1', 'drawer')];
  if (!await editor.evaluate(element => element === document.activeElement) || !(await editor.innerText()).includes(draft)) {
    throw new Error(`${width}: canvas ask lost focus or draft`);
  }
  await simulateKeyboard(page, 260);
  await capture('drawer-keyboard');
  drawer.push(await checkDrawer(editor, 'note-1', 'drawer-keyboard'));
  await tap('[data-h5-canvas-chat="keyboard"]');
  if (await editor.evaluate(input => input === document.activeElement)) throw new Error('Keyboard action retained focus');
  await simulateKeyboard(page, 0);
  await chip.waitFor({ timeout: 4000 });
  await closeCanvasAsk(page);
  await tap('[data-h5-tab="chat"]');
  await editor.fill('这是一段比较长的草稿，确保能看到最后一行。'.repeat(9));
  await tap('[data-h5-tab="canvas"]');
  const secondNote = page.locator('.canvas-node[data-node-id="note-2"]');
  await secondNote.waitFor();
  await page.waitForTimeout(350);
  await secondNote.tap({ position: { x: 20, y: 10 } });
  await tap('[data-ns-action="ask"]');
  await editor.locator('[data-node-id="note-2"]').waitFor({ timeout: 5000 });
  await page.waitForTimeout(350);
  for (const [height, stage] of [[0, 'drawer-long'], [260, 'drawer-long-keyboard'], [210, 'drawer-short-keyboard']]) {
    if (height) await simulateKeyboard(page, height);
    await capture(stage);
    drawer.push(await checkDrawer(editor, 'note-2', stage));
  }
  await editor.tap();
  await editor.evaluate(input => { input.scrollTop = 0; });
  await simulateKeyboard(page, 260);
  if (await editor.evaluate(input => input.scrollTop > 1)) throw new Error('Drawer overrode manual scrolling');
  await closeCanvasAsk(page);
  await simulateKeyboard(page, 0);
  await page.unroute(attentionUrl);
  return { width, restored, controls, drawer };
}

async function verifyTaskReturn(page, appUrl, width, outDir, browserName) {
  const review = {
    workspaceId: 'ws-review', sessionId: 'review-session', runId: 'review', requestId: 'approval',
    title: '发布移动端更新', kind: 'approval', question: '是否允许更新发布说明？',
  };
  const reply = {
    workspaceId: '__global_chat__', sessionId: 'sess-h5-2', runId: 'weekly', requestId: 'reply',
    title: '周报', kind: 'clarification', question: '周报发给哪个团队？',
  };
  const background = { workspaceId: WORKSPACE_ID, sessionId: 'build', runId: 'build', title: '检查构建产物' };
  const attentionUrl = /\/v1\/agent\/runs\?attention=1/;
  let attention = [background, review, reply];
  await page.route(attentionUrl, route => route.fulfill({ json: { ok: true, attention } }));
  const refresh = async rows => {
    attention = rows;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  const capture = name => captureMobile(page, path.join(outDir, `${browserName}-${width}-flow-${name}.png`));
  const taps = [];
  const tap = async (selector, action) => {
    await ensureOrbTabVisible(page, selector);
    const button = page.locator(selector);
    await button.waitFor({ timeout: 6000 });
    // The attention list can replace its buttons during a refresh.
    const centerY = await button.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return Math.round(bounds.y + bounds.height / 2);
    });
    await button.tap({ timeout: 6000 });
    taps.push({ action, centerY });
  };
  await navigateFixture(page, appUrl, { waitUntil: 'domcontentloaded' });
  const priority = '[data-h5-today-tab]';
  const badge = page.locator('[data-h5-today-badge]');
  await ensureOrbTabVisible(page, priority);
  await badge.filter({ hasText: /^2$/ }).waitFor({ timeout: 6000 });
  const tabs = page.locator('.pulse-h5-tabbar .pulse-h5-tab:visible');
  assert.deepEqual(await tabs.evaluateAll(items => items.map(el => el.dataset.h5Tab ?? 'today')),
    ['chat', 'today', 'cards', 'canvas']);
  for (const tab of await tabs.all()) {
    const box = await tab.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= width);
    await tab.tap({ trial: true, timeout: 6000 });
  }
  await page.locator('.chat-page .chat-input').waitFor({ timeout: 6000 });
  await capture('home');
  await tap(priority, '今日');
  await page.locator('.pulse-h5-attention button').first().waitFor({ timeout: 6000 });
  assert.equal(await page.locator('.pulse-h5-tabbar [aria-current="page"]').count(), 1);
  assert.equal(await page.locator(priority).getAttribute('aria-current'), 'page');
  await tap('[data-h5-tab="chat"]', '回到对话');
  await page.locator('.pulse-h5-attention').waitFor({ state: 'hidden', timeout: 6000 });
  assert.equal(await page.locator('[data-h5-tab="chat"]').getAttribute('aria-current'), 'page');
  await tap('[data-h5-tab="cards"]', '卡片');
  await tap('#pulse-h5-search', '搜索');
  const search = page.locator('#pulse-h5-search');
  await search.fill('Gesture');
  await simulateKeyboard(page, 260);
  await capture('search');
  const result = await page.locator('[data-h5-node="note-1"]').boundingBox();
  if (!result || result.y < 40 || result.y + result.height > 300) throw new Error('Search result clipped');
  await search.press('Enter');
  await simulateKeyboard(page, 0);
  await tap('[data-h5-action="toggle-edit"]', '编辑');
  const editor = page.locator('#pulse-h5-edit-body');
  const draft = '会后补充发布节奏，暂不保存';
  await editor.fill(draft);
  await editor.blur();
  await capture('reader');
  await tap(priority, '待处理');
  await page.locator('.pulse-h5-attention button').first().waitFor({ timeout: 6000 });
  assert.equal(await page.locator(priority).getAttribute('aria-current'), 'page');
  await capture('list');
  await tap('.pulse-h5-attention button:has-text("Review")', '发布');
  await page.getByText('Review release notes', { exact: true }).first().waitFor({ timeout: 6000 });
  await page.waitForTimeout(300);
  await capture('first');
  await refresh([background, reply]);
  await page.locator('[data-h5-next].is-ready').waitFor({ timeout: 6000 });
  await capture('first-done');
  await tap('[data-h5-next]', '下一项');
  await page.locator('.chat-page').getByText(shortConversationText, { exact: true }).first().waitFor({ timeout: 6000 });
  await capture('second');
  await refresh([background]);
  await page.locator('.pulse-h5-task-status').filter({ hasText: '已更新' }).waitFor({ timeout: 6000 });
  await badge.waitFor({ state: 'hidden', timeout: 6000 });
  await capture('second-done');
  await tap('.pulse-h5-return', '继续编辑');
  await page.waitForTimeout(320);
  await capture('return');
  if (await search.inputValue() !== 'Gesture' || await editor.inputValue() !== draft) {
    throw new Error('Lost the source query or unsaved edit');
  }
  await editor.tap();
  await page.keyboard.insertText('续写');
  if (!(await editor.inputValue()).includes('续写')) throw new Error('Restored editor cannot accept input');
  await editor.blur();
  await refresh([background, review]);
  await ensureOrbTabVisible(page, priority);
  await badge.filter({ hasText: /^1$/ }).waitFor({ timeout: 6000 });
  await tap(priority, '待处理');
  await tap('.pulse-h5-attention button:has-text("Review")', '再次打开审批');
  await page.getByText('Review release notes', { exact: true }).first().waitFor({ timeout: 6000 });
  await simulateKeyboard(page, 260);
  await capture('keyboard-return');
  await page.locator('.pulse-h5-keyboard-back').tap({ timeout: 4000 });
  await simulateKeyboard(page, 0);
  if (!await page.locator('.pulse-h5-reader-overlay.is-open').isVisible() || !(await editor.inputValue()).includes('续写')) {
    throw new Error('Wrong-task recovery lost the reader');
  }
  await page.unroute(attentionUrl);
  return { width, taps, result, editRestored: true, keyboardReturn: true };
}

async function verifyWorkspaceTopbars(page, appUrl, width, outDir, browserName) {
  await navigateFixture(page, `${appUrl}&h5_scope=workspace&h5_tab=chat&h5_ws=${WORKSPACE_ID}`, { waitUntil: 'domcontentloaded' });
  const measurements = [];
  let chatReference;
  let workspaceTitle;
  let workspaceReference;
  for (const tab of ['chat', 'cards', 'canvas', 'chat']) {
    await ensureOrbTabVisible(page, `[data-h5-tab="${tab}"]`);
    await page.locator(`[data-h5-tab="${tab}"]`).tap({ timeout: 6000 });
    const bar = page.locator(`[data-h5-${tab}-topbar]`);
    await bar.getByRole('button', { name: WORKSPACE_NAME }).waitFor({ timeout: 6000 });
    const content = page.locator({
      chat: '.right-dock .chat-input:visible',
      cards: '#pulse-h5-search',
      canvas: '.canvas-node[data-node-id="note-1"]',
    }[tab]);
    await content.waitFor({ timeout: 6000 });
    await page.waitForTimeout(400);
    const layout = await bar.evaluate(element => {
      const rect = item => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return [x, y, width, height];
      };
      const title = element.querySelector('.pulse-h5-context-label');
      const style = getComputedStyle(title);
      const pill = element.querySelector('.pulse-h5-context-pill');
      const group = element.querySelector('.pulse-h5-pill-group');
      const chrome = target => {
        const css = getComputedStyle(target);
        return [css.backgroundColor, css.borderRadius, css.border, css.boxShadow, css.padding];
      };
      const range = document.createRange();
      range.selectNodeContents(title);
      const buttons = Array.from(element.querySelectorAll('button')).filter(button => button.offsetWidth);
      const controls = buttons.map(button => {
        const [left, top, width, height] = rect(button);
        const hit = button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        return { action: button.dataset.h5Action, left, top, width, height, hit };
      });
      return {
        bar: rect(element),
        contextPill: chrome(pill),
        actionPill: chrome(group),
        actionButton: chrome(buttons.at(-1)),
        title: rect(title),
        textTop: rect(range)[1],
        font: [style.fontSize, style.fontWeight, style.lineHeight],
        clipped: title.scrollWidth > title.clientWidth && style.textOverflow === 'ellipsis',
        controls,
      };
    });
    const { controls, title, textTop, font, ...appearance } = layout;
    const menuControl = controls.find(button => button.action === 'open-drawer') ?? controls[0];
    if (tab === 'chat') {
      const session = await bar.locator('[data-h5-chat-title]').boundingBox();
      assert.ok(session && session.width > 0 && session.y >= menuControl.top);
      assert.ok(session.y + session.height <= title[1], 'Chat title overlaps the workspace name');
      assert.ok(title[1] + title[3] <= menuControl.top + menuControl.height);
      assert.equal(font[0], '11px');
    } else {
      assert.equal(font[0], '15px');
      workspaceTitle ??= { title, textTop, font };
      assert.deepEqual({ title, textTop, font }, workspaceTitle);
    }
    const { action, ...primary } = controls.at(-1);
    const reference = JSON.stringify({ ...appearance, menu: menuControl, primary });
    // The two-line chat header uses back-inbox + drawer pill + new chat. Cards and canvas share the compact layout.
    const isChat = tab === 'chat';
    if (isChat) {
      assert.deepEqual(controls.map(button => button.action), ['back-inbox', 'open-drawer', 'chat-new']);
      chatReference ??= reference;
    } else workspaceReference ??= reference;
    const expectedHeight = isChat ? 44 : 38;
    const invalid = controls.some((item, index) => !item.hit
      || Math.abs((item.top + item.height / 2) - (menuControl.top + menuControl.height / 2)) > 2
      || (index && controls[index - 1].left + controls[index - 1].width > item.left + 1));
    if (invalid || !layout.clipped || font[1] !== '500'
      || controls[0].left !== 14 || menuControl.height !== expectedHeight || primary.width !== 44 || primary.height !== 44
      || action !== { chat: 'chat-new', cards: 'more', canvas: 'quick-create' }[tab] || reference !== (isChat ? chatReference : workspaceReference)) {
      throw new Error(`[${browserName}/${width}/${tab}] Unexpected topbar geometry or actions: ${JSON.stringify(layout)}`);
    }
    measurements.push({ tab, ...layout });
    if (measurements.length <= 3) {
      await page.screenshot({ path: path.join(outDir, `${browserName}-${width}-topbar-${tab}.png`), scale: 'css' });
    }
    await bar.locator('[data-h5-action="open-drawer"]').tap({ timeout: 4000 });
    // The button moves with the drawer. Tap its final position after the slide-in.
    await page.locator('.pulse-h5-drawer-backdrop.is-open .pulse-h5-drawer').evaluate(async panel => {
      await Promise.all(panel.getAnimations().map(animation => animation.finished));
    }, undefined, { timeout: 4000 });
    await page.locator('[data-drawer-close]').tap({ timeout: 4000 });
    await page.locator('.pulse-h5-drawer').waitFor({ state: 'detached', timeout: 4000 });
    await page.evaluate(() => {
      document.documentElement.dataset.pulseH5Keyboard = 'true';
      document.documentElement.style.setProperty('--h5-vv-offset-top', '20px');
    });
    const inset = await bar.boundingBox();
    const target = await content.boundingBox();
    if (inset?.y !== 30 || !target || target.y < inset.y + inset.height) {
      throw new Error(`[${browserName}/${width}/${tab}] Topbar covers content with visual viewport offset`);
    }
    await content.tap({ trial: true, timeout: 4000 });
    await page.evaluate(() => {
      delete document.documentElement.dataset.pulseH5Keyboard;
      document.documentElement.style.removeProperty('--h5-vv-offset-top');
    });
  }
  return { width, measurements };
}

async function verifyPreviewGestures(page, browserName, outDir) {
  const tap = async (selector) => {
    await ensureOrbTabVisible(page, selector);
    await page.locator(selector).tap({ timeout: 5000 });
  };
  const more = '[data-h5-canvas-topbar] [data-h5-action="more"]';
  await tap('[data-h5-tab="canvas"]');
  await tap(more);
  await tap('[data-canvas-zoom="fit-all"]');
  await page.waitForTimeout(550);
  await tap(more);
  await tap('[data-canvas-zoom="zoom-out"]');
  await tap('[data-sheet-close]');
  const note = page.locator('.canvas-node[data-node-id="note-1"][data-mobile-lod="summary"]');
  const title = note.locator('.canvas-node-mobile-lite__title');
  await title.waitFor({ timeout: 5000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, `${browserName}-preview-before.png`), scale: 'css' });
  const agent = page.locator('.canvas-node[data-node-id="agent-2"]');
  await agent.locator('.canvas-node-mobile-lite__title').tap({ timeout: 5000 });
  await tap('[data-ns-action="ask"]');
  await page.locator('.right-dock .chat-input:visible [data-node-id="agent-2"]').waitFor({ timeout: 5000 });
  await closeCanvasAsk(page);
  await page.waitForTimeout(400);
  const movement = await title.evaluate(async element => {
    const rect = element.getBoundingClientRect();
    const dispatch = (type, delta) => {
      const point = { clientX: rect.left + rect.width / 2 + delta, clientY: rect.top + rect.height / 2 };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] });
      element.dispatchEvent(event);
    };
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    dispatch('touchstart', 0);
    await wait(370);
    dispatch('touchmove', 10);
    await wait(60);
    dispatch('touchmove', 26);
    await wait(60);
    dispatch('touchend', 26);
    element.click();
    await wait(300);
    return { connected: element.isConnected, delta: element.getBoundingClientRect().left - rect.left };
  });
  assert.ok(movement.connected && Math.abs(movement.delta - 26) < 5, `Preview drag lost: ${JSON.stringify(movement)}`);
  assert.equal(await page.locator('[data-ns-close]').count(), 0);
  await page.screenshot({ path: path.join(outDir, `${browserName}-preview-after.png`), scale: 'css' });
  await note.locator('.canvas-node-mobile-lite__snippet').tap({ timeout: 5000 });
  const sheet = page.locator('#pulse-h5-node-sheet-backdrop');
  assert.match(await sheet.locator('.pulse-h5-sheet-title').innerText({ timeout: 4000 }), /H5 Gesture Guard/);
  await sheet.locator('[data-ns-close]').tap();
  await sheet.waitFor({ state: 'detached', timeout: 4000 });
  assert.ok(await note.isVisible(), 'Dismissing the sheet should preserve the zoomed preview');
  await tap(more);
  await tap('[data-canvas-zoom="reset-100"]');
  await page.waitForFunction(() => {
    const layer = document.querySelector('.canvas-host[data-active="on"] .canvas-transform');
    return layer && new DOMMatrix(getComputedStyle(layer).transform).a === 1;
  }, undefined, { timeout: 4000 });
  return movement;
}

async function verifyMobileFlow(browser, browserName, appUrl, outDir, timeoutMs) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);

  try {
    await navigateFixture(page, appUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForSelector('[data-h5-inbox]', { state: 'visible', timeout: timeoutMs });
    await page.waitForSelector('[data-h5-inbox-session]', { state: 'visible', timeout: timeoutMs });
    await page.waitForTimeout(500);

    // --- 0. Inbox-First home, Devices sheet, New Session modal, Search overlay ---
    await page.screenshot({ path: path.join(outDir, `${browserName}-h5-00-inbox.png`) });
    await page.locator('[data-h5-device-pill]').click();
    await page.waitForSelector('[data-h5-devices-sheet]', { state: 'visible', timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(outDir, `${browserName}-h5-00b-devices.png`) });
    await page.locator('[data-h5-devices-close]').click();
    await page.waitForSelector('[data-h5-devices-sheet]', { state: 'detached', timeout: 5_000 });

    await page.locator('[data-h5-inbox-new]').click();
    await page.waitForSelector('[data-h5-new-session-modal]', { state: 'visible', timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(outDir, `${browserName}-h5-00c-new-session.png`) });
    await page.locator('[data-h5-new-close]').click();
    await page.waitForSelector('[data-h5-new-session-modal]', { state: 'detached', timeout: 5_000 });

    await page.locator('[data-h5-inbox-search]').click();
    await page.waitForSelector('[data-h5-search-modal]', { state: 'visible', timeout: 5_000 });
    await page.locator('[data-h5-search-modal] button', { hasText: /取消|Cancel/ }).click();
    await page.waitForSelector('[data-h5-search-modal]', { state: 'detached', timeout: 5_000 });

    // Enter Chat from Inbox by tapping a session row, then verify back-to-Inbox and re-enter Chat
    await page.locator('[data-h5-inbox-session]').first().click();
    await page.waitForSelector('[data-h5-orb-trigger]', { state: 'visible', timeout: timeoutMs });
    await page.waitForTimeout(400);

    const switchTab = async (tab) => {
      await ensureOrbTabVisible(page, `[data-h5-tab="${tab}"]`);
      await page.click(`[data-h5-tab="${tab}"]`);
    };

    const tabs = [];

    // --- 1. Chat tab checks ---
    await switchTab('chat');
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
    const drawer = page.locator('.pulse-h5-drawer');
    const selectSession = async title => {
      await page.locator('[data-h5-chat-topbar] [data-h5-action="open-drawer"]').tap();
      await drawer.getByText(title, { exact: true }).tap({ timeout: 6000 });
      await drawer.waitFor({ state: 'hidden', timeout: 6000 });
    };
    const savedScrollTop = await chatScroller.evaluate((el) => {
      el.scrollTop = 240;
      return el.scrollTop;
    });
    if (savedScrollTop !== 240) throw new Error(`[${browserName}] Long chat fixture cannot scroll to 240px.`);
    await selectSession('Short H5 Chat');
    await chatScroller.getByText(shortConversationText).waitFor();
    const toolbar = chatScroller.locator('.chat-message-toolbar:visible').last();
    const trigger = toolbar.locator('.chat-message-toolbar-trigger');
    await trigger.tap({ timeout: 5000 });
    const controls = toolbar.locator('button:visible');
    assert.ok(await controls.count() > 1, 'Message actions did not expand');
    for (const button of await controls.all()) {
      const usable = await button.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth
          && el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      });
      assert.ok(usable, `Unreachable message action: ${await button.getAttribute('aria-label')}`);
    }
    await trigger.tap({ timeout: 5000 });
    await selectSession('H5 Verification Chat');
    const firstChatFrame = await (await page.waitForFunction(() => {
      const scroller = document.querySelector('.chat-page .chat-messages');
      return scroller?.clientHeight > 0 && scroller.textContent.includes('H5 history entry 1 for')
        && { scrollTop: scroller.scrollTop };
    }, undefined, { timeout: 5_000 })).jsonValue();
    if (Math.abs(firstChatFrame.scrollTop - savedScrollTop) > 1) {
      throw new Error(`[${browserName}] First Chat frame after session switch: expected scrollTop ${savedScrollTop}, got ${firstChatFrame.scrollTop}`);
    }
    // --- 2. Mobile Drawer + Bind Primary Host bottom sheet ---
    await page.locator('[data-h5-chat-topbar] [data-h5-action="open-drawer"]').first().click();
    await page.waitForSelector('.pulse-h5-drawer', { state: 'visible', timeout: 5_000 });
    const picker = drawer.locator('[data-drawer-projects]');
    assert.equal(await picker.getAttribute('aria-expanded'), 'false');
    await picker.tap();
    await drawer.locator('#pulse-h5-projects').waitFor({ state: 'visible' });
    assert.equal(await picker.getAttribute('aria-expanded'), 'true');
    const drawerText = await drawer.innerText();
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
    await switchTab('cards');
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
    await switchTab('canvas');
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

    // Tap the Frame child and use the mobile action sheet. Check the actual mention below.
    await page.locator('.canvas-node[data-node-id="note-1"]').tap();
    const sheet = page.locator('#pulse-h5-node-sheet-backdrop');
    assert.match(await sheet.locator('.pulse-h5-sheet-title').innerText({ timeout: 5000 }), /H5 Gesture Guard/);
    await sheet.locator('[data-ns-action="ask"]').tap();
    await page.locator('.right-dock .chat-input [data-mention-kind="node"][data-node-id="note-1"]').waitFor({ timeout: 5000 });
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
      await switchTab(tab);
      await canvasTransform.waitFor({ state: 'detached', timeout: 5_000 });
      await switchTab('canvas');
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

    const nodeAsk = [];
    const drawerTaps = [];
    const taskReturn = [];
    const topbars = [];
    const chatUrl = `${appUrl}&h5_tab=chat`;
    for (const width of [320, 390]) {
      drawerTaps.push(await verifyDrawerTaps(browser, chatUrl, width, browserName, outDir));
      nodeAsk.push(await verifyNodeAsk(page, chatUrl, width, outDir, browserName));
      taskReturn.push(await verifyTaskReturn(page, chatUrl, width, outDir, browserName));
      topbars.push(await verifyWorkspaceTopbars(page, chatUrl, width, outDir, browserName));
    }
    const previewDrag = await verifyPreviewGestures(page, browserName, outDir);

    // The page remains on the global route while history selects a project.
    await page.setViewportSize({ width: 320, height: 740 });
    await navigateFixture(page, `${appUrl}&h5_scope=global&h5_tab=chat`, { waitUntil: 'domcontentloaded' });
    const bar = page.locator('[data-h5-chat-topbar]');
    const scope = bar.locator('[data-h5-chat-scope-label]');
    const title = bar.locator('[data-h5-chat-title]');
    await scope.filter({ hasText: '全局' }).waitFor({ timeout: 6000 });
    await selectSession('Release');
    await title.filter({ hasText: /^Release$/ }).waitFor({ timeout: 6000 });
    assert.equal(await scope.textContent(), 'Review');
    await page.screenshot({ path: path.join(outDir, `${browserName}-320-project.png`), scale: 'css' });
    await bar.locator('[data-h5-action="chat-new"]').tap({ timeout: 5000 });
    await title.filter({ hasText: /^(?:New AI chat|新对话)$/ }).waitFor({ timeout: 6000 });
    assert.equal(await scope.textContent(), 'Review');
    await assertNoHorizontalOverflow(page, `${browserName}/project-chat`);
    await page.screenshot({ path: path.join(outDir, `${browserName}-320-project-new.png`), scale: 'css' });

    if (pageErrors.length > 0) {
      throw new Error(`[${browserName}/mobile] Observed ${pageErrors.length} pageerror(s): ${pageErrors.join(' | ')}`);
    }
    if (failedRequests.length > 0) {
      throw new Error(`[${browserName}/mobile] Observed failed /v1/ API requests: ${failedRequests.join(' | ')}`);
    }

    return { viewport: '390x844', tabs, nodeAsk, drawerTaps, taskReturn, topbars, previewDrag };
  } finally {
    await context.close();
  }
}

async function verifyDesktopWebRegression(browser, browserName, appUrl, timeoutMs, outDir) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    isMobile: false,
    hasTouch: false,
  });
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);

  try {
    await navigateFixture(page, appUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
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
    const screenshot = path.join(outDir, `${browserName}-desktop.png`);
    await page.screenshot({ path: screenshot });
    return { viewport: '1280x800', desktopLeakFree: true, screenshot };
  } finally {
    await context.close();
  }
}

async function verifyBrowser(opts, playwright, browserName) {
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
  let browser;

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
    const launcher = playwright[browserName];
    if (!launcher) throw new Error(`Playwright browser "${browserName}" is unavailable.`);
    const launchOptions = { headless: true };
    if (browserName === 'chromium') {
      const executablePath = findChromeExecutable();
      if (executablePath) launchOptions.executablePath = executablePath;
      launchOptions.args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
    }
    browser = await launcher.launch(launchOptions);
    const mobile = await verifyMobileFlow(browser, browserName, appUrl, opts.outDir, opts.timeoutMs);
    const desktop = await verifyDesktopWebRegression(browser, browserName, appUrl, opts.timeoutMs, opts.outDir);
    return { browser: browserName, mobile, desktop };
  } catch (err) {
    if (daemonStderr.trim()) console.error('vps-daemon stderr:', daemonStderr.trim().slice(-1200));
    if (viteStderr.trim()) console.error('vite stderr:', viteStderr.trim().slice(-1200));
    throw err;
  } finally {
    await browser?.close();
    for (const proc of [viteProc, daemonProc]) {
      if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise(resolve => proc.once('exit', resolve));
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          proc.kill('SIGTERM');
        }
        const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(timer);
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

const opts = parseArgs(process.argv.slice(2));
fs.mkdirSync(opts.outDir, { recursive: true });
ensureArtifacts(opts);
const playwright = loadPlaywright();
const results = [];
for (const browserName of opts.browsers) {
  results.push(await verifyBrowser(opts, playwright, browserName));
}
console.log(JSON.stringify({
  ok: true,
  mode: opts.devMode ? 'vite-dev + real-vps-daemon' : 'dist-web + real-vps-daemon',
  outDir: opts.outDir,
  results,
}, null, 2));
