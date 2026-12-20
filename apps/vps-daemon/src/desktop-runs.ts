import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentRunSnapshot } from './agent-runs.js';
import { readJsonBody, sendJson, writeSseFrame } from './auth.js';
import type { ChatRoomHub } from './chat-room.js';
import { isSafeWorkspaceId, scopeClientId, type AuthPrincipal } from './shares.js';

type DesktopCommand = { kind: 'abort' } | { kind: 'clarify'; requestId: string; answer: string };

type DesktopUpdate = Pick<AgentRunSnapshot, 'workspaceId' | 'sessionId' | 'runId' | 'clientId'>
  & Partial<Pick<AgentRunSnapshot, 'text' | 'prompt' | 'tools' | 'contentBlocks' | 'pendingClarification'>>
  & {
    action: 'update' | 'finish' | 'ack';
    leaseEpoch: number;
    commandId?: string;
    accepted?: boolean;
    stopped?: boolean;
    error?: string;
  };

interface Mirror {
  snapshot: AgentRunSnapshot;
  leaseEpoch: number;
  expiry: ReturnType<typeof setTimeout>;
  subscribers: Set<ServerResponse>;
  pending?: {
    command: DesktopCommand & { id: string };
    delivered: boolean;
    settle: (accepted: boolean) => void;
  };
}

