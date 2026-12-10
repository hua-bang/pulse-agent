import type { ModelMessage } from 'ai';
import {
  buildWorkerRoutingPromptGuidance,
  sharedStructuredWorkerManager,
} from '@pulse-coder/canvas-agent-tools';

import { buildEngineStreamCallbacks } from '../run/engine-stream-callbacks';
import type { AgentRuntime, TurnSegmentRequest, TurnSegmentResult } from './types';
import type { MCPAppsManager } from 'pulse-coder-engine/built-in';
import { resolveMcpApp } from '../mcp-apps/mcp-app-runtime';

const CANVAS_AGENT_MAX_STEPS = 200;

function extractLatestUserText(messages: readonly ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('\n');
    }
  }
  return '';
}

/**
 * The built-in backend: one `engine.run` per segment against the shared
 * model history, with canvas tools, native clarifications, and compaction
 * write-back through `replaceMessages`.
 */
export const engineTurnBackend: AgentRuntime = {
  id: 'engine',
  capabilities: {
    nativeCanvasTools: true,
    clarifications: 'native',
    historyFidelity: 'full',
    sessionResume: 'host',
    steering: 'none',
    compaction: 'native',
  },
  async runSegment(request: TurnSegmentRequest): Promise<TurnSegmentResult> {
    const mcpApps = request.engine.getService?.<MCPAppsManager>('mcp:__apps__');
    const model = request.configuredModel ?? request.modelConfig.model;
    const sessionWorkers = request.chatSessionId
      ? sharedStructuredWorkerManager.listSnapshots({ sessionId: request.chatSessionId })
      : [];
    const workerRoutingGuidance = buildWorkerRoutingPromptGuidance(
      extractLatestUserText(request.context.messages),
      sessionWorkers,
    );
    const effectiveSystemPrompt = `${request.systemPrompt}\n\n${workerRoutingGuidance}`;
    const resultText = await request.engine.run(request.context, {
      provider: request.modelConfig.provider,
      model,
      modelType: request.modelConfig.modelType,
      contextWindowTokens: request.modelConfig.contextWindowTokens,
      promptCacheKey: `${request.modelConfig.providerId ?? request.modelConfig.providerType}:${model}:${request.chatSessionId}`,
      systemPrompt: effectiveSystemPrompt,
      maxSteps: CANVAS_AGENT_MAX_STEPS,
      errorMode: 'throw',
      abortSignal: request.abortSignal,
      runContext: {
        executionMode: request.executionMode,
        runId: request.observabilityRunId,
        sessionId: request.chatSessionId,
        runtimeId: 'engine',
      },
      onClarificationRequest: request.onClarificationRequest,
      ...buildEngineStreamCallbacks(
        request,
        request.debugTrace,
        (name, toolCallId) => resolveMcpApp(mcpApps, name, toolCallId),
      ),
      onCompactionStart: () => request.onCompaction?.('start'),
      onResponse: (messages: ModelMessage[]) => {
        request.recordResponseMessages(messages);
      },
      onCompacted: (messages: ModelMessage[]) => {
        // replaceMessages rewrites the live history array in place. Do not
        // reassign context.messages: later step appends go to that array, and
        // a detached copy hides new tool results from the loop.
        request.replaceMessages(messages);
        request.onCompaction?.('end');
      },
    });
    return { resultText };
  },
};
