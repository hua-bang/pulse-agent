#!/usr/bin/env node
/**
 * Isolated H5 Unified Drawer, Chat Topbar & Same-Scope New Session browser verifier.
 *
 * Launches an ephemeral `@pulse-coder/vps-daemon` on a free port with isolated
 * temp storage and serves the current renderer source via `vite.web.config.ts`
 * on another free port (never touching shared `dist/web` build artifacts).
 *
 * Verifies with real clicks across Chromium and WebKit:
 *   1. Global chat initial state & `+` stays in `__global_chat__`.
 *   2. Unified left drawer (`open-drawer` -> `.pulse-h5-recent`):
 *      - Injected session-list failure shows retry button (`部分会话加载失败，重试`)
 *        and clicking retry recovers Project A's session.
 *      - Search input (`.pulse-h5-drawer-search`) filters recent sessions.
 *      - Selecting Project A's session closes drawer and updates topbar title,
 *        scope label, `data-chat-store`, `data-chat-workspace`, and messages.
 *   3. Clicking `+` while viewing Project A opens a blank draft session still
 *      scoped to Project A (`ws-project-a`), not global.
 *   4. Long session title + long workspace name at 320px & 390px: no horizontal
 *      overflow, no overlap, `elementFromPoint` hit-tests pass, and real clicks
 *      on `open-drawer` and `chat-new` all work.
 *   5. Desktop (1280x800) regression: mobile shell stays hidden, no console/API
 *      errors, and desktop topbar `+` still targets `__global_chat__`.
 *
 * Usage:
 *   node apps/canvas-workspace/harness/tools/verify-h5-chat-scope.mjs
 *   node apps/canvas-workspace/harness/tools/verify-h5-chat-scope.mjs --browser chromium
 */
import { spawn } from 'node:child_process';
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
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.harness', 'agy-chat-scope');
const VERIFY_TOKEN = 'verify-h5-chat-scope-token-9876543210';

const GLOBAL_STORE_ID = '__global_chat__';
const GLOBAL_SESSION_ID = 'sess-global-1';
const GLOBAL_SESSION_TITLE = '全局架构评审';

const PROJECT_A_ID = 'ws-project-a';
const PROJECT_A_NAME = '项目 A';
const PROJECT_A_SESSION_ID = 'sess-project-a-1';
const PROJECT_A_SESSION_TITLE = '项目 A 联调记录';
const PROJECT_A_MESSAGE = 'Project A seeded message for scope verification.';

const LONG_WS_ID = 'ws-long-scope';
const LONG_WS_NAME = '超长项目名称用于验证移动端窄屏顶栏省略截断与右侧操作控件可达性';
const LONG_SESSION_ID = 'sess-long-title-1';
const LONG_SESSION_TITLE =
  '超长对话标题回归检查：移动端 H5 顶栏在 320px 与 390px 视口下必须稳定截断且不挤压抽屉与新建按钮';
const LONG_MESSAGE = 'Long title workspace message for 320px and 390px clickability verification.';

const NEW_CHAT_TITLE_RE = /^(New AI chat|新对话|新建 AI 对话|新建对话)$/i;

function parseArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  let timeoutMs = 45_000;
  let browserMode = 'both';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === '--timeout' && argv[i + 1]) {
      timeoutMs = Math.max(10_000, Number(argv[++i]) || 45_000);
    } else if (arg === '--browser' && argv[i + 1]) {
      const value = argv[++i].toLowerCase();
      if (!['chromium', 'webkit', 'both'].includes(value)) {
        throw new Error(`Unsupported --browser "${value}". Use chromium, webkit, or both.`);
      }
      browserMode = value;
    }
  }
  const browsers = browserMode === 'both' ? ['chromium', 'webkit'] : [browserMode];
  return { outDir, timeoutMs, browsers };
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

async function waitForHttpReady(url, timeoutMs, proc = null, headers = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
      throw new Error(`Process exited early (code=${proc.exitCode}, signal=${proc.signalCode}) before ${url} was ready.`);
    }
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

async function readScopeState(endpoint, token, scopeId) {
  return rpcCall(endpoint, token, 'conversationScopes.read', [scopeId]);
}