export function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function frame(snapshot: AgentRunSnapshot): string {
  return `id: ${snapshot.seq}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

/** Desktop owns execution and persistence. Keep only its latest snapshot and one unacknowledged command. */
export class DesktopRuns {
  private readonly mirrors = new Map<string, Mirror>();

  constructor(private readonly rooms: ChatRoomHub) {}

  private ownsLease(mirror: Mirror): boolean {
    const { workspaceId, sessionId, clientId, runId } = mirror.snapshot;
    const active = this.rooms.getState(workspaceId, sessionId).activeTurn;
    return !!active && !active.runId && active.clientId === clientId && active.leaseEpoch === mirror.leaseEpoch
      && (!active.desktopRunId || active.desktopRunId === runId);
  }

  snapshot(runId: string): AgentRunSnapshot | null {
    const mirror = this.mirrors.get(runId);
    if (!mirror) return null;
    if (mirror.snapshot.status === 'running' && !this.ownsLease(mirror)) this.finish(mirror, true, 'Desktop lease expired.');
    return mirror.snapshot;
  }

  activeSessions(workspaceId?: string): AgentRunSnapshot[] {
    const active: AgentRunSnapshot[] = [];
    for (const { snapshot } of this.mirrors.values()) {
      if ((!workspaceId || snapshot.workspaceId === workspaceId) && this.snapshot(snapshot.runId)?.status === 'running') active.push(snapshot);
    }
    return active;
  }

  async handle(req: IncomingMessage, res: ServerResponse, principal: AuthPrincipal): Promise<void> {
    if (principal.kind !== 'admin' || !isLoopback(req)) {
      sendJson(res, 403, { ok: false, error: 'Desktop registration requires local admin.' });
      return;
    }
    let body: DesktopUpdate;
    try {
      body = await readJsonBody<DesktopUpdate>(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid desktop update.' });
      return;
    }
    if (!body || !isSafeWorkspaceId(body.workspaceId) || typeof body.sessionId !== 'string' || !body.sessionId.trim()
      || typeof body.clientId !== 'string' || !body.clientId.trim() || !Number.isSafeInteger(body.leaseEpoch)
      || typeof body.runId !== 'string' || !/^desktop-[\w-]{1,92}$/.test(body.runId)
      || !['update', 'finish', 'ack'].includes(body.action)
      || (body.prompt !== undefined && typeof body.prompt !== 'string')
      || (body.pendingClarification != null && (typeof body.pendingClarification.id !== 'string'
        || typeof body.pendingClarification.question !== 'string'))
      || (body.tools !== undefined && !Array.isArray(body.tools))
      || (body.contentBlocks !== undefined && !Array.isArray(body.contentBlocks))) {
      sendJson(res, 400, { ok: false, error: 'Invalid desktop update.' });
      return;
    }
    const { workspaceId, sessionId, runId, leaseEpoch } = body;
    const clientId = scopeClientId(principal, body.clientId);
    const turn = this.rooms.getState(workspaceId, sessionId).activeTurn;
    let mirror = this.mirrors.get(runId);
    if (!turn || turn.runId || turn.clientId !== clientId || turn.leaseEpoch !== leaseEpoch
      || (turn.desktopRunId && turn.desktopRunId !== runId)
      || (mirror && (mirror.snapshot.status !== 'running' || mirror.snapshot.workspaceId !== workspaceId
        || mirror.snapshot.sessionId !== sessionId || mirror.snapshot.clientId !== clientId || mirror.leaseEpoch !== leaseEpoch))
      || (!mirror && body.action !== 'update')) {
      sendJson(res, 409, { ok: false, code: 'stale_lease' });
      return;
    }
    if (!mirror) {
      const expiry = setTimeout(() => this.finish(mirror!, true, 'Desktop disconnected.'), 20_000);
      expiry.unref();
      mirror = {
        leaseEpoch,
        expiry,
        subscribers: new Set(),
        snapshot: {
          workspaceId, sessionId, clientId, runId, senderName: turn.senderName, prompt: body.prompt ?? turn.prompt ?? '',
          startedAt: turn.startedAt, createdAt: turn.startedAt, status: 'running', seq: 0, text: '', tools: [],
          contentBlocks: [], pendingClarification: null,
        },
      };
      this.mirrors.set(runId, mirror);
      this.rooms.bindDesktopRun(workspaceId, sessionId, runId, leaseEpoch);
    }
    if (body.action === 'ack') {
      const pending = mirror.pending;
      if (!pending?.delivered || pending.command.id !== body.commandId) {
        sendJson(res, 409, { ok: false, code: 'stale_command' });
        return;
      }
      if (body.accepted === true && pending.command.kind === 'clarify'
        && mirror.snapshot.pendingClarification?.id === pending.command.requestId) {
        mirror.snapshot.pendingClarification = null;
        this.publish(mirror);
      }
      pending.settle(body.accepted === true);
      sendJson(res, 200, { ok: true });
      return;
    }
    mirror.expiry.refresh();
    const snapshot = mirror.snapshot;
    if (typeof body.text === 'string') snapshot.text = body.text;
    if (body.tools) snapshot.tools = body.tools;
    if (body.contentBlocks) snapshot.contentBlocks = body.contentBlocks;
    if (body.pendingClarification !== undefined) snapshot.pendingClarification = body.pendingClarification;
    if (body.action === 'finish') {
      this.finish(mirror, body.stopped === true, body.error);
    } else if (!snapshot.seq || body.text !== undefined || body.tools || body.contentBlocks || body.pendingClarification !== undefined) {
      this.publish(mirror);
    }
    const pending = mirror.pending;
    if (pending && !pending.delivered) {
      if (pending.command.kind === 'clarify' && pending.command.requestId !== snapshot.pendingClarification?.id) {
        pending.settle(false);
      } else {
        pending.delivered = true;
        sendJson(res, 200, { ok: true, command: pending.command });
        return;
      }
    }
    sendJson(res, 200, { ok: true });
  }

  command(runId: string, command: DesktopCommand): Promise<boolean> {
    const mirror = this.mirrors.get(runId);
    if (!mirror || mirror.pending || this.snapshot(runId)?.status !== 'running'
      || (command.kind === 'clarify' && mirror.snapshot.pendingClarification?.id !== command.requestId)) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => mirror.pending?.settle(false), 10_000);
      timer.unref();
      mirror.pending = {
        command: { ...command, id: randomUUID() },
        delivered: false,
        settle: (accepted) => {
          clearTimeout(timer);
          mirror.pending = undefined;
          resolve(accepted);
        },
      };
    });
  }

  subscribe(_req: IncomingMessage, res: ServerResponse, runId: string, after: number): void {
    const mirror = this.mirrors.get(runId)!;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    const snapshot = mirror.snapshot;
    if (snapshot.seq > after || snapshot.complete) res.write(frame(snapshot));
    else res.write(': connected\n\n');
    if (snapshot.complete) {
      res.end();
      return;
    }
    mirror.subscribers.add(res);
    const heartbeat = setInterval(() => writeSseFrame(res, ': ping\n\n'), 15_000);
    heartbeat.unref();
    res.on('close', () => {
      clearInterval(heartbeat);
      mirror.subscribers.delete(res);
    });
  }

  private publish(mirror: Mirror): void {
    mirror.snapshot.seq++;
    if (!mirror.subscribers.size) return;
    const data = frame(mirror.snapshot);
    for (const res of mirror.subscribers) {
      if (!writeSseFrame(res, data)) mirror.subscribers.delete(res);
    }
  }

  private finish(mirror: Mirror, stopped: boolean, error?: string): void {
    const { snapshot } = mirror;
    if (snapshot.status === 'done') return;
    clearTimeout(mirror.expiry);
    mirror.pending?.settle(false);
    snapshot.status = 'done';
    snapshot.pendingClarification = null;
    snapshot.complete = { runId: snapshot.runId, ok: !error, stopped, error, response: snapshot.text };
    this.publish(mirror);
    for (const res of mirror.subscribers) res.end();
    mirror.subscribers.clear();
    mirror.expiry = setTimeout(() => this.mirrors.delete(snapshot.runId), 60_000);
    mirror.expiry.unref();
  }

  release(workspaceId: string, sessionId: string): void {
    for (const mirror of this.mirrors.values()) {
      if (mirror.snapshot.workspaceId === workspaceId && mirror.snapshot.sessionId === sessionId) {
        this.finish(mirror, true, 'Desktop lease released.');
      }
    }
  }

  close(): void {
    for (const mirror of this.mirrors.values()) {
      this.finish(mirror, true, 'Daemon stopped.');
      clearTimeout(mirror.expiry);
    }
    this.mirrors.clear();
  }
}
