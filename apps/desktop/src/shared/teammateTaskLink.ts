/**
 * Roster facts for a teammate-opened task ("开了这个任务的伙伴现在在做什么").
 *
 * A link whose `route_key` starts with `created-by-session:<creatorSessionId>` was created by that
 * teammate while it was working in `<creatorSessionId>` (an ordinary task, not a chat lane). The
 * roster cannot take such a task as the teammate's current activity: the task keeps running while
 * the teammate is free. The task-to-teammate relation itself is still stored on the link (`bot_id`),
 * which is what attribution reads.
 */
export const TEAMMATE_TASK_LINK_PREFIX = 'created-by-session:';

/** The creator conversation a teammate task was opened from. */
export function teammateTaskLinkRouteKey(creatorSessionId: string): string {
  return `${TEAMMATE_TASK_LINK_PREFIX}${creatorSessionId}`;
}

export function teammateTaskCreatorSessionId(routeKey: string | null | undefined): string | null {
  if (!routeKey?.startsWith(TEAMMATE_TASK_LINK_PREFIX)) return null;
  const creator = routeKey.slice(TEAMMATE_TASK_LINK_PREFIX.length).trim();
  return creator || null;
}

/** True when the link belongs to a task the teammate opened, not to one of its own conversations. */
export function isTeammateTaskLink(role: string, routeKey: string | null | undefined): boolean {
  return role === 'delegation' && teammateTaskCreatorSessionId(routeKey) !== null;
}

/** The link's `role` and `route_key`, as every reader stores them (main IPC and the Node Host). */
export function isTeammateTaskRow(link: { role: string; routeKey: string | null }): boolean {
  return isTeammateTaskLink(link.role, link.routeKey);
}

/** SQL LIKE pattern for the same links, for projections that run inside the database. */
export const TEAMMATE_TASK_LINK_PREFIX_LIKE = `${TEAMMATE_TASK_LINK_PREFIX}%`;
