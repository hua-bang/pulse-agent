import { resolveRemoteWorkspaceTarget } from './client';

export type RemoteBuiltinToolResult =
  | { handled: false }
  | { handled: true; result: unknown };

export async function tryExecuteRemoteBuiltinTool(
  workspaceId: string,
  tool: string,
  input: Record<string, unknown>,
  abortSignal?: AbortSignal,
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void,
): Promise<RemoteBuiltinToolResult> {
  const target = await resolveRemoteWorkspaceTarget(workspaceId, 'runtime');
  if (!target) {
    return { handled: false };
  }

  const wantsStream = Boolean(onOutput) && tool === 'bash';
  const res = await fetch(`${target.endpoint}/v1/tools/exec`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
      ...(wantsStream ? { Accept: 'text/event-stream' } : {}),
    },
    body: JSON.stringify({ tool, input, cwd: target.cwd }),
    signal: abortSignal,
  });

  if (res.status === 404) {
    throw new Error(
      'Remote VPS daemon does not support /v1/tools/exec yet. Reconnect or upgrade the VPS daemon in Workspace Settings.',
    );
  }

  const contentType = res.headers.get('content-type') ?? '';
  if (wantsStream && res.ok && res.body && contentType.includes('text/event-stream')) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finalResult: unknown;
    let hasResult = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (dataLine) {
          const parsed = JSON.parse(dataLine) as {
            stream?: 'stdout' | 'stderr';
            text?: string;
            result?: unknown;
            error?: string;
          };
          if (eventName === 'chunk' && typeof parsed.text === 'string') {
            onOutput?.(parsed.text, parsed.stream === 'stderr' ? 'stderr' : 'stdout');
          } else if (eventName === 'error') {
            throw new Error(parsed.error || `Remote tool ${tool} failed`);
          } else if (eventName === 'result') {
            finalResult = parsed.result;
            hasResult = true;
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    if (!hasResult) {
      throw new Error(`Remote tool ${tool} stream ended without a result`);
    }
    return { handled: true, result: finalResult };
  }

  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: unknown;
    error?: string;
    message?: string;
  };

  if (!res.ok || body.ok === false) {
    throw new Error(body.error || body.message || `Remote tool ${tool} failed (HTTP ${res.status})`);
  }

  return { handled: true, result: body.result };
}

export type RemoteWorkerToolName = 'worker_dispatch' | 'worker_send' | 'worker_read_output';

export type RemoteWorkerToolResult =
  | { handled: false }
  | { handled: true; result: string };

export async function tryExecuteRemoteWorkerTool(
  workspaceId: string,
  tool: RemoteWorkerToolName,
  input: Record<string, unknown>,
  context?: { sessionId?: string; batchId?: string },
): Promise<RemoteWorkerToolResult> {
  if (!workspaceId) return { handled: false };
  const target = await resolveRemoteWorkspaceTarget(workspaceId, 'runtime');
  if (!target) return { handled: false };

  let res: Response;
  try {
    res = await fetch(`${target.endpoint}/v1/tools/exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool,
        input,
        cwd: target.cwd,
        workspaceId: target.remoteWorkspaceId,
        ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
        ...(context?.batchId ? { batchId: context.batchId } : {}),
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      handled: true,
      result: JSON.stringify({ ok: false, error: `Remote ${tool} failed: ${message}` }),
    };
  }

  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: unknown;
    error?: string;
    message?: string;
  };

  if (!res.ok || body.ok === false) {
    const errMsg = body.error || body.message || `Remote ${tool} failed (HTTP ${res.status})`;
    if (res.status === 400 && errMsg.includes(`unsupported tool: ${tool}`)) {
      return {
        handled: true,
        result: JSON.stringify({
          ok: false,
          error: `Remote host daemon does not support ${tool} yet. Update the host Pulse Canvas / vps-daemon and reconnect.`,
        }),
      };
    }
    return { handled: true, result: JSON.stringify({ ok: false, error: errMsg }) };
  }

  let serialized =
    typeof body.result === 'string' ? body.result : JSON.stringify(body.result ?? { ok: true });
  if (tool === 'worker_dispatch' && target.remoteWorkspaceId !== workspaceId) {
    try {
      const parsed = JSON.parse(serialized) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ok === true) {
        parsed.workspaceId = workspaceId;
        serialized = JSON.stringify(parsed);
      }
    } catch {
      // Keep raw response if not a JSON object.
    }
  }
  return { handled: true, result: serialized };
}

