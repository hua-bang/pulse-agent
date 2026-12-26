export interface WebPtySseStreamOptions {
  url: string;
  token: string;
  signal: AbortSignal;
  onData: (data: string, offset?: number) => void;
  onExit: (exitCode: number) => void;
  onComplete: (sawExit: boolean) => void;
}

/**
 * Read a daemon `/v1/pty/:id/stream` SSE response, parse `data`/`exit` events,
 * and notify `onComplete` when the stream ends or aborts.
 */
export async function runWebPtySseStream({
  url,
  token,
  signal,
  onData,
  onExit,
  onComplete,
}: WebPtySseStreamOptions): Promise<void> {
  let sawExit = false;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
      signal,
    });
    if (!res.ok || !res.body) {
      if (res.status === 404) {
        sawExit = true;
        onExit(0);
      }
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as {
                data?: string;
                offset?: number;
                exitCode?: number;
              };
              if (eventName === 'data' && typeof parsed.data === 'string') {
                onData(parsed.data, parsed.offset);
              } else if (eventName === 'exit') {
                sawExit = true;
                onExit(typeof parsed.exitCode === 'number' ? parsed.exitCode : 0);
              }
            } catch {
              // Ignore malformed SSE frames.
            }
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch {
    // Ignore aborted or dropped streams.
  } finally {
    onComplete(sawExit);
  }
}
