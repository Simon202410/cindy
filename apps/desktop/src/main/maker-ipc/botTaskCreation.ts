/**
 * "Opened by this teammate": the host records which teammate created a task with
 * send_to_session (task-responsibility.v1.json, `created`), resolves the teammate behind a
 * caller session, and links the task to that teammate in `bot_session_links` so the task runs
 * with the teammate's identity. The record feeds the sidebar mark, the teammate filter and the
 * roster links; it grants no access to the task.
 */
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botRuntimeSnapshots, botSessionLinks, sessions } from '../localDb/schema.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { broadcastBotLinkedProjectsChanged } from './botLinkedProjectStore.js';
import { broadcastBotRemoteResourceChanged } from './botRemoteResourceInvalidation.js';
import { setTaskResponsibility } from './botTaskResponsibility.js';
import { teammateTaskLinkRouteKey } from '../../shared/teammateTaskLink.js';
export { readBotResponsibilityScope } from './botTaskResponsibility.js';

type Failure = { ok: false; errorCode: string; message: string };
export type TeammateCallerResult = { ok: true; botId: string } | Failure;

/** The teammate whose lane on this computer is calling (its project links are managed from any of them). */
export async function resolveTeammateMainCaller(callerSessionId: string): Promise<TeammateCallerResult> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      sessionStatus: sessions.status,
      remoteHostId: sessions.remoteHostId,
      profileStatus: botProfiles.status,
      linkArchivedAt: botSessionLinks.archivedAt,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, callerSessionId), eq(sessions.source, 'bot')))
    .limit(1);
  if (!row) return { ok: false, errorCode: 'NOT_A_BOT_SESSION', message: '当前任务不属于任何伙伴' };
  if (row.sessionStatus !== 'active' || row.profileStatus !== 'active' || row.linkArchivedAt !== null) {
    return { ok: false, errorCode: 'BOT_SESSION_INACTIVE', message: '伙伴或它的主任务已停用' };
  }
  // Any lane of the teammate (its chat, a topic, a channel or group lane) is the teammate: whether a
  // change is allowed is the task's ordinary authorization, not which lane asked.
  if (row.remoteHostId) {
    // Stable code kept from the workbench era; older callers branch on it.
    return { ok: false, errorCode: 'REMOTE_WORKBENCH_UNAVAILABLE', message: '远端伙伴暂不支持项目关联' };
  }
  return { ok: true, botId: row.botId };
}

/** The facts that decide whether a freshly created task can carry a creator mark. */
async function readWorkbenchTarget(taskId: string): Promise<{
  status: string; botLinked: boolean; remoteHostId: string | null; orcaRole: string | null;
} | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      orcaRemoteLead: sessions.orcaRemoteLead,
    })
    .from(sessions)
    .where(eq(sessions.id, taskId))
    .limit(1);
  if (!row) return null;
  const [link] = await db
    .select({ id: botSessionLinks.id, role: botSessionLinks.role })
    .from(botSessionLinks)
    .where(and(eq(botSessionLinks.sessionId, taskId), isNull(botSessionLinks.archivedAt)))
    .limit(1);
  // A companion-led collaboration task (`role === 'collab'`, non-worker) is a desktop task
  // that belongs under its Leader companion's responsibility, unlike native bot chat lanes.
  // Remote Orca Workers hosted on this computer carry `orcaRemoteLead` and are workers, not leads.
  const isNativeBotLane = Boolean(link && link.role !== 'collab');
  return {
    status: row.status,
    botLinked: isNativeBotLane,
    remoteHostId: row.remoteHostId ?? null,
    orcaRole: row.orcaRole ?? (row.orcaRemoteLead ? 'worker' : null),
  };
}

/** Creation attribution is not a main-chat check: channel/group conversations can create tasks too. */
async function resolveBotTaskCreator(callerSessionId: string): Promise<string | null> {
  const [row] = await getDbClient().drizzle
    .select({ botId: botSessionLinks.botId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      eq(botSessionLinks.sessionId, callerSessionId),
      // A task the teammate opened is one of its lanes too: the work it hands on continues as the
      // same teammate, so it can open another task or fix this one.
      inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'delegation']),
      // Everything but its own conversations is already a desktop task; only those carry source 'bot'.
      or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'delegation')),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.status, 'active'),
      isNull(sessions.remoteHostId),
      eq(botProfiles.status, 'active'),
    ))
    .limit(1);
  return row?.botId ?? null;
}