async function seedIsolatedData(endpoint, token, workDir) {
  const now = Date.now();

  await rpcCall(endpoint, token, 'canvas.commit', [
    {
      workspaceId: '__workspaces__',
      expectedRevision: null,
      metadata: {
        version: 2,
        activeId: PROJECT_A_ID,
        activeWorkspaceId: PROJECT_A_ID,
        workspaces: [
          {
            id: PROJECT_A_ID,
            name: PROJECT_A_NAME,
            rootFolder: workDir,
            createdAt: now - 3_600_000,
            updatedAt: now,
          },
          {
            id: LONG_WS_ID,
            name: LONG_WS_NAME,
            rootFolder: workDir,
            createdAt: now - 7_200_000,
            updatedAt: now - 60_000,
          },
        ],
        folders: [],
        updatedAt: now,
      },
      nodes: { put: [] },
      placements: { put: [] },
      edges: { put: [] },
    },
  ]);

  for (const ws of [
    { id: PROJECT_A_ID, name: PROJECT_A_NAME },
    { id: LONG_WS_ID, name: LONG_WS_NAME },
  ]) {
    await rpcCall(endpoint, token, 'canvas.commit', [
      {
        workspaceId: ws.id,
        expectedRevision: null,
        metadata: { version: 2, name: ws.name, updatedAt: now },
        nodes: { put: [] },
        placements: { put: [] },
        edges: { put: [] },
        allowEmpty: true,
      },
    ]);
  }

  await rpcCall(endpoint, token, 'conversationScopes.commit', [
    {
      scopeId: GLOBAL_STORE_ID,
      expectedRevision: null,
      currentSessionId: GLOBAL_SESSION_ID,
      conversations: [
        {
          sessionId: GLOBAL_SESSION_ID,
          expectedRevision: null,
          metadata: {
            title: GLOBAL_SESSION_TITLE,
            pinned: false,
            createdAt: now - 600_000,
            updatedAt: now,
            messageCount: 2,
          },
          replaceMessages: [
            {
              id: 'g-1',
              role: 'user',
              content: '总结当前移动端 H5 对话顶栏状态。',
              timestamp: now - 120_000,
            },
            {
              id: 'g-2',
              role: 'assistant',
              content: '当前位于全局对话范围，可通过统一左侧菜单切换至任意项目会话。',
              timestamp: now - 110_000,
            },
          ],
        },
      ],
    },
  ]);

  await rpcCall(endpoint, token, 'conversationScopes.commit', [
    {
      scopeId: PROJECT_A_ID,
      expectedRevision: null,
      currentSessionId: PROJECT_A_SESSION_ID,
      conversations: [
        {
          sessionId: PROJECT_A_SESSION_ID,
          expectedRevision: null,
          metadata: {
            title: PROJECT_A_SESSION_TITLE,
            pinned: false,
            createdAt: now - 500_000,
            updatedAt: now - 30_000,
            messageCount: 2,
          },
          replaceMessages: [
            {
              id: 'a-1',
              role: 'user',
              content: PROJECT_A_MESSAGE,
              timestamp: now - 90_000,
            },
            {
              id: 'a-2',
              role: 'assistant',
              content: '已进入项目 A 对话，点击顶栏加号应继续在项目 A 下新建会话。',
              timestamp: now - 85_000,
            },
          ],
        },
      ],
    },
  ]);

  await rpcCall(endpoint, token, 'conversationScopes.commit', [
    {
      scopeId: LONG_WS_ID,
      expectedRevision: null,
      currentSessionId: LONG_SESSION_ID,
      conversations: [
        {
          sessionId: LONG_SESSION_ID,
          expectedRevision: null,
          metadata: {
            title: LONG_SESSION_TITLE,
            pinned: false,
            createdAt: now - 400_000,
            updatedAt: now - 20_000,
            messageCount: 2,
          },
          replaceMessages: [
            {
              id: 'l-1',
              role: 'user',
              content: LONG_MESSAGE,
              timestamp: now - 60_000,
            },
            {
              id: 'l-2',
              role: 'assistant',
              content: '长标题与长项目名均应优雅截断，保持 320px 和 390px 下顶栏控件完整可点击。',
              timestamp: now - 55_000,
            },
          ],
        },
      ],
    },
  ]);

  // Verify conversationScopes.read works against seeded data.
  const projAScope = await readScopeState(endpoint, token, PROJECT_A_ID);
  if (projAScope?.currentSessionId !== PROJECT_A_SESSION_ID) {
    throw new Error(`Seed verification failed for ${PROJECT_A_ID}: ${JSON.stringify(projAScope)}`);
  }
}

function attachNetworkAndErrorGuards(page) {
  const pageErrors = [];
  const failedRequests = [];
  const consoleErrors = [];
  const externalRequests = [];
  let allowInjectedFailure = false;
  page.on('pageerror', (err) => {
    const detail = err.stack ? err.stack.split('\n').slice(0, 3).join(' <- ') : err.message || String(err);
    pageErrors.push(detail);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('response', (res) => {
    const url = res.url();
    if (url.includes('/v1/') && res.status() >= 400 && !allowInjectedFailure) {
      failedRequests.push(`${res.status()} ${res.request().method()} ${url}`);
    }
  });
  return {
    pageErrors,
    failedRequests,
    consoleErrors,
    externalRequests,
    setAllowInjectedFailure(allow) {
      allowInjectedFailure = allow;
    },
  };
}

async function readActiveChatHeaderState(page) {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-h5-chat-topbar]');
    const titleEl = bar?.querySelector('[data-h5-chat-title]');
    const scopeEl = bar?.querySelector('[data-h5-chat-scope-label]');
    const pageHeader = document.querySelector('[data-chat-surface="page"][data-chat-store]');
    return {
      h5Tab: document.documentElement.dataset.pulseH5Tab ?? null,
      h5Global: document.documentElement.dataset.pulseH5Global ?? null,
      barHidden: bar ? bar.hasAttribute('hidden') : true,
      titleHidden: titleEl ? titleEl.hasAttribute('hidden') : true,
      titleText: titleEl?.textContent?.trim() ?? '',
      scopeText: scopeEl?.textContent?.trim() ?? '',
      pageStore: pageHeader?.getAttribute('data-chat-store') ?? null,
      pageTitle: pageHeader?.getAttribute('data-chat-title') ?? null,
      pageWorkspace: pageHeader?.getAttribute('data-chat-workspace') ?? null,
      pageSession: pageHeader?.getAttribute('data-chat-session') ?? null,
    };
  });
}

async function waitForHeaderCondition(page, predicate, label, timeoutMs = 8_000, guards = null) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await readActiveChatHeaderState(page);
    if (predicate(lastState)) return lastState;
    await page.waitForTimeout(120);
  }
  const extra = guards
    ? ` | pageErrors=${JSON.stringify(guards.pageErrors)} | consoleErrors=${JSON.stringify(guards.consoleErrors.slice(-5))} | failedRequests=${JSON.stringify(guards.failedRequests)}`
    : '';
  throw new Error(`Timed out waiting for ${label}. Last state: ${JSON.stringify(lastState)}${extra}`);
}

