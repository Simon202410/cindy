import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { botProfiles, botRuntimeSnapshots, botSessionLinks, sessions } from '../../localDb/schema.js';
import type { TeammateCallerResult } from '../botTaskCreation.js';
import { teammateTaskLinkRouteKey } from '../../../shared/teammateTaskLink.js';

// Exercise the real identity and creation queries against SQLite, without Electron startup.
// Extract exactly the named production declarations (PR #6813 broke a substring boundary once),
// so the caller and creator checks still execute. Tier: unit authority regression; real SQLite.
const source = readFileSync(new URL('../botTaskCreation.ts', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('botTaskCreation.ts', source, ts.ScriptTarget.Latest, true);
function declarations(names: readonly string[]): string {
  return names.map((name) => {
    const declaration = parsed.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!declaration) throw new Error(`Missing production function: ${name}`);
    return declaration.getText(parsed).replace(/^export\s+/, '');
  }).join('\n');
}
const js = ts.transpileModule(
  `${declarations(['resolveTeammateMainCaller', 'readWorkbenchTarget', 'resolveBotTaskCreator',
    'captureBotCreatedTaskResponsibility', 'linkTeammateTask'])};
  return { captureBotCreatedTaskResponsibility, resolveTeammateMainCaller };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function fixture(role: string | null) {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions(id TEXT, source TEXT, status TEXT, remote_host_id TEXT, orca_role TEXT, orca_remote_lead TEXT);
    CREATE TABLE bot_profiles(id TEXT, status TEXT, current_version INTEGER);
    CREATE TABLE bot_session_links(id TEXT, session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, profile_version INTEGER, created_at INTEGER, archived_at INTEGER);
    CREATE TABLE bot_runtime_snapshots(id TEXT, bot_id TEXT, session_id TEXT, status TEXT, prepared_at INTEGER);
    CREATE UNIQUE INDEX uniq_bot_session_links_session ON bot_session_links(session_id);
    INSERT INTO sessions VALUES ('caller','bot','active',NULL,NULL,NULL),('created','desktop','active',NULL,NULL,NULL),
      ('human','desktop','active',NULL,NULL,NULL),('remote','bot','active','host',NULL,NULL),
      ('task','desktop','active',NULL,NULL,NULL);
    INSERT INTO bot_profiles VALUES ('hihi','active',7);
  `);
  sqlite.prepare("INSERT INTO bot_session_links VALUES ('link', ?, ?, ?, NULL, 1, 1, NULL)").run('caller', 'hihi', role ?? 'canonical');
  sqlite.prepare("INSERT INTO bot_session_links VALUES ('remote-link', 'remote', 'hihi', 'canonical', NULL, 1, 1, NULL)").run();
  const save = vi.fn(async () => {});
  const broadcast = vi.fn();
  const remoteBroadcast = vi.fn();
  const deps = {
    getDbClient: () => ({ drizzle: drizzle(sqlite) }),
    and, eq, inArray, isNull, or, randomUUID: () => 'new-link',
    botProfiles, botRuntimeSnapshots, botSessionLinks, sessions,
    isAppSessionBoundaryPending: () => false,
    activeOwnerScopeKey: () => 'synthetic-owner',
    ownerScopedUserDataPath: () => '/synthetic-owner-home',
    teammateTaskLinkRouteKey,
    setTaskResponsibility: save,
    broadcastBotLinkedProjectsChanged: broadcast,
    broadcastBotRemoteResourceChanged: remoteBroadcast,
  };
  const api = new Function(...Object.keys(deps), js)(...Object.values(deps)) as {
    captureBotCreatedTaskResponsibility(id: string): Promise<null | ((id: string, creatorSessionId?: string) => Promise<void>)>;
    resolveTeammateMainCaller(id: string): Promise<TeammateCallerResult>;
  };
  return { sqlite, save, broadcast, remoteBroadcast, ...api };
}

it('derives caller identity only from an active local main-chat link', async () => {
  const f = fixture('canonical');
  try {
    expect(await f.resolveTeammateMainCaller('caller')).toEqual({ ok: true, botId: 'hihi' });
    expect(await f.resolveTeammateMainCaller('human')).toMatchObject({ ok: false, errorCode: 'NOT_A_BOT_SESSION' });
    expect(await f.resolveTeammateMainCaller('remote')).toMatchObject({ ok: false, errorCode: 'REMOTE_WORKBENCH_UNAVAILABLE' });
    f.sqlite.exec("UPDATE bot_session_links SET archived_at=1 WHERE session_id='caller'");
    expect(await f.resolveTeammateMainCaller('caller')).toMatchObject({ ok: false, errorCode: 'BOT_SESSION_INACTIVE' });
  } finally { f.sqlite.close(); }
});

// 生产入口: captureBotCreatedTaskResponsibility; 结果: 新任务保存伙伴归属并通知列表刷新。
// Bug: 飞书 channel / group 调用方被主任务检查误排除,任务标题旁缺伙伴头像。
// 最小失败输入: active Bot + active channel link + 新 desktop 任务。tier: unit,内存 SQLite。
it.each(['canonical', 'thread', 'channel', 'group'])(
  'records the creator of a fresh task from the active %s companion conversation', async (role) => {
    const f = fixture(role);
    try {
      const record = await f.captureBotCreatedTaskResponsibility('caller');
      expect(record).not.toBeNull();
      await record!('created', 'caller');
      expect(f.save).toHaveBeenCalledWith('/synthetic-owner-home', 'hihi', 'created', true, expect.any(Function), { created: true });
      expect(f.broadcast).toHaveBeenCalledWith('hihi');
      // Phones re-read the roster's follow links, so the new task shows the teammate's mark there too.
      expect(f.remoteBroadcast).toHaveBeenCalledWith('hihi');
      // Teammate V2 (2026-11-08, no teammate-only gates): any lane of the teammate is the teammate;
      // changing its project links still needs the task's ordinary authorization.
      expect(await f.resolveTeammateMainCaller('caller')).toEqual({ ok: true, botId: 'hihi' });
    } finally { f.sqlite.close(); }
  },
);

