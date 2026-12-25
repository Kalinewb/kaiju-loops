// Above the board while sample data is there: says it is made up and takes all of it away in one press. UX: the state is
// always visible (visibility of system status), no dialog asks first, and the way back is "Fill with sample data" on the
// empty home (forgiveness). When it cannot be read whether there is sample data, it says so, so made-up work never looks real.
import { useEffect, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { ReadAgain } from '../../components/ReadAgain.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';
import { Refusal } from '../../components/Refusal.tsx';

const TOPICS = ['tasks', 'loops'] as const;

export function SampleBar({ onAccepted }: {
  /** The server has accepted the removal: the button is about to leave the page. */
  onAccepted: () => void;
}) {
  const simple = useMode() === 'simple';
  const { data, error, reload } = useResource<{ present: boolean }>('/api/sample', TOPICS);
  const [sending, once] = useOnce();
  // After a removal the button stays off until the answer, read again, takes this line away.
  const [removed, setRemoved] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  useEffect(() => { if (data && !data.present) setRemoved(false); }, [data]);
  const busy = sending || removed;

  // A change that succeeds makes every list on screen read again (lib/api.ts): the Now answer and the projects among them.
  const remove = () => once(async () => {
    setRefusal(null);
    try {
      await req('DELETE', '/sample');
      setRemoved(true);
      onAccepted();
    } catch (x) { setRefusal(bothWords(x)); }
  });

  const box = 'box min-w-0 space-y-2 p-3 [overflow-wrap:anywhere]';
  // Only when nothing was ever read: after a later failure what was read before stays. No alert: the screen itself works.
  if (!data && error) {
    return (
      <div className={box}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>VibMngr could not check whether this is sample data.</p>
          <ReadAgain className="max-[47.5rem]:w-full" onRead={reload}>Check again</ReadAgain>
        </div>
      </div>
    );
  }
  if (!data?.present) return null;
  return (
    <div className={box}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>You are looking at sample data. It is made up.</p>
        <Button disabled={busy} className="max-[47.5rem]:w-full" onClick={() => void remove()}>{busy ? 'Removing sample data…' : 'Remove sample data'}</Button>
      </div>
      {!simple && <p className="text-sm text-mut">From a terminal: <code className="mono">node server/cli.ts sample --remove</code></p>}
      <Refusal words={refusal} />
    </div>
  );
}
