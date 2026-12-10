import { useEffect, useMemo } from 'react';
import { Tip } from '@/components/ui/tooltip';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import type { Session } from '@/lib/ccAgent.types';

import { BotAvatar } from './BotAvatar';
import { ensureBotProfilesLoaded, useBotProfiles } from './botStore';
import { useSessionFollowers, type TaskBotIdentity } from './botFollowScopes';
import { useRemoteBots } from './useRemoteBots';

/**
 * The buddy a task belongs to, for the list row's leading avatar.
 *
 * A task is a buddy's own task when the host linked it (`session.companion`, a `delegation`/
 * `collab` link) or recorded that the buddy opened it (`created`/`owned` follow mark). A buddy
 * that only follows someone else's task is not its owner and gets no leading avatar.
 */
export interface BuddyTaskOwner {
  bot: TaskBotIdentity;
  relation: 'created' | 'owned';
}

export function useSessionBuddyOwner(session: Session): BuddyTaskOwner | null {
  const followers = useSessionFollowers(session);
  const profiles = useBotProfiles();
  const remote = useRemoteBots();
  const companionId = session.companion?.id ?? null;
  const companionRole = session.companion?.role ?? null;
  const deviceId = session.deviceLinkDeviceId ?? null;
  // A task linked to a buddy names it even before the buddy page was ever opened in this window.
  useEffect(() => {
    if (!companionId) return;
    void ensureBotProfilesLoaded().catch(() => undefined);
  }, [companionId]);
  return useMemo(() => {
    const marked = followers.find((bot) => bot.taskRelation === 'created' || bot.taskRelation === 'owned');
    if (marked) {
      return { bot: marked, relation: marked.taskRelation === 'owned' ? 'owned' : 'created' };
    }
    if (!companionId) return null;
    // The link's owner is the teammate even when no follow record survived (a remote task mirrored
    // from another computer): its profile still names it, and the row belongs under it.
    const bot = deviceId
      ? remote.find((candidate) => candidate.deviceId === deviceId && candidate.id === companionId)
      : profiles.find((candidate) => candidate.id === companionId && candidate.status !== 'deleting');
    if (!bot) return null;
    return {
      bot: {
        id: bot.id, name: bot.name, avatar: bot.avatar, avatarColor: bot.avatarColor,
        ...(deviceId ? { deviceId } : {}),
      },
      relation: companionRole === 'collab' ? 'owned' : 'created',
    };
  }, [companionId, companionRole, deviceId, followers, profiles, remote]);
}

/** The buddy's round avatar in front of the title: this task is that buddy working. */
export function BuddyTaskOwnerMark({ owner }: { owner: BuddyTaskOwner | null }) {
  const { t } = useTranslation();
  if (!owner) return null;
  const label = owner.relation === 'owned'
    ? t('bots.workbench.ownedMark', { names: owner.bot.name })
    : t('bots.workbench.createdMark', { names: owner.bot.name });
  return (
    <Tip text={label}>
      <span
        role="img"
        aria-label={label}
        data-testid="buddy-task-owner-mark"
        data-buddy-name={owner.bot.name}
        className="inline-flex shrink-0 items-center"
      >
        <BotAvatar bot={owner.bot} size="xs" className="h-3.5 w-3.5 text-10" />
      </span>
    </Tip>
  );
}