it.each(['history', 'archived', 'remote-host', 'paused-profile', 'archived-link'])
  ('does not claim creation from an inactive %s caller', async (kind) => {
    const f = fixture(kind === 'history' ? 'history' : 'channel');
    try {
      if (kind === 'archived') f.sqlite.exec("UPDATE sessions SET status='archived' WHERE id='caller'");
      if (kind === 'remote-host') f.sqlite.exec("UPDATE sessions SET remote_host_id='ssh-host' WHERE id='caller'");
      if (kind === 'paused-profile') f.sqlite.exec("UPDATE bot_profiles SET status='paused'");
      if (kind === 'archived-link') f.sqlite.exec("UPDATE bot_session_links SET archived_at=1 WHERE session_id='caller'");
      expect(await f.captureBotCreatedTaskResponsibility('caller')).toBeNull();
      expect(f.save).not.toHaveBeenCalled();
      expect(f.broadcast).not.toHaveBeenCalled();
    } finally { f.sqlite.close(); }
  });

// 生产入口: captureBotCreatedTaskResponsibility → linkTeammateTask; 结果: 普通任务挂到伙伴名下。
// Bug(2026-12-08 用户报告): 伙伴开出的任务没有伙伴身份，执行的是个没有 SOUL 的普通任务。
// 最小失败输入: active Bot 主对话 + 新 desktop 任务。tier: unit，内存 SQLite。
it.each(['canonical', 'thread', 'channel', 'group'])(
  'links the fresh task to the teammate that opened it (%s)', async (role) => {
    const f = fixture(role);
    try {
      const record = await f.captureBotCreatedTaskResponsibility('caller');
      await record!('created', 'caller');
      const [link] = f.sqlite.prepare(
    'SELECT bot_id, role, route_key, profile_version, archived_at FROM bot_session_links WHERE session_id=\'created\'',
      ).all() as { bot_id: string; role: string; route_key: string; profile_version: number; archived_at: number | null }[];
      expect(link).toMatchObject({
        bot_id: 'hihi', role: 'delegation', route_key: teammateTaskLinkRouteKey('caller'),
        profile_version: 7, archived_at: null,
      });
      // The creator is remembered for the origin mark.
      expect(f.save).toHaveBeenCalledWith('/synthetic-owner-home', 'hihi', 'created', true, expect.any(Function), { created: true });
    } finally { f.sqlite.close(); }
  },
);

// 生产入口: linkTeammateTask 的 runtime snapshot 续期; 结果: 新挂上的任务首条消息不是重建。
// Bug: 快照只在 preparedAt 更新后才刷新，首个消息被判成 rebuild 一直不启动。tier: unit，内存 SQLite。
it('re-arms the applied runtime snapshot so the first message is not a rebuild', async () => {
  const f = fixture('canonical');
  try {
    f.sqlite.prepare("INSERT INTO bot_runtime_snapshots VALUES ('snap', 'hihi', 'created', 'applied', 1)").run();
    const record = await f.captureBotCreatedTaskResponsibility('caller');
    await record!('created', 'caller');
    const [snapshot] = f.sqlite.prepare("SELECT prepared_at FROM bot_runtime_snapshots WHERE session_id='created'").all() as { prepared_at: number }[];
    expect(snapshot.prepared_at).toBeGreaterThan(1);
  } finally { f.sqlite.close(); }
});

it('keeps the chain going: a task the teammate opened can open another task as the same teammate', async () => {
  const f = fixture('canonical');
  try {
    // The teammate's task 'task' is itself linked; it now hands on a task of its own.
    f.sqlite.prepare("INSERT INTO bot_session_links VALUES ('task-link', 'task', 'hihi', 'delegation', ?, 1, 1, NULL)")
      .run(teammateTaskLinkRouteKey('caller'));
    expect(await f.resolveTeammateMainCaller('task')).toMatchObject({ ok: false, errorCode: 'NOT_A_BOT_SESSION' });
    const record = await f.captureBotCreatedTaskResponsibility('task');
    expect(record).not.toBeNull();
    await record!('created', 'task');
    const [link] = f.sqlite.prepare(
      "SELECT bot_id, role, route_key FROM bot_session_links WHERE session_id='created'",
    ).all() as { bot_id: string; role: string; route_key: string }[];
    expect(link).toEqual({ bot_id: 'hihi', role: 'delegation', route_key: teammateTaskLinkRouteKey('task') });
    expect(await f.resolveTeammateMainCaller('task')).toMatchObject({ ok: false, errorCode: 'NOT_A_BOT_SESSION' });
  } finally { f.sqlite.close(); }
});

it('leaves a task that already belongs to someone alone', async () => {
  const f = fixture('canonical');
  try {
    // Another owner's real link (not a collab placeholder) must not be replaced.
    f.sqlite.prepare("INSERT INTO bot_session_links VALUES ('taken', 'created', 'other', 'canonical', NULL, 1, 1, NULL)").run();
    const record = await f.captureBotCreatedTaskResponsibility('caller');
    await record!('created', 'caller');
    const links = f.sqlite.prepare("SELECT bot_id, role FROM bot_session_links WHERE session_id='created'").all();
    expect(links).toEqual([{ bot_id: 'other', role: 'canonical' }]);
    // No ownership was written for a task the host would not hand over.
    expect(f.save).not.toHaveBeenCalled();
  } finally { f.sqlite.close(); }
});
