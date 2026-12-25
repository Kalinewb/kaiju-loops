// On Now while the daily safety copy cannot be made: why, and the way to the safety copies, so it is not
// found out on the day a copy is needed. UX: the one thing that is wrong stands out (Von Restorff) and stays in sight
// (visibility of system status). No close button, because it is true until a copy works, and no alert: the screen works.
import { useEffect } from 'react';
import { LinkButton } from '../../components/Button.tsx';
import { useResource } from '../../lib/resource.ts';
import { CopyFailure } from '../account/SafetyCopies.tsx';
import type { Backups } from '../account/SafetyCopies.tsx';

const TOPICS = ['tasks', 'loops'] as const;

export function CopyNotice() {
  const { data, reload } = useResource<Backups>('/api/backups', TOPICS);
  // A message may have been missed since an earlier visit, so an answer kept from then is read again.
  useEffect(() => { if (data) reload(); }, []);
  // A read that fails shows nothing, or keeps what was read before; the safety copies page says what is wrong with the list.
  if (!data?.last_error) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ui border border-warn bg-warns p-3 [overflow-wrap:anywhere]">
      <p className="min-w-0 text-warn">Warning: <CopyFailure backups={data} /></p>
      <LinkButton to="/account/copies" className="max-[47.5rem]:w-full">See the safety copies</LinkButton>
    </div>
  );
}