/** Capture the creator before a generic create-mode handoff crosses async boundaries. */
export async function captureBotCreatedTaskResponsibility(callerSessionId?: string,
  options?: { remoteDeviceId: string },
) {
  if (!callerSessionId || isAppSessionBoundaryPending()) return null;
  const scope = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const botId = await resolveBotTaskCreator(callerSessionId);
  if (!botId) return null;
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
  };
  assertCurrent();
  return async (sessionId: string, creatorSessionId?: string) => {
    assertCurrent();
    if (options?.remoteDeviceId) {
      // Only the host's successful ordinary-create receipt calls this recorder.
      // Its qualified ID is stored in the existing responsibility map, never as a local row.
      const prefix = `${options.remoteDeviceId}::`;
      if (!sessionId.startsWith(prefix) || !sessionId.slice(prefix.length) || sessionId.slice(prefix.length).includes('::')) return;
    } else {
      const target = await readWorkbenchTarget(sessionId);
      if (!target || target.status !== 'active' || target.botLinked || target.remoteHostId || target.orcaRole === 'worker') return;
      // The task runs as the teammate: its SOUL, memory and own Skills load from the link. When
      // another owner already holds the task, this teammate neither takes it nor claims it.
      if (!await linkTeammateTask(botId, sessionId, creatorSessionId)) return;
    }
    assertCurrent();
    await setTaskResponsibility(root, botId, sessionId, true, assertCurrent, { created: true });
    // The desktop sidebar re-reads the follow scopes on the same push.
    broadcastBotLinkedProjectsChanged(botId);
    // Remote task rows draw the same mark from the teammate roster's links.
    broadcastBotRemoteResourceChanged(botId);
  };
}

/**
 * Make an ordinary task a teammate's own task: one `delegation` link, exactly like an Orca Worker
 * or an old background task. The link is what loads the teammate's identity at session start
 * (`hydrateBotProfileRuntime`); creation attribution alone never changes who runs the task.
 */
async function linkTeammateTask(botId: string, sessionId: string, creatorSessionId?: string): Promise<boolean> {
  if (isAppSessionBoundaryPending()) return false;
  const db = getDbClient().drizzle;
  const [profile] = await db
    .select({ currentVersion: botProfiles.currentVersion, status: botProfiles.status })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  if (!profile || profile.status !== 'active') return false;
  // An existing non-collab link means another owner already runs this task. A collab placeholder is
  // replaced here, exactly as the Orca Lead becomes the companion's task when its team starts.
  const [existing] = await db
    .select({ id: botSessionLinks.id, role: botSessionLinks.role })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  if (existing && existing.role !== 'collab') return false;
  if (existing) await db.delete(botSessionLinks).where(eq(botSessionLinks.id, existing.id));
  const now = Date.now();
  await db
    .insert(botSessionLinks)
    .values({
      id: randomUUID(),
      botId,
      sessionId,
      profileVersion: profile.currentVersion,
      role: 'delegation',
      // Where the task was opened from: the roster reads it, nothing else acts on it.
      routeKey: creatorSessionId?.trim() ? teammateTaskLinkRouteKey(creatorSessionId.trim()) : null,
      createdAt: now,
      archivedAt: null,
    })
    // The unique session index makes this a no-op if a concurrent writer won the same task.
    .onConflictDoNothing({ target: botSessionLinks.sessionId });
  // The runtime snapshot prepared at session start is those exact fields; new fields wait for the
  // next start rather than making the first message a rebuild.
  await db
    .update(botRuntimeSnapshots)
    .set({ preparedAt: now })
    .where(and(eq(botRuntimeSnapshots.sessionId, sessionId), eq(botRuntimeSnapshots.status, 'applied')));
  return true;
}

/**
 * A companion-led collaboration task is that companion's own task (commit
 * 66b9e606dc: 「align Leader task ownership」). The Lead runs as the companion, so it is linked
 * exactly like a task the companion opened; its source-session hand-off belongs to the UI path
 * that launched the collaboration.
 */
export async function recordBotCollabLeadResponsibility(
  leadBotId: string,
  leadSessionId: string,
): Promise<void> {
  if (!leadBotId || !leadSessionId || isAppSessionBoundaryPending()) return;
  const scope = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
  };
  assertCurrent();
  const target = await readWorkbenchTarget(leadSessionId);
  if (!target || target.status !== 'active' || target.botLinked || target.remoteHostId || target.orcaRole === 'worker') {
    return;
  }
  await linkTeammateTask(leadBotId, leadSessionId);
  assertCurrent();
  await setTaskResponsibility(root, leadBotId, leadSessionId, true, assertCurrent, { created: true });
  broadcastBotLinkedProjectsChanged(leadBotId);
  broadcastBotRemoteResourceChanged(leadBotId);
}