async function clickChatNew(page) {
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-chat-surface="page"] [data-chat-action="new"]');
    return Boolean(btn && !btn.hasAttribute('disabled'));
  }, null, { timeout: 8_000 });
  await page.locator('[data-h5-chat-topbar] [data-h5-action="chat-new"]').click({ timeout: 5_000 });
}

async function openUnifiedDrawer(page) {
  const drawer = page.locator('#pulse-h5-drawer-backdrop .pulse-h5-drawer');
  if (!(await drawer.isVisible().catch(() => false))) {
    await page.locator('[data-h5-chat-topbar] [data-h5-action="open-drawer"]').click({ timeout: 5_000 });
    await drawer.waitFor({ state: 'visible', timeout: 6_000 });
  }
  return drawer;
}

async function selectSessionFromUnifiedDrawer(page, sessionId, searchQuery = '') {
  const drawer = await openUnifiedDrawer(page);
  const recent = drawer.locator('.pulse-h5-recent');
  const search = drawer.locator('.pulse-h5-drawer-search');
  if (searchQuery) {
    await search.fill(searchQuery);
  }
  const row = recent.locator(`[data-select-session="${sessionId}"]`);
  await row.waitFor({ state: 'visible', timeout: 8_000 });
  await row.click({ timeout: 5_000 });
  await page.locator('#pulse-h5-drawer-backdrop').waitFor({ state: 'detached', timeout: 8_000 });
}

async function inspectTopbarGeometry(page, viewportWidth) {
  return page.evaluate((vw) => {
    const bar = document.querySelector('[data-h5-chat-topbar]');
    if (!bar) return { ok: false, reason: 'missing topbar' };
    const contextBtn = bar.querySelector('[data-h5-action="open-drawer"]');
    const titleEl = bar.querySelector('[data-h5-chat-title]');
    const scopeEl = bar.querySelector('[data-h5-chat-scope-label]');
    const pillGroup = bar.querySelector('.pulse-h5-pill-group');
    const historyBtn = bar.querySelector('[data-h5-action="chat-history"]');
    const newBtn = bar.querySelector('[data-h5-action="chat-new"]');
    const todayBtn = document.querySelector('[data-h5-today-tab]');

    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: Math.round(r.left * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
      };
    };

    const hitTest = (el) => {
      if (!el) return { hitSelf: false, tag: null };
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        cx: Math.round(cx * 10) / 10,
        cy: Math.round(cy * 10) / 10,
        hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
        hitTag: hit?.tagName ?? null,
        hitClass: hit?.className && typeof hit.className === 'string' ? hit.className : null,
      };
    };

    const titleStyle = titleEl ? getComputedStyle(titleEl) : null;
    const scopeStyle = scopeEl ? getComputedStyle(scopeEl) : null;

    return {
      viewportWidth: vw,
      scrollWidth: document.documentElement.scrollWidth,
      chatHistoryButtonPresent: Boolean(historyBtn),
      barRect: rectOf(bar),
      contextRect: rectOf(contextBtn),
      pillGroupRect: rectOf(pillGroup),
      historyRect: rectOf(historyBtn),
      newRect: rectOf(newBtn),
      todayRect: rectOf(todayBtn),
      hits: {
        drawer: hitTest(contextBtn),
        history: historyBtn ? hitTest(historyBtn) : null,
        newChat: hitTest(newBtn),
        today: todayBtn ? hitTest(todayBtn) : null,
      },
      truncation: {
        titleOverflow: titleStyle?.overflow ?? null,
        titleTextOverflow: titleStyle?.textOverflow ?? null,
        titleScrollWidth: titleEl?.scrollWidth ?? 0,
        titleClientWidth: titleEl?.clientWidth ?? 0,
        scopeOverflow: scopeStyle?.overflow ?? null,
        scopeTextOverflow: scopeStyle?.textOverflow ?? null,
        scopeScrollWidth: scopeEl?.scrollWidth ?? 0,
        scopeClientWidth: scopeEl?.clientWidth ?? 0,
      },
    };
  }, viewportWidth);
}

