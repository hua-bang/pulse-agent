import type { useConversationRuntimeStream } from '../../runtime/useConversationRuntimeStream';

type Stream = ReturnType<typeof useConversationRuntimeStream>;

/** Keep the full-page and drawer controls on the same stop and recovery path. */
export function queueControls(queue: Stream['runQueue'] | undefined, abort: Stream['abort']) {
  return {
    queuedInputs: queue?.queuedInputs,
    steeringInputId: queue?.steeringInputId,
    onSteerQueued: queue?.steerQueuedInput,
    onRemoveQueued: queue?.removeQueuedInput,
    onAbort: queue?.stopOrCheck ?? abort,
  };
}
