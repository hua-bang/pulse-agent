import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PulseStorage, WorkspaceBundle, WorkspaceBundleImport } from '@pulse-coder/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { getRemoteWorkspaceConfig, saveRemoteWorkspaceConfig } from '../config';
import { saveStoredSshDevice } from './index';
import {
  pullWorkspaceFromOwnedDevice,
  pushWorkspaceToOwnedDevice,
  rewriteFilePathsInValue,
} from './transfer';

interface StubDaemon {
  url: string;
  token: string;
  remoteDataDir: string;
  uploadedFiles: Map<string, Buffer>;
  importedBundles: WorkspaceBundleImport[];
  manifestCommits: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startStubDaemon(options: {
  token: string;
  remoteDataDir: string;
  existingCanvasIds?: string[];
  remoteBundle?: WorkspaceBundle | null;
  remoteFiles?: Record<string, Buffer>;
  supportFileList?: boolean;
}): Promise<StubDaemon> {
  const uploadedFiles = new Map<string, Buffer>();
  const importedBundles: WorkspaceBundleImport[] = [];
  const manifestCommits: Array<Record<string, unknown>> = [];
  const existingIds = options.existingCanvasIds ?? [];
  const remoteFiles = options.remoteFiles ?? {};
  const supportFileList = options.supportFileList !== false;

  const server: Server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${options.token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, message: 'unauthorized' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'GET' && url.pathname === '/v1/meta') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generation: 'gen-remote', version: '0.2.0', capabilities: [] }));
      return;
    }

    if (url.pathname === '/v1/files' && req.method === 'GET' && url.searchParams.get('list') === '1') {
      if (!supportFileList) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'invalid_argument', message: 'Invalid remote file URI' }));
        return;
      }
      const wsId = url.searchParams.get('workspaceId') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          workspaceDir: join(options.remoteDataDir, wsId),
          files: Object.keys(remoteFiles).sort(),
        }),
      );
      return;
    }

    if (url.pathname === '/v1/files' && req.method === 'GET') {
      const uri = url.searchParams.get('uri') ?? '';
      const rel = uri.replace(/^pulse-remote:\/\/\/[^/]+\//, '');
      const buf = remoteFiles[rel];
      if (!buf) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'not_found', message: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, uri, version: 'sha256:abc', base64: buf.toString('base64') }));
      return;
    }

    if (url.pathname === '/v1/files' && req.method === 'PUT') {
      const uri = url.searchParams.get('uri') ?? '';
      const body = JSON.parse(rawBody) as { base64: string };
      uploadedFiles.set(uri, Buffer.from(body.base64, 'base64'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, uri, version: 'sha256:new' }));
      return;
    }

    if (url.pathname === '/v1/storage/rpc' && req.method === 'POST') {
      const { method, args } = JSON.parse(rawBody) as { method: string; args: unknown[] };
      let result: unknown = null;
      if (method === 'canvas.list') {
        result = {
          items: existingIds.map((workspaceId) => ({
            generation: 'gen-remote',
            workspaceId,
            revision: 1,
            metadata: {},
            nodes: [],
            placements: [],
            edges: [],
          })),
          nextCursor: null,
        };
      } else if (method === 'canvas.read' && args[0] === '__workspaces__') {
        result = {
          generation: 'gen-remote',
          workspaceId: '__workspaces__',
          revision: 3,
          metadata: { version: 2, workspaces: [{ id: 'existing', name: 'Existing' }] },
          nodes: [],
          placements: [],
          edges: [],
        };
      } else if (method === 'canvas.commit' && (args[0] as { workspaceId?: string })?.workspaceId === '__workspaces__') {
        manifestCommits.push(args[0] as Record<string, unknown>);
        result = { revision: 4, generation: 'gen-remote', cursor: 'c4' };
      } else if (method === 'workspaces.importBundle') {
        importedBundles.push(args[0] as WorkspaceBundleImport);
        result = { revision: 1, generation: 'gen-remote', cursor: 'c1' };
      } else if (method === 'workspaces.readBundle') {
        result = options.remoteBundle ?? null;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    token: options.token,
    remoteDataDir: options.remoteDataDir,
    uploadedFiles,
    importedBundles,
    manifestCommits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('owned device single-workspace transfer', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('rewrites nested filePath values inside fromDir while leaving external paths untouched', () => {
    const input = {
      nodes: [
        { id: 'n1', data: { filePath: '/Users/alice/.pulse-coder/canvas/ws-1/notes/a.md' } },
        { id: 'n2', data: { filePath: '/Users/alice/projects/repo/README.md' } },
      ],
    };
    const out = rewriteFilePathsInValue(
      input,
      '/Users/alice/.pulse-coder/canvas/ws-1',
      '/home/vps/.pulse-coder/canvas/ws-1-2',
    );
    expect(out.nodes[0].data.filePath).toBe('/home/vps/.pulse-coder/canvas/ws-1-2/notes/a.md');
    expect(out.nodes[1].data.filePath).toBe('/Users/alice/projects/repo/README.md');
  });

  it('pushes a local workspace with files, rewrites paths, avoids ID collisions, and registers remote manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-transfer-push-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storeDir = join(root, 'local-store');
    const devicesPath = join(root, 'devices.json');
    const localWsDir = join(storeDir, 'ws-board');
    await mkdir(join(localWsDir, 'notes'), { recursive: true });
    await writeFile(join(localWsDir, 'notes', 'spec.md'), '# Spec', 'utf8');
    await writeFile(
      join(storeDir, '__workspaces__.json'),
      JSON.stringify({ workspaces: [{ id: 'ws-board', name: 'Architecture Board' }] }),
      'utf8',
    );

    const daemon = await startStubDaemon({
      token: 'push-tok',
      remoteDataDir: '/srv/pulse/canvas',
      existingCanvasIds: ['ws-board'],
    });
    cleanups.push(() => daemon.close());

    saveStoredSshDevice(
      {
        id: 'dev-vps',
        connectionKind: 'direct',
        label: 'Prod VPS',
        sshHost: '',
        remotePort: 4770,
        endpoint: daemon.url,
        token: daemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );

    const localBundle: WorkspaceBundle = {
      canvas: {
        generation: 'gen-local',
        workspaceId: 'ws-board',
        revision: 2,
        metadata: { viewport: { x: 0, y: 0, zoom: 1 } },
        nodes: [
          {
            id: 'node-1',
            type: 'file',
            filePath: join(localWsDir, 'notes', 'spec.md'),
          },
        ],
        placements: [],
        edges: [],
      },
      conversationState: {
        scope: { revision: 1, generation: 'gen-local' },
        sessions: [{ sessionId: 's1', revision: 1, generation: 'gen-local' }],
      },
      conversationScope: {
        generation: 'gen-local',
        scopeId: 'ws-board',
        revision: 1,
        currentSessionId: 's1',
      },
      conversations: [
        {
          generation: 'gen-local',
          scopeId: 'ws-board',
          sessionId: 's1',
          revision: 1,
          metadata: { title: 'Chat' },
          messages: [{ id: 'm1', role: 'user', content: 'hi' }],
        },
      ],
    };

    const localStorage = {
      workspaces: {
        readBundle: async (id: string) => (id === 'ws-board' ? localBundle : null),
      },
    } as unknown as PulseStorage;

    const res = await pushWorkspaceToOwnedDevice(
      { localWorkspaceId: 'ws-board', deviceId: 'dev-vps' },
      { localStorage, storeDir, devicesPath },
    );

    expect(res.ok).toBe(true);
    expect(res.remoteWorkspaceId).toBe('ws-board-2');
    expect(res.workspaceName).toBe('Architecture Board');
    expect(res.uploadedFiles).toBe(1);
    expect(res.conversationCount).toBe(1);
    expect(daemon.uploadedFiles.get('pulse-remote:///ws-board-2/notes/spec.md')?.toString('utf8')).toBe('# Spec');
    expect(daemon.importedBundles).toHaveLength(1);
    expect(daemon.importedBundles[0].canvas.workspaceId).toBe('ws-board-2');
    expect((daemon.importedBundles[0].canvas.nodes[0] as { filePath?: string }).filePath).toBe(
      '/srv/pulse/canvas/ws-board-2/notes/spec.md',
    );
    expect(daemon.manifestCommits).toHaveLength(1);
    const committedWorkspaces = (daemon.manifestCommits[0].metadata as { workspaces: Array<{ id: string; name: string }> }).workspaces;
    expect(committedWorkspaces.some((w) => w.id === 'ws-board-2' && w.name === 'Architecture Board')).toBe(true);
  });

  it('pulls a remote workspace to local storage with files, rewrites paths, and updates local manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-transfer-pull-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storeDir = join(root, 'local-store');
    const devicesPath = join(root, 'devices.json');
    await mkdir(storeDir, { recursive: true });
    await writeFile(
      join(storeDir, '__workspaces__.json'),
      JSON.stringify({ workspaces: [{ id: 'ws-remote', name: 'Existing Local' }] }),
      'utf8',
    );

    const remoteDataDir = '/Users/studio/.pulse-coder/canvas';
    const remoteBundle: WorkspaceBundle = {
      canvas: {
        generation: 'gen-remote',
        workspaceId: 'ws-remote',
        revision: 5,
        metadata: {},
        nodes: [
          {
            id: 'note-1',
            type: 'file',
            filePath: `${remoteDataDir}/ws-remote/notes/memo.md`,
          },
        ],
        placements: [],
        edges: [],
      },
      conversationState: {
        scope: { revision: 1, generation: 'gen-remote' },
        sessions: [],
      },
      conversationScope: {
        generation: 'gen-remote',
        scopeId: 'ws-remote',
        revision: 1,
        currentSessionId: null,
      },
      conversations: [],
    };

    const daemon = await startStubDaemon({
      token: 'pull-tok',
      remoteDataDir,
      remoteBundle,
      remoteFiles: {
        'notes/memo.md': Buffer.from('# Remote Memo', 'utf8'),
        'images/pic.png': Buffer.from([137, 80, 78, 71]),
      },
    });
    cleanups.push(() => daemon.close());

    saveStoredSshDevice(
      {
        id: 'studio-mac',
        connectionKind: 'direct',
        label: 'Studio Mac',
        sshHost: '',
        remotePort: 4770,
        endpoint: daemon.url,
        token: daemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );

    const localImports: WorkspaceBundleImport[] = [];
    const localStorage = {
      workspaces: {
        importBundle: async (input: WorkspaceBundleImport) => {
          localImports.push(input);
          return { revision: 1, generation: 'gen-local', cursor: 'l1' };
        },
      },
    } as unknown as PulseStorage;

    const res = await pullWorkspaceFromOwnedDevice(
      { deviceId: 'studio-mac', remoteWorkspaceId: 'ws-remote', name: 'Studio Board' },
      { localStorage, storeDir, devicesPath },
    );

    expect(res.ok).toBe(true);
    expect(res.localWorkspaceId).toBe('ws-remote-studio-mac');
    expect(res.downloadedFiles).toBe(2);
    expect(localImports).toHaveLength(1);
    const expectedLocalNote = join(storeDir, 'ws-remote-studio-mac', 'notes', 'memo.md');
    expect((localImports[0].canvas.nodes[0] as { filePath?: string }).filePath).toBe(expectedLocalNote);
    expect(await readFile(expectedLocalNote, 'utf8')).toBe('# Remote Memo');

    const manifest = JSON.parse(await readFile(join(storeDir, '__workspaces__.json'), 'utf8')) as {
      workspaces: Array<{ id: string; name: string }>;
    };
    expect(manifest.workspaces.some((w) => w.id === 'ws-remote-studio-mac' && w.name === 'Studio Board')).toBe(true);
  });

  it('returns an upgrade hint when pulling a file-backed workspace from an older daemon without list=1', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-transfer-old-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storeDir = join(root, 'local-store');
    const devicesPath = join(root, 'devices.json');
    await mkdir(storeDir, { recursive: true });

    const remoteBundle: WorkspaceBundle = {
      canvas: {
        generation: 'gen-remote',
        workspaceId: 'ws-old',
        revision: 1,
        metadata: {},
        nodes: [{ id: 'n1', type: 'file', filePath: '/old/ws-old/notes/a.md' }],
        placements: [],
        edges: [],
      },
      conversationState: {
        scope: null,
        sessions: [],
      },
      conversationScope: null,
      conversations: [],
    };

    const daemon = await startStubDaemon({
      token: 'old-tok',
      remoteDataDir: '/old',
      remoteBundle,
      supportFileList: false,
    });
    cleanups.push(() => daemon.close());

    saveStoredSshDevice(
      {
        id: 'old-vps',
        connectionKind: 'direct',
        sshHost: '',
        remotePort: 4770,
        endpoint: daemon.url,
        token: daemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );

    const localStorage = {
      workspaces: {
        importBundle: async () => ({ revision: 1, generation: 'g', cursor: 'c' }),
      },
    } as unknown as PulseStorage;

    const res = await pullWorkspaceFromOwnedDevice(
      { deviceId: 'old-vps', remoteWorkspaceId: 'ws-old' },
      { localStorage, storeDir, devicesPath },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain('守护进程版本较旧');
  });

  it('pushes a workspace directly from remote VPS1 to remote Mac without touching local storage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-transfer-r2r-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storeDir = join(root, 'local-store');
    const devicesPath = join(root, 'devices.json');
    await mkdir(storeDir, { recursive: true });

    const vpsDataDir = '/srv/vps1/canvas';
    const vpsBundle: WorkspaceBundle = {
      canvas: {
        generation: 'gen-vps1',
        workspaceId: 'ws-ops',
        revision: 4,
        metadata: { viewport: { x: 10, y: 20, zoom: 1 } },
        nodes: [
          {
            id: 'n1',
            type: 'file',
            filePath: `${vpsDataDir}/ws-ops/notes/runbook.md`,
          },
        ],
        placements: [],
        edges: [],
      },
      conversationState: {
        scope: { revision: 1, generation: 'gen-vps1' },
        sessions: [{ sessionId: 's-vps', revision: 1, generation: 'gen-vps1' }],
      },
      conversationScope: {
        generation: 'gen-vps1',
        scopeId: 'ws-ops',
        revision: 1,
        currentSessionId: 's-vps',
      },
      conversations: [
        {
          generation: 'gen-vps1',
          scopeId: 'ws-ops',
          sessionId: 's-vps',
          revision: 1,
          metadata: { title: 'VPS Runbook Chat' },
          messages: [{ id: 'm1', role: 'user', content: 'deploy' }],
        },
      ],
    };

    const vpsDaemon = await startStubDaemon({
      token: 'vps1-tok',
      remoteDataDir: vpsDataDir,
      remoteBundle: vpsBundle,
      remoteFiles: {
        'notes/runbook.md': Buffer.from('# VPS1 Runbook', 'utf8'),
        'images/arch.png': Buffer.from([137, 80, 78, 71]),
      },
    });
    cleanups.push(() => vpsDaemon.close());

    const macDaemon = await startStubDaemon({
      token: 'mac-tok',
      remoteDataDir: '/Users/studio/.pulse-coder/canvas',
      existingCanvasIds: ['ws-existing'],
    });
    cleanups.push(() => macDaemon.close());

    saveStoredSshDevice(
      {
        id: 'vps-1',
        connectionKind: 'direct',
        label: 'VPS1',
        sshHost: '',
        remotePort: 4770,
        endpoint: vpsDaemon.url,
        token: vpsDaemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );
    saveStoredSshDevice(
      {
        id: 'remote-mac',
        connectionKind: 'direct',
        label: 'Remote Mac',
        sshHost: '',
        remotePort: 4770,
        endpoint: macDaemon.url,
        token: macDaemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );

    const res = await pushWorkspaceToOwnedDevice(
      {
        sourceDeviceId: 'vps-1',
        sourceWorkspaceId: 'ws-ops',
        deviceId: 'remote-mac',
        name: 'VPS1 Ops Canvas',
      },
      { localStorage: null, storeDir, devicesPath },
    );

    expect(res.ok).toBe(true);
    expect(res.deviceId).toBe('remote-mac');
    expect(res.remoteWorkspaceId).toBe('ws-ops');
    expect(res.workspaceName).toBe('VPS1 Ops Canvas');
    expect(res.uploadedFiles).toBe(2);
    expect(res.conversationCount).toBe(1);
    expect(macDaemon.uploadedFiles.get('pulse-remote:///ws-ops/notes/runbook.md')?.toString('utf8')).toBe(
      '# VPS1 Runbook',
    );
    expect(macDaemon.importedBundles).toHaveLength(1);
    expect((macDaemon.importedBundles[0].canvas.nodes[0] as { filePath?: string }).filePath).toBe(
      '/Users/studio/.pulse-coder/canvas/ws-ops/notes/runbook.md',
    );
    expect(macDaemon.manifestCommits).toHaveLength(1);
  });

  it('pushes a mounted sidebar VPS1 workspace to remote Mac and switches sidebar mount when switchMountToTarget is true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-transfer-switch-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storeDir = join(root, 'local-store');
    const devicesPath = join(root, 'devices.json');
    await mkdir(storeDir, { recursive: true });
    await writeFile(
      join(storeDir, '__workspaces__.json'),
      JSON.stringify({ workspaces: [{ id: 'ws-mounted-vps1', name: 'VPS1 Board' }] }),
      'utf8',
    );

    const vpsDataDir = '/srv/vps1/canvas';
    const vpsProjectDir = '/srv/vps1/projects/demo';
    const macProjectDir = '/Users/studio/code/demo';
    const vpsBundle: WorkspaceBundle = {
      canvas: {
        generation: 'gen-vps1',
        workspaceId: 'ws-real',
        revision: 2,
        metadata: {},
        nodes: [
          { id: 'n1', type: 'file', filePath: `${vpsDataDir}/ws-real/notes/a.md` },
          { id: 'n2', type: 'file', filePath: `${vpsProjectDir}/src/index.ts` },
          { id: 't1', type: 'terminal', cwd: vpsProjectDir },
          { id: 'a1', type: 'agent', cwd: `${vpsProjectDir}/packages/app` },
        ],
        placements: [],
        edges: [],
      },
      conversationState: { scope: null, sessions: [] },
      conversationScope: null,
      conversations: [],
    };
    const vpsDaemon = await startStubDaemon({
      token: 'vps1-tok',
      remoteDataDir: vpsDataDir,
      remoteBundle: vpsBundle,
      remoteFiles: { 'notes/a.md': Buffer.from('# From VPS1', 'utf8') },
    });
    cleanups.push(() => vpsDaemon.close());

    const macDaemon = await startStubDaemon({
      token: 'mac-tok',
      remoteDataDir: '/Users/studio/.pulse-coder/canvas',
    });
    cleanups.push(() => macDaemon.close());

    // Bind sidebar entry ws-mounted-vps1 to VPS1 with project cwd
    saveRemoteWorkspaceConfig(
      'ws-mounted-vps1',
      {
        kind: 'vps',
        endpoint: vpsDaemon.url,
        token: vpsDaemon.token,
        remoteWorkspaceId: 'ws-real',
        cwd: vpsProjectDir,
        storage: 'vps',
        runtime: 'vps',
      },
      storeDir,
    );

    saveStoredSshDevice(
      {
        id: 'remote-mac',
        connectionKind: 'direct',
        label: 'Remote Mac',
        sshHost: '',
        remotePort: 4770,
        endpoint: macDaemon.url,
        token: macDaemon.token,
        addedAt: Date.now(),
      },
      devicesPath,
    );

    const res = await pushWorkspaceToOwnedDevice(
      {
        localWorkspaceId: 'ws-mounted-vps1',
        deviceId: 'remote-mac',
        targetRootFolder: macProjectDir,
        switchMountToTarget: true,
      },
      { localStorage: null, storeDir, devicesPath },
    );

    expect(res.ok).toBe(true);
    expect(res.switchedMount).toBe(true);
    expect(res.remoteWorkspaceId).toBe('ws-real');
    expect(macDaemon.uploadedFiles.get('pulse-remote:///ws-real/notes/a.md')?.toString('utf8')).toBe(
      '# From VPS1',
    );
    const importedNodes = macDaemon.importedBundles[0].canvas.nodes as Array<{
      id: string;
      filePath?: string;
      cwd?: string;
    }>;
    expect(importedNodes.find((n) => n.id === 'n2')?.filePath).toBe(`${macProjectDir}/src/index.ts`);
    expect(importedNodes.find((n) => n.id === 't1')?.cwd).toBe(macProjectDir);
    expect(importedNodes.find((n) => n.id === 'a1')?.cwd).toBe(`${macProjectDir}/packages/app`);
    const committedWorkspaces = (
      macDaemon.manifestCommits[0].metadata as { workspaces: Array<{ id: string; rootFolder?: string }> }
    ).workspaces;
    expect(committedWorkspaces.find((w) => w.id === 'ws-real')?.rootFolder).toBe(macProjectDir);

    const updatedCfg = getRemoteWorkspaceConfig('ws-mounted-vps1', storeDir);
    expect(updatedCfg?.endpoint).toBe(macDaemon.url);
    expect(updatedCfg?.remoteWorkspaceId).toBe('ws-real');
    expect(updatedCfg?.cwd).toBe(macProjectDir);
  });
});