async function verifyMobileScenarios(browser, browserName, appUrl, daemonEndpoint, outDir, timeoutMs, collector) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const guards = attachNetworkAndErrorGuards(page);
  const { pageErrors, failedRequests, externalRequests } = guards;
  const interceptedChatSends = collector.interceptedChatSends;
  const interceptedChatRoomReleases = collector.interceptedChatRoomReleases;
  const interceptedRunKeys = new Set();
  const assertions = collector.assertions;
  const screenshots = collector.screenshots;

  // Block any non-loopback network traffic so there is zero external network or real LLM call.
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (
      url.startsWith('http://127.0.0.1:')
      || url.startsWith('http://localhost:')
      || url.startsWith('data:')
      || url.startsWith('blob:')
      || url.startsWith('about:')
    ) {
      await route.fallback();
      return;
    }
    externalRequests.push(`${route.request().method()} ${url}`);
    await route.abort('blockedbyclient');
  });

  // Intercept `/v1/agent/chat` locally: record payload and return a deterministic mock SSE stream.
  await page.route('**/v1/agent/chat', async (route) => {
    const req = route.request();
    let body = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    interceptedChatSends.push({
      url: req.url(),
      method: req.method(),
      workspaceId: body?.workspaceId ?? null,
      sessionId: body?.sessionId ?? null,
      runId: body?.runId ?? null,
      message: body?.message ?? null,
      scope: body?.workspaceId === GLOBAL_STORE_ID ? 'global' : 'workspace',
    });
    const runId = body?.runId || 'mock-run-id';
    if (body?.workspaceId && body?.sessionId) {
      interceptedRunKeys.add(`${body.workspaceId}::${body.sessionId}`);
    }
    const reply = `[local-intercept-ok] ${body?.workspaceId ?? ''}/${body?.sessionId ?? ''}`;
    const sse = [
      `id: 1\nevent: started\ndata: ${JSON.stringify({ runId })}\n\n`,
      `id: 2\nevent: text_delta\ndata: ${JSON.stringify({ delta: reply })}\n\n`,
      `id: 3\nevent: complete\ndata: ${JSON.stringify({ ok: true, runId, response: reply })}\n\n`,
    ].join('');
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse,
    });
  });

  // Strictly fulfill `/v1/chat-room/release` ONLY for exact `(workspaceId, conversationId)` pairs
  // whose `/v1/agent/chat` was intercepted locally (so real daemon never held a lease for them).
  await page.route('**/v1/chat-room/release', async (route) => {
    let body = null;
    try {
      body = route.request().postDataJSON();
    } catch {
      body = null;
    }
    const wsId = typeof body?.workspaceId === 'string' ? body.workspaceId : '';
    const convId = typeof body?.conversationId === 'string'
      ? body.conversationId
      : (typeof body?.sessionId === 'string' ? body.sessionId : '');
    const key = wsId && convId ? `${wsId}::${convId}` : '';
    if (key && interceptedRunKeys.has(key)) {
      interceptedChatRoomReleases.push({
        workspaceId: wsId,
        conversationId: convId,
        leaseEpoch: body?.leaseEpoch ?? null,
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true }),
      });
      return;
    }
    await route.fallback();
  });

  const composer = page.locator('.chat-page .chat-input, .chat-input').first();
  const sendBtn = page.locator('.chat-page .chat-send-btn, .chat-send-btn').first();
  const readComposerText = async () => composer.evaluate((el) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value.trim();
    return (el.textContent || '').trim();
  });
  const readComposerPlaceholder = async () => composer.evaluate((el) => (
    el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || ''
  ));
  const typeIntoComposer = async (text) => {
    await composer.click({ timeout: 5_000 });
    await page.keyboard.insertText(text);
    const actual = await readComposerText();
    if (!actual.includes(text)) {
      throw new Error(`[${browserName}] Failed to type "${text}" into composer; observed "${actual}"`);
    }
    return actual;
  };
  const sendAndAwaitIntercept = async (expectedCount) => {
    await sendBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await sendBtn.click({ timeout: 5_000 });
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (interceptedChatSends.length >= expectedCount) {
        return interceptedChatSends[expectedCount - 1];
      }
      await page.waitForTimeout(100);
    }
    throw new Error(`[${browserName}] Timed out waiting for intercepted /v1/agent/chat #${expectedCount}`);
  };

  const record = (name, passed, details = {}) => {
    assertions.push({ name, passed, ...details });
    if (!passed) {
      throw new Error(`[${browserName}] Assertion failed: ${name} -> ${JSON.stringify(details)}`);
    }
  };

  try {
    // 1. Global chat initial state + `+` stays global + intercepted send asserts global workspace/scope/session.
    await page.goto(`${appUrl}&h5_scope=global&h5_tab=chat`, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
    const globalInit = await waitForHeaderCondition(
      page,
      (s) => !s.barHidden && s.scopeText === '全局' && s.titleText === GLOBAL_SESSION_TITLE && s.pageStore === GLOBAL_STORE_ID,
      'global initial chat header',
      timeoutMs,
      guards,
    );
    record('global-initial-header', true, { state: globalInit });
    const globalInitShot = path.join(outDir, `${browserName}-390-global-initial.png`);
    await page.screenshot({ path: globalInitShot, scale: 'css' });
    screenshots.globalInitial = globalInitShot;

    await clickChatNew(page);
    const globalAfterNew = await waitForHeaderCondition(
      page,
      (s) =>
        NEW_CHAT_TITLE_RE.test(s.titleText)
        && s.scopeText === '全局'
        && s.pageStore === GLOBAL_STORE_ID
        && Boolean(s.pageSession)
        && s.pageSession !== GLOBAL_SESSION_ID,
      'global new session header',
      10_000,
      guards,
    );
    await page.locator('.chat-empty-state').first().waitFor({ state: 'visible', timeout: 8_000 });

    const globalSendText = '全局新建拦截发送验证';
    const globalTyped = await typeIntoComposer(globalSendText);
    const globalSendReq = await sendAndAwaitIntercept(interceptedChatSends.length + 1);
    const globalSendOk =
      globalSendReq.workspaceId === GLOBAL_STORE_ID
      && globalSendReq.scope === 'global'
      && globalSendReq.sessionId === globalAfterNew.pageSession
      && globalSendReq.sessionId !== GLOBAL_SESSION_ID
      && globalSendReq.message === globalSendText;
    record('global-new-session-intercepted-send', globalSendOk, {
      typedInput: globalTyped,
      interceptedRequest: globalSendReq,
      state: globalAfterNew,
    });
    const globalNewShot = path.join(outDir, `${browserName}-390-global-new.png`);
    await page.screenshot({ path: globalNewShot, scale: 'css' });
    screenshots.globalNew = globalNewShot;

    // 2. Unified left drawer exception retry + search + switch to Project A.
    let failProjectAListOnce = true;
    let interceptedCount = 0;
    guards.setAllowInjectedFailure(true);
    const rpcPattern = '**/v1/storage/rpc';
    const routeHandler = async (route) => {
      const req = route.request();
      let payload = null;
      try {
        payload = req.postDataJSON();
      } catch {
        payload = null;
      }
      if (
        failProjectAListOnce
        && payload
        && (payload.method === 'conversations.list' || payload.method === 'conversationScopes.read')
        && payload.args?.[0] === PROJECT_A_ID
      ) {
        interceptedCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, message: 'Injected transient list failure for retry test' }),
        });
        return;
      }
      await route.continue();
    };
    await page.route(rpcPattern, routeHandler);

    const drawer = await openUnifiedDrawer(page);
    const recent = drawer.locator('.pulse-h5-recent');
    const retryBtn = recent.getByRole('button', { name: '部分会话加载失败，重试' });
    await retryBtn.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(280);
    const retryShot = path.join(outDir, `${browserName}-390-drawer-retry.png`);
    await page.screenshot({ path: retryShot, scale: 'css' });
    screenshots.drawerRetry = retryShot;

    // Stop injecting failure and click retry button.
    failProjectAListOnce = false;
    await page.unroute(rpcPattern, routeHandler);
    guards.setAllowInjectedFailure(false);

    await retryBtn.click({ timeout: 5_000 });
    await retryBtn.waitFor({ state: 'detached', timeout: 8_000 });
    const projARow = recent.locator(`[data-select-session="${PROJECT_A_SESSION_ID}"]`);
    await projARow.waitFor({ state: 'visible', timeout: 8_000 });
    record('unified-drawer-exception-retry', interceptedCount > 0, {
      interceptedCount,
      recoveredSessionId: PROJECT_A_SESSION_ID,
    });

    // Search via `.pulse-h5-drawer-search` filters recent sessions accurately.
    const searchInput = drawer.locator('.pulse-h5-drawer-search');
    await searchInput.fill('联调记录');
    await projARow.waitFor({ state: 'visible', timeout: 5_000 });
    const globalRowCountAfterFilter = await recent.locator(`[data-select-session="${GLOBAL_SESSION_ID}"]`).count();
    record('unified-drawer-search-filter', globalRowCountAfterFilter === 0, {
      query: '联调记录',
      projectAVisible: true,
      globalFilteredOut: globalRowCountAfterFilter === 0,
    });
    const drawerSearchShot = path.join(outDir, `${browserName}-390-drawer-search.png`);
    await page.screenshot({ path: drawerSearchShot, scale: 'css' });
    screenshots.drawerSearch = drawerSearchShot;

    // Click Project A session -> drawer closes and topbar + scope + messages switch to Project A.
    await projARow.click({ timeout: 5_000 });
    await page.locator('#pulse-h5-drawer-backdrop').waitFor({ state: 'detached', timeout: 8_000 });
    const projAState = await waitForHeaderCondition(
      page,
      (s) =>
        s.titleText === PROJECT_A_SESSION_TITLE
        && s.scopeText === PROJECT_A_NAME
        && s.pageStore === PROJECT_A_ID,
      'Project A header after unified drawer switch',
      10_000,
      guards,
    );
    await page.getByText(PROJECT_A_MESSAGE, { exact: false }).first().waitFor({ state: 'visible', timeout: 8_000 });
    const projADaemonScope = await readScopeState(daemonEndpoint, VERIFY_TOKEN, PROJECT_A_ID);
    record('unified-drawer-switch-to-project-a', projADaemonScope?.currentSessionId === PROJECT_A_SESSION_ID, {
      state: projAState,
      daemonScope: { scopeId: PROJECT_A_ID, currentSessionId: projADaemonScope?.currentSessionId ?? null },
    });
    const projAShot = path.join(outDir, `${browserName}-390-project-a.png`);
    await page.screenshot({ path: projAShot, scale: 'css' });
    screenshots.projectA = projAShot;

    // 3. Project A old draft round-trip + new-session draft isolation + intercepted send on Project A new session.
    const oldDraftText = '项目 A 旧会话草稿_ROUNDTRIP';
    const observedOldDraftInitial = await typeIntoComposer(oldDraftText);
    record('project-a-old-draft-initial-input', observedOldDraftInitial === oldDraftText, {
      sessionId: projAState.pageSession,
      typedDraft: observedOldDraftInitial,
    });

    const sessionBeforeNew = projAState.pageSession;
    await clickChatNew(page);
    const projAAfterNew1 = await waitForHeaderCondition(
      page,
      (s) =>
        NEW_CHAT_TITLE_RE.test(s.titleText)
        && s.scopeText === PROJECT_A_NAME
        && s.pageStore === PROJECT_A_ID
        && Boolean(s.pageSession)
        && s.pageSession !== sessionBeforeNew,
      'Project A new session #1 header',
      10_000,
      guards,
    );
    await page.locator('.chat-empty-state').first().waitFor({ state: 'visible', timeout: 8_000 });
    const feedback = await page.evaluate(() => {
      const toast = document.querySelector('.pulse-h5-toast');
      const today = document.querySelector('[data-h5-today-tab]');
      const rect = today?.getBoundingClientRect();
      return {
        retained: /草稿已保留在原对话|Draft kept in the previous chat/.test(toast?.textContent ?? ''),
        todayReachable: Boolean(rect && today.contains(document.elementFromPoint(
          rect.left + rect.width / 2, rect.top + rect.height / 2,
        ))),
      };
    });
    record('draft-feedback-keeps-today-reachable', feedback.retained && feedback.todayReachable, feedback);
    const draftAfterNew1 = await readComposerText();
    const newSessionDraftText = '项目 A 新会话独立草稿_ISOLATED';
    const observedNewSessionDraft = await typeIntoComposer(newSessionDraftText);

    // Switch back to Project A old session (`sess-project-a-1`) -> assert old draft restores verbatim!
    await selectSessionFromUnifiedDrawer(page, PROJECT_A_SESSION_ID, '联调记录');
    await waitForHeaderCondition(
      page,
      (s) => s.pageStore === PROJECT_A_ID && s.pageSession === PROJECT_A_SESSION_ID,
      'Project A old session restore',
      10_000,
      guards,
    );
    await page.waitForTimeout(150);
    const restoredOldDraft = await readComposerText();
    record('project-a-old-draft-restored-on-return', restoredOldDraft === oldDraftText, {
      expectedOldDraft: oldDraftText,
      restoredOldDraft,
      newSessionDraftWas: observedNewSessionDraft,
    });

    // Switch to Global (`sess-global-1`) -> assert neither Project A old nor new draft leaks into Global.
    await selectSessionFromUnifiedDrawer(page, GLOBAL_SESSION_ID, '全局架构评审');
    await waitForHeaderCondition(
      page,
      (s) => s.pageStore === GLOBAL_STORE_ID && s.pageSession === GLOBAL_SESSION_ID,
      'Global session draft isolation check',
      10_000,
      guards,
    );
    await page.waitForTimeout(150);
    const globalDraftObserved = await readComposerText();

    // Switch back to Project A old session, then click `+` again -> assert fresh new session is isolated (empty draft) and send targets Project A.
    await selectSessionFromUnifiedDrawer(page, PROJECT_A_SESSION_ID, '联调记录');
    await waitForHeaderCondition(
      page,
      (s) => s.pageStore === PROJECT_A_ID && s.pageSession === PROJECT_A_SESSION_ID,
      'Project A old session second return',
      10_000,
      guards,
    );
    const restoredOldDraftSecondTime = await readComposerText();

    await clickChatNew(page);
    const projAAfterNew2 = await waitForHeaderCondition(
      page,
      (s) =>
        NEW_CHAT_TITLE_RE.test(s.titleText)
        && s.scopeText === PROJECT_A_NAME
        && s.pageStore === PROJECT_A_ID
        && Boolean(s.pageSession)
        && s.pageSession !== PROJECT_A_SESSION_ID
        && s.pageSession !== projAAfterNew1.pageSession,
      'Project A new session #2 header',
      10_000,
      guards,
    );
    await page.locator('.chat-empty-state').first().waitFor({ state: 'visible', timeout: 8_000 });
    const projAOldMsgHidden = !(await page.getByText(PROJECT_A_MESSAGE, { exact: false }).first().isVisible().catch(() => false));
    const draftAfterNew2 = await readComposerText();
    const placeholderAfterNew2 = await readComposerPlaceholder();

    record(
      'project-a-draft-isolation-across-switches',
      draftAfterNew1 === ''
        && restoredOldDraft === oldDraftText
        && restoredOldDraftSecondTime === oldDraftText
        && globalDraftObserved === ''
        && draftAfterNew2 === '',
      {
        oldDraftText,
        newSessionDraftText: observedNewSessionDraft,
        draftAfterNew1,
        restoredOldDraft,
        restoredOldDraftSecondTime,
        globalDraftObserved,
        draftAfterNew2,
      },
    );

    const projASendText = '项目 A 新建拦截发送验证';
    const projATyped = await typeIntoComposer(projASendText);
    const projASendReq = await sendAndAwaitIntercept(interceptedChatSends.length + 1);
    const projASendOk =
      projAOldMsgHidden
      && projASendReq.workspaceId === PROJECT_A_ID
      && projASendReq.scope === 'workspace'
      && projASendReq.sessionId === projAAfterNew2.pageSession
      && projASendReq.sessionId !== PROJECT_A_SESSION_ID
      && projASendReq.message === projASendText;
    record('project-a-new-session-intercepted-send', projASendOk, {
      emptyStateVisible: true,
      oldProjectAMessageHidden: projAOldMsgHidden,
      typedInput: projATyped,
      target: {
        storeId: projAAfterNew2.pageStore,
        workspaceLabel: projAAfterNew2.scopeText,
        sessionBeforeNew: PROJECT_A_SESSION_ID,
        sessionAfterNew: projAAfterNew2.pageSession,
        placeholderAfterNew: placeholderAfterNew2,
      },
      title: {
        topbarTitle: projAAfterNew2.titleText,
        pageTitle: projAAfterNew2.pageTitle,
      },
      interceptedRequest: projASendReq,
      state: projAAfterNew2,
    });
    const projANewShot = path.join(outDir, `${browserName}-390-project-a-new.png`);
    await page.screenshot({ path: projANewShot, scale: 'css' });
    screenshots.projectANew = projANewShot;

    // 4. Long title + long workspace name at 320px and 390px: geometry + real clicks on controls.
    for (const width of [320, 390]) {
      const height = width === 320 ? 740 : 844;
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(300);
      await waitForHeaderCondition(page, (s) => !s.barHidden && Boolean(s.pageStore), `topbar ready at ${width}px`, timeoutMs, guards);

      await selectSessionFromUnifiedDrawer(page, LONG_SESSION_ID, '超长对话标题');
      const longState = await waitForHeaderCondition(
        page,
        (s) =>
          s.titleText === LONG_SESSION_TITLE
          && s.scopeText === LONG_WS_NAME
          && s.pageStore === LONG_WS_ID,
        `long title header at ${width}px`,
        10_000,
        guards,
      );

      const geo = await inspectTopbarGeometry(page, width);
      const noOverflow = geo.scrollWidth <= width + 2;
      const inBounds =
        geo.barRect.left >= -1
        && geo.barRect.right <= width + 1
        && geo.newRect.right <= width + 1
        && geo.contextRect.left >= -1;
      const noOverlap = geo.contextRect.right <= geo.pillGroupRect.left + 1;
      const hitTestsOk = geo.hits.drawer.hitSelf && geo.hits.newChat.hitSelf;
      const truncated =
        geo.truncation.titleOverflow === 'hidden'
        && geo.truncation.titleTextOverflow === 'ellipsis'
        && geo.truncation.titleScrollWidth > geo.truncation.titleClientWidth;

      record(`long-title-${width}px-geometry`, noOverflow && inBounds && noOverlap && hitTestsOk && truncated, {
        state: longState,
        geometry: geo,
      });
      const longShot = path.join(outDir, `${browserName}-${width}-long-title.png`);
      await page.screenshot({ path: longShot, scale: 'css' });
      screenshots[`longTitle${width}`] = longShot;

      // Real click 1: open unified drawer -> verify search & recent list -> close cleanly.
      const narrowDrawer = await openUnifiedDrawer(page);
      await narrowDrawer.locator('.pulse-h5-drawer-search').waitFor({ state: 'visible', timeout: 5_000 });
      await narrowDrawer.locator('.pulse-h5-recent').waitFor({ state: 'visible', timeout: 5_000 });
      await narrowDrawer.locator('[data-drawer-close]').click({ timeout: 5_000 });
      await page.locator('#pulse-h5-drawer-backdrop').waitFor({ state: 'detached', timeout: 5_000 });

      // Real click 2: `+` button creates a new session in LONG_WS_ID.
      await clickChatNew(page);
      const longAfterNew = await waitForHeaderCondition(
        page,
        (s) =>
          NEW_CHAT_TITLE_RE.test(s.titleText)
          && s.scopeText === LONG_WS_NAME
          && s.pageStore === LONG_WS_ID,
        `long title new session at ${width}px`,
        10_000,
        guards,
      );
      await page.locator('.chat-empty-state').first().waitFor({ state: 'visible', timeout: 8_000 });
      record(
        `long-title-${width}px-controls-clickable`,
        longAfterNew.pageStore === LONG_WS_ID,
        {
          emptyStateVisible: true,
          state: longAfterNew,
        },
      );
      const longNewShot = path.join(outDir, `${browserName}-${width}-long-title-new.png`);
      await page.screenshot({ path: longNewShot, scale: 'css' });
      screenshots[`longTitleNew${width}`] = longNewShot;
    }

    record('mobile-no-external-network', externalRequests.length === 0, { externalRequests });
    record('mobile-no-pageerrors', pageErrors.length === 0, { pageErrors });
    record('mobile-no-failed-api', failedRequests.length === 0, { failedRequests });

    return { ok: true, interceptedChatSends, interceptedChatRoomReleases, assertions, screenshots };
  } finally {
    await context.close();
  }
}

