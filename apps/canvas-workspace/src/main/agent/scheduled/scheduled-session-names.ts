/**
 * Display names for scheduled-task session stores, so their conversations
 * read as the task the user named rather than a sentinel store id.
 *
 * Scheduled owns execution and injects this read interface at the app root.
 */
import { getAgentScheduledPort } from './scheduled-port';

export async function scheduledTaskTitles(): Promise<Map<string, string>> {
  try {
    // Session lists only need titles. Waiting on the VPS mirror stalled the
    // chat menu for as long as an unreachable VPS took to time out.
    const tasks = await getAgentScheduledPort().listTasks({ localOnly: true });
    return new Map(tasks.map((task) => [task.id, task.title]));
  } catch {
    return new Map();
  }
}
