#!/usr/bin/env node
/**
 * Real-app multi-client collaboration end-to-end verifier (Canvas + Chat + PTY).
 *
 * Launches one ephemeral `@pulse-coder/vps-daemon` serving `apps/canvas-workspace/dist/web`,
 * seeds a shared workspace + conversation + live Coding Agent node, and opens two
 * independent Playwright Chromium contexts (`Client A` and `Client B`) to verify:
 *   - canvas: peer canvas node commit syncs live to Client A without reload.
 *   - chat:   peer chat-room claim + streaming contentBlocks sync live to Client A without reload.
 *   - pty:    live bidirectional xterm sync, Client B & Client A reloads without SIGHUP /
 *             "Resume previous session", scrollback replay, and peer sessionId auto-rebind.
 *
 * Usage:
 *   node apps/canvas-workspace/harness/tools/verify-collab-real.mjs
 *   node apps/canvas-workspace/harness/tools/verify-collab-real.mjs --ensure-build --suite all
 *   node apps/canvas-workspace/harness/tools/verify-collab-real.mjs --suite pty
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
const TOKEN = 'verify-collab-admin-token-0123456789';
const WORKSPACE_ID = 'ws-collab-verify';
const CONVERSATION_ID = 'conv-collab-verify';

function parseArgs(argv) {
  let suite = 'all';
  let ensureBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) {
      suite = argv[++i].toLowerCase();
      if (!['all', 'canvas', 'chat', 'pty'].includes(suite)) {
        throw new Error(`Unsupported --suite "${suite}". Use all, canvas, chat, or pty.`);
      }
    } else if (arg === '--ensure-build') {
      ensureBuild = true;
    }
  }
  return { suite, ensureBuild };
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try {
    return require('playwright-core');
  } catch {
    const pnpmDir = path.join(REPO_ROOT, 'node_modules', '.pnpm');
    if (fs.existsSync(pnpmDir)) {
      const entry = fs.readdirSync(pnpmDir).find((name) => name.startsWith('playwright-core@'));
      if (entry) return require(path.join(pnpmDir, entry, 'node_modules', 'playwright-core'));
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
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function runCommand(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (res.status !== 0) throw new Error(`${label} failed with exit code ${res.status ?? 'unknown'}.`);
}

async function rpc(endpoint, method, args) {
  const res = await fetch(`${endpoint}/v1/storage/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, args }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) {
    throw new Error(`RPC ${method} failed (${res.status}): ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function postJson(endpoint, pathname, payload) {
  const res = await fetch(`${endpoint}${pathname}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.ok === false) {
    throw new Error(`POST ${pathname} failed (${res.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

async function waitForHealth(endpoint) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${endpoint}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (res.ok) return;
    } catch {
      // daemon still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('vps-daemon failed to become healthy within 10s');
}

async function waitForText(page, needle, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await page.evaluate(() => document.body.innerText || '');
    if (text.includes(needle)) return text;
    await new Promise((r) => setTimeout(r, 200));
  }
  const finalText = await page.evaluate(() => document.body.innerText || '');
  throw new Error(`Timed out waiting for "${needle}". Page text:\n${finalText.slice(0, 800)}`);
}

async function main() {
  const { suite, ensureBuild } = parseArgs(process.argv.slice(2));
  if (ensureBuild || !fs.existsSync(DAEMON_ENTRY)) {
    runCommand('pnpm', ['--filter', '@pulse-coder/vps-daemon', 'build'], 'Build vps-daemon');
  }
  if (ensureBuild || !fs.existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
    runCommand('pnpm', ['--filter', 'canvas-workspace', 'build:web'], 'Build canvas-workspace web');
  }

  const { chromium } = loadPlaywright();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-collab-e2e-'));
  const dataDir = path.join(tempRoot, 'data');
  const projectDir = path.join(tempRoot, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  const port = await findFreePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const daemon = spawn(process.execPath, [DAEMON_ENTRY], {
    stdio: 'pipe',
    env: {
      ...process.env,
      PULSE_VPS_HOST: '127.0.0.1',
      PULSE_VPS_PORT: String(port),
      PULSE_VPS_DATA_DIR: dataDir,
      PULSE_VPS_WORKDIR: projectDir,
      PULSE_VPS_WEB_DIR: WEB_DIST_DIR,
      PULSE_VPS_TOKEN: TOKEN,
    },
  });

  let browser;
  try {
    await waitForHealth(endpoint);
    const now = Date.now();

    await rpc(endpoint, 'canvas.commit', [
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
              name: 'Collab Verify',
              rootFolder: projectDir,
              createdAt: now - 60_000,
              updatedAt: now,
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

    const makeAgentNode = (sessionId) => ({
      id: 'agent-node-1',
      type: 'agent',
      title: 'Claude: Collab Test',
      x: 80,
      y: 80,
      width: 640,
      height: 440,
      data: {
        agentType: 'claude-code',
        cwd: projectDir,
        status: 'running',
        viewMode: 'running',
        sessionId,
        cliSessionId: '47a73c9c-d7c5-4140-99eb-4fc3e43c1ca2',
      },
    });

    const commitNodes = async (nodes, expectedRevision) => {
      const ts = Date.now();
      return rpc(endpoint, 'canvas.commit', [
        {
          workspaceId: WORKSPACE_ID,
          expectedRevision,
          metadata: {
            version: 2,
            name: 'Collab Verify',
            transform: { x: 0, y: 0, scale: 1 },
            updatedAt: ts,
            __canvasCompatibility: { placementIds: nodes.map((n) => n.id), edgeIds: [] },
          },
          nodes: {
            put: nodes.map((n) => ({
              id: n.id,
              schemaVersion: 1,
              type: n.type,
              title: n.title,
              data: n.data,
              updatedAt: ts,
            })),
          },
          placements: {
            put: nodes.map(({ data: _data, ...placement }) => placement),
          },
          edges: { put: [] },
        },
      ]);
    };

    await commitNodes([makeAgentNode('collab-pty-1')], null);

    // Seed active workspace + global conversations for PC Web and Mobile H5 chat sync.
    const seedChatScope = (scopeId, sessionId, promptText) =>
      rpc(endpoint, 'conversationScopes.commit', [
        {
          scopeId,
          expectedRevision: null,
          currentSessionId: sessionId,
          conversations: [
            {
              sessionId,
              expectedRevision: null,
              metadata: {
                title: 'Collab Chat',
                pinned: false,
                createdAt: now - 10_000,
                updatedAt: now - 10_000,
                messageCount: 1,
              },
              replaceMessages: [
                {
                  id: `msg-seed-${sessionId}`,
                  role: 'user',
                  content: promptText,
                  timestamp: now - 10_000,
                },
              ],
            },
          ],
        },
      ]);

    await seedChatScope(WORKSPACE_ID, CONVERSATION_ID, 'Initial workspace prompt');
    await seedChatScope('__global_chat__', 'conv-global-verify', 'Initial H5 global prompt');

    if (suite === 'all' || suite === 'pty') {
      await postJson(endpoint, '/v1/pty/spawn', {
        id: 'collab-pty-1',
        workspaceId: WORKSPACE_ID,
        cols: 80,
        rows: 24,
        cwd: projectDir,
      });
    }

    const executablePath = findChromeExecutable();
    browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxH5 = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const pageH5 = await ctxH5.newPage();

    const url = `${endpoint}/?token=${encodeURIComponent(TOKEN)}&workspaceId=${encodeURIComponent(WORKSPACE_ID)}`;
    await Promise.all([
      pageA.goto(url, { waitUntil: 'domcontentloaded' }),
      pageB.goto(url, { waitUntil: 'domcontentloaded' }),
      pageH5.goto(url, { waitUntil: 'domcontentloaded' }),
    ]);

    if (suite === 'all' || suite === 'canvas') {
      await waitForText(pageA, 'Claude: Collab Test');
      const current = await rpc(endpoint, 'canvas.read', [WORKSPACE_ID]);
      const peerNote = {
        id: 'peer-note-1',
        type: 'text',
        title: 'Peer Synced Card',
        x: 760,
        y: 80,
        width: 260,
        height: 160,
        data: { content: 'Live node created on peer device', textColor: '#111827', backgroundColor: '#ffffff' },
      };
      await commitNodes([makeAgentNode('collab-pty-1'), peerNote], current.revision);
      await Promise.all([
        waitForText(pageA, 'Live node created on peer device'),
        waitForText(pageB, 'Live node created on peer device'),
      ]);
      console.log('PASS [canvas]: Peer canvas node commit synced live to Client A & Client B without reload');
    }

    if (suite === 'all' || suite === 'chat') {
      await Promise.all([
        waitForText(pageA, 'Collab Verify'),
        waitForText(pageB, 'Collab Verify'),
      ]);
      await Promise.all([
        pageA.keyboard.press('Control+Shift+A'),
        pageB.keyboard.press('Control+Shift+A'),
      ]);
      await Promise.all([
        waitForText(pageA, 'Initial workspace prompt'),
        waitForText(pageB, 'Initial workspace prompt'),
        waitForText(pageH5, 'Initial H5 global prompt'),
      ]);

      // Seed two follow-ups for the same workspace conversation: the second must supersede the first,
      // and peer-mac-client claiming the chat-room lease must cancel the remaining pending follow-up
      // so no stale "自动回访" item piles into the shared chat-room queue.
      const fu1 = await postJson(endpoint, '/v1/triggers', {
        kind: 'followup',
        title: 'Check H5 build',
        prompt: 'Check H5 build',
        workspaceId: WORKSPACE_ID,
        sessionId: CONVERSATION_ID,
        delayMinutes: 5,
      });
      const fu2 = await postJson(endpoint, '/v1/triggers', {
        kind: 'followup',
        title: 'Confirm MR deploy',
        prompt: 'Confirm MR deploy',
        workspaceId: WORKSPACE_ID,
        sessionId: CONVERSATION_ID,
        delayMinutes: 5,
      });
      const triggersBeforeClaim = await (
        await fetch(`${endpoint}/v1/triggers`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).json();
      const beforeIds = (triggersBeforeClaim.triggers || []).map((t) => t.id);
      if (beforeIds.includes(fu1.trigger.id) || !beforeIds.includes(fu2.trigger.id)) {
        throw new Error(`Expected follow-up deduplication (${fu1.trigger.id} -> ${fu2.trigger.id}), got ${JSON.stringify(beforeIds)}`);
      }

      // Workspace chat-room streaming sync across PC Web A & PC Web B.
      const wsClaim = await postJson(endpoint, '/v1/chat-room/claim', {
        workspaceId: WORKSPACE_ID,
        conversationId: CONVERSATION_ID,
        clientId: 'peer-mac-client',
        senderName: 'Peer Mac',
      });
      await new Promise((r) => setTimeout(r, 80));
      const triggersAfterClaim = await (
        await fetch(`${endpoint}/v1/triggers`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      ).json();
      const afterIds = (triggersAfterClaim.triggers || []).map((t) => t.id);
      if (afterIds.includes(fu2.trigger.id)) {
        throw new Error(`Expected peer chat-room claim to cancel pending follow-up ${fu2.trigger.id}, still present in ${JSON.stringify(afterIds)}`);
      }
      await postJson(endpoint, '/v1/chat-room/stream', {
        workspaceId: WORKSPACE_ID,
        conversationId: CONVERSATION_ID,
        clientId: 'peer-mac-client',
        senderName: 'Peer Mac',
        leaseEpoch: wsClaim.leaseEpoch,
        text: 'Workspace streaming reply synced live',
        contentBlocks: [
          { type: 'thinking', text: 'Reviewing shared workspace' },
          { type: 'text', text: 'Workspace streaming reply synced live' },
        ],
      });
      await Promise.all([
        waitForText(pageA, 'Workspace streaming reply synced live'),
        waitForText(pageB, 'Workspace streaming reply synced live'),
      ]);
      for (const [label, page] of [['Client A', pageA], ['Client B', pageB]]) {
        const bodyText = await page.evaluate(() => document.body.innerText || '');
        if (bodyText.includes('自动回访') || bodyText.includes('[Follow-up Event]')) {
          throw new Error(`Unexpected stale follow-up item visible in ${label} UI during multi-client sync.`);
        }
      }
      await postJson(endpoint, '/v1/chat-room/release', {
        workspaceId: WORKSPACE_ID,
        conversationId: CONVERSATION_ID,
        clientId: 'peer-mac-client',
        leaseEpoch: wsClaim.leaseEpoch,
      });
      // Simulate sender storage commit landing 250ms AFTER release (the exact commit-lag race).
      await new Promise((r) => setTimeout(r, 250));
      const existingWsConv = await rpc(endpoint, 'conversations.read', [WORKSPACE_ID, CONVERSATION_ID]);
      await rpc(endpoint, 'conversations.commit', [
        {
          scopeId: WORKSPACE_ID,
          sessionId: CONVERSATION_ID,
          expectedRevision: existingWsConv.revision,
          expectedGeneration: existingWsConv.generation,
          metadata: { ...existingWsConv.metadata, updatedAt: Date.now(), messageCount: 2 },
          appendMessages: [
            {
              id: 'msg-peer-committed-1',
              role: 'assistant',
              content: 'Workspace final committed reply after release',
              timestamp: Date.now(),
            },
          ],
        },
      ]);
      await Promise.all([
        waitForText(pageA, 'Workspace final committed reply after release'),
        waitForText(pageB, 'Workspace final committed reply after release'),
      ]);

      // Global chat-room streaming sync on Mobile H5.
      const h5Claim = await postJson(endpoint, '/v1/chat-room/claim', {
        workspaceId: '__global_chat__',
        conversationId: 'conv-global-verify',
        clientId: 'peer-mac-client',
        senderName: 'Peer Mac',
      });
      await postJson(endpoint, '/v1/chat-room/stream', {
        workspaceId: '__global_chat__',
        conversationId: 'conv-global-verify',
        clientId: 'peer-mac-client',
        senderName: 'Peer Mac',
        leaseEpoch: h5Claim.leaseEpoch,
        text: 'H5 global streaming reply synced live',
        contentBlocks: [
          { type: 'thinking', text: 'Checking mobile stream' },
          { type: 'text', text: 'H5 global streaming reply synced live' },
        ],
      });
      await waitForText(pageH5, 'H5 global streaming reply synced live');
      await postJson(endpoint, '/v1/chat-room/release', {
        workspaceId: '__global_chat__',
        conversationId: 'conv-global-verify',
        clientId: 'peer-mac-client',
        leaseEpoch: h5Claim.leaseEpoch,
      });
      console.log('PASS [chat]: Peer chat-room streaming contentBlocks + delayed post-release commit synced live to PC Web A/B & Mobile H5');
    }

    if (suite === 'all' || suite === 'pty') {
      await Promise.all([
        pageA.waitForSelector('.xterm', { timeout: 20_000 }),
        pageB.waitForSelector('.xterm', { timeout: 20_000 }),
      ]);

      await pageB.click('.xterm');
      await pageB.keyboard.type('echo MULTI_BROWSER_SYNC_OK', { delay: 10 });
      await pageB.keyboard.press('Enter');

      const textA1 = await waitForText(pageA, 'MULTI_BROWSER_SYNC_OK');
      const textB1 = await waitForText(pageB, 'MULTI_BROWSER_SYNC_OK');
      if (textA1.includes('No conversation found') || textB1.includes('No conversation found')) {
        throw new Error('Unexpected --resume failure on live PTY');
      }
      console.log('PASS [pty 1/4]: Client B keyboard input synced live to Client A xterm DOM');

      await pageB.reload({ waitUntil: 'domcontentloaded' });
      await pageB.waitForSelector('.xterm', { timeout: 20_000 });
      const textB2 = await waitForText(pageB, 'MULTI_BROWSER_SYNC_OK');
      const textA2 = await pageA.evaluate(() => document.body.innerText || '');
      if (textA2.includes('SIGHUP') || textA2.includes('Exited') || textB2.includes('Resume previous session')) {
        throw new Error('Reloading Client B killed PTY or dropped to Resume screen');
      }
      console.log('PASS [pty 2/4]: Reloading Client B kept PTY alive (no SIGHUP) and replayed scrollback');

      await pageA.reload({ waitUntil: 'domcontentloaded' });
      await pageA.waitForSelector('.xterm', { timeout: 20_000 });
      const textA3 = await waitForText(pageA, 'MULTI_BROWSER_SYNC_OK');
      const textB3 = await pageB.evaluate(() => document.body.innerText || '');
      if (textB3.includes('SIGHUP') || textB3.includes('Exited') || textA3.includes('Resume previous session')) {
        throw new Error('Reloading Client A killed PTY or dropped to Resume screen');
      }
      console.log('PASS [pty 3/4]: Reloading Client A kept PTY alive (no SIGHUP) and replayed scrollback');

      await postJson(endpoint, '/v1/pty/spawn', {
        id: 'collab-pty-2',
        workspaceId: WORKSPACE_ID,
        cols: 80,
        rows: 24,
        cwd: projectDir,
      });
      await postJson(endpoint, '/v1/pty/collab-pty-2/write', {
        data: 'echo PEER_NEW_SESSION_REBIND_789\n',
      });
      const current = await rpc(endpoint, 'canvas.read', [WORKSPACE_ID]);
      await commitNodes([makeAgentNode('collab-pty-2')], current.revision);
      await waitForText(pageA, 'PEER_NEW_SESSION_REBIND_789');
      console.log('PASS [pty 4/4]: Client A auto-rebound to new peer sessionId without page reload');
    }

    console.log(`\nALL COLLAB SUITES PASSED (${suite})`);
  } finally {
    if (browser) await browser.close();
    daemon.kill('SIGTERM');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