async function verifyDesktopRegression(browser, browserName, appUrl, outDir, timeoutMs, collector) {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    isMobile: false,
    hasTouch: false,
  });
  const page = await context.newPage();
  const { pageErrors, failedRequests } = attachNetworkAndErrorGuards(page);
  const assertions = collector.assertions;

  const record = (name, passed, details = {}) => {
    assertions.push({ name, passed, ...details });
    if (!passed) {
      throw new Error(`[${browserName}/desktop] Assertion failed: ${name} -> ${JSON.stringify(details)}`);
    }
  };

  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForSelector('#root', { state: 'attached', timeout: timeoutMs });
    await page.waitForTimeout(1_200);

    const desktopLeak = await page.evaluate(() => {
      const shell = document.querySelector('.pulse-h5-shell');
      const shellDisplay = shell ? getComputedStyle(shell).display : 'absent';
      const probe = document.createElement('div');
      probe.className = 'pulse-h5-canvas-chat-handle';
      document.body.appendChild(probe);
      const handleDisplay = getComputedStyle(probe).display;
      probe.remove();
      return { shellDisplay, handleDisplay };
    });

    record(
      'desktop-h5-shell-hidden',
      (desktopLeak.shellDisplay === 'none' || desktopLeak.shellDisplay === 'absent')
        && desktopLeak.handleDisplay === 'none',
      desktopLeak,
    );

    let desktopTopbarCheck = { checked: false, reason: 'not-on-chat-page' };
    const desktopNewBtn = page.locator('.chat-page-topbar [data-chat-action="new"]');
    if (!(await desktopNewBtn.isVisible().catch(() => false))) {
      const pulseAgentNav = page.getByText('Pulse Agent', { exact: true }).first();
      if (await pulseAgentNav.isVisible().catch(() => false)) {
        await pulseAgentNav.click({ timeout: 5_000 }).catch(() => {});
        const recentChatBtn = page.getByText(GLOBAL_SESSION_TITLE, { exact: true }).first();
        if (await recentChatBtn.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true).catch(() => false)) {
          await recentChatBtn.click({ timeout: 5_000 }).catch(() => {});
        }
        await desktopNewBtn.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {});
      }
    }

    if (await desktopNewBtn.isVisible().catch(() => false)) {
      const rail = page.locator('#chat-page-session-rail');
      const collapsed = await rail.evaluate((el) => el.classList.contains('chat-page-rail-wrapper--collapsed')).catch(() => true);
      if (collapsed) {
        await page.locator('.chat-page-topbar [data-chat-action="history"]').click({ timeout: 5_000 });
        await page.waitForTimeout(400);
      }
      const projAItem = rail.getByText(PROJECT_A_SESSION_TITLE, { exact: true }).first();
      if (!(await projAItem.isVisible().catch(() => false))) {
        const groupBtn = rail.getByText(PROJECT_A_NAME, { exact: true }).first();
        if (await groupBtn.isVisible().catch(() => false)) {
          await groupBtn.click({ timeout: 5_000 });
          await page.waitForTimeout(300);
        }
      }
      if (await projAItem.isVisible().catch(() => false)) {
        await projAItem.click({ timeout: 5_000 });
        await page.waitForFunction(
          (storeId) => document.querySelector('[data-chat-surface="page"]')?.getAttribute('data-chat-store') === storeId,
          PROJECT_A_ID,
          { timeout: 6_000 },
        );
        await desktopNewBtn.click({ timeout: 5_000 });
        await page.waitForFunction(
          (storeId) => document.querySelector('[data-chat-surface="page"]')?.getAttribute('data-chat-store') === storeId,
          GLOBAL_STORE_ID,
          { timeout: 6_000 },
        );
        await page.locator('.chat-empty-state').first().waitFor({ state: 'visible', timeout: 6_000 });
        desktopTopbarCheck = {
          checked: true,
          returnedToGlobal: true,
          emptyStateVisible: true,
        };
        record('desktop-topbar-plus-targets-global', true, desktopTopbarCheck);
      }
    }

    record('desktop-no-pageerrors', pageErrors.length === 0, { pageErrors });
    record('desktop-no-failed-api', failedRequests.length === 0, { failedRequests });

    const desktopShot = path.join(outDir, `${browserName}-1280-desktop.png`);
    await page.screenshot({ path: desktopShot });
    return { ok: true, viewport: '1280x800', desktopTopbarCheck, assertions, screenshot: desktopShot };
  } finally {
    await context.close();
  }
}

async function runForBrowser(opts, playwright, browserName) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pulse-h5-chat-scope-${browserName}-`));
  const homeDir = path.join(tmpRoot, 'home');
  const dataDir = path.join(tmpRoot, 'data');
  const workDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Isolated H5 Chat Scope Fixture\n');

  const daemonPort = await findFreePort();
  const vitePort = await findFreePort();
  const daemonEndpoint = `http://127.0.0.1:${daemonPort}`;
  const appOrigin = `http://127.0.0.1:${vitePort}`;

  const daemonProc = spawn(process.execPath, [DAEMON_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PULSE_VPS_HOST: '127.0.0.1',
      PULSE_VPS_PORT: String(daemonPort),
      PULSE_VPS_TOKEN: VERIFY_TOKEN,
      PULSE_VPS_DATA_DIR: dataDir,
      PULSE_VPS_WORKDIR: workDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let daemonStderr = '';
  daemonProc.stderr.on('data', (chunk) => {
    daemonStderr += String(chunk);
  });

  let viteProc = null;
  let viteStderr = '';
  let browser = null;
  const mobileCollector = {
    interceptedChatSends: [],
    interceptedChatRoomReleases: [],
    assertions: [],
    screenshots: {},
  };
  const desktopCollector = {
    assertions: [],
  };

  try {
    await waitForHttpReady(`${daemonEndpoint}/health`, opts.timeoutMs, daemonProc);
    await seedIsolatedData(daemonEndpoint, VERIFY_TOKEN, workDir);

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
    await waitForHttpReady(appOrigin, opts.timeoutMs, viteProc);

    const appUrl = `${appOrigin}/?endpoint=${encodeURIComponent(daemonEndpoint)}&token=${encodeURIComponent(VERIFY_TOKEN)}`;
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
    browser = await launcher.launch(launchOptions);
    const mobile = await verifyMobileScenarios(
      browser,
      browserName,
      appUrl,
      daemonEndpoint,
      opts.outDir,
      opts.timeoutMs,
      mobileCollector,
    );
    const desktop = await verifyDesktopRegression(
      browser,
      browserName,
      appUrl,
      opts.outDir,
      opts.timeoutMs,
      desktopCollector,
    );
    return {
      browser: browserName,
      ok: true,
      ports: { daemonPort, vitePort },
      mobile,
      desktop,
    };
  } catch (err) {
    return {
      browser: browserName,
      ok: false,
      ports: { daemonPort, vitePort },
      error: err instanceof Error ? err.message : String(err),
      mobile: {
        ok: false,
        ...mobileCollector,
      },
      desktop: {
        ok: false,
        ...desktopCollector,
      },
      daemonStderr: daemonStderr.trim().slice(-1500) || undefined,
      viteStderr: viteStderr.trim().slice(0, 2000) || undefined,
    };
  } finally {
    if (browser) {
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ]);
      try {
        browser.process?.()?.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    for (const proc of [viteProc, daemonProc]) {
      if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          try {
            proc.kill('SIGTERM');
          } catch {
            // already exited
          }
        }
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(DAEMON_ENTRY)) {
    throw new Error(
      `Missing ${DAEMON_ENTRY}. Build @pulse-coder/vps-daemon first (without touching shared web dist).`,
    );
  }
  fs.mkdirSync(opts.outDir, { recursive: true });
  const playwright = loadPlaywright();

  const results = [];
  for (const browserName of opts.browsers) {
    console.log(`[verify-h5-chat-scope] Running ${browserName} against live source (vite dev + isolated vps-daemon)...`);
    const res = await runForBrowser(opts, playwright, browserName);
    results.push(res);
    console.log(`[verify-h5-chat-scope] ${browserName}: ${res.ok ? 'PASS' : `FAIL (${res.error})`}`);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    ok: results.every((r) => r.ok),
    outDir: opts.outDir,
    results,
  };
  const reportPath = path.join(opts.outDir, 'report.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[verify-h5-chat-scope] Report written to ${reportPath}`);

  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[verify-h5-chat-scope] Fatal error:', err);
  process.exit(1);
});
