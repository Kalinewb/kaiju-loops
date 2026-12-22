// Above the board while sample data is there: says it is made up and takes all of it away in one press. UX: the state is
// always visible (visibility of system status), no dialog asks first, and the way back is "Fill with sample data" on the
// empty home (forgiveness).
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';

const TOPICS = ['tasks', 'loops'] as const;

export function SampleBar() {
  const simple = useMode() === 'simple';
  const { data } = useResource<{ present: boolean }>('/api/sample', TOPICS);
  const [sending, once] = useOnce();
  // After a removal the button stays off until the answer, read again, takes this line away.
  const [removed, setRemoved] = useState(false);
  const [refusal, setRefusal] = useState('');
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refusal) alert.current?.focus(); }, [refusal]);
  useEffect(() => { if (data && !data.present) setRemoved(false); }, [data]);
  const busy = sending || removed;

  // A change that succeeds makes every list on screen read again (lib/api.ts): the Now answer and the projects among them.
  const remove = () => once(async () => {
    setRefusal('');
    try {
      await req('DELETE', '/sample');
      setRemoved(true);
    } catch (x) { setRefusal((x as Error).message); }
  });

  if (!data?.present) return null;
  return (
    <div className="box min-w-0 space-y-2 p-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>You are looking at sample data. It is made up.</p>
        <Button disabled={busy} className="max-[47.5rem]:w-full" onClick={() => void remove()}>{busy ? 'Removing sample data…' : 'Remove sample data'}</Button>
      </div>
      {!simple && <p className="text-sm text-mut">From a terminal: <code className="mono">node server/cli.ts sample --remove</code></p>}
      {refusal && <p ref={alert} tabIndex={-1} role="alert" className="text-bad">{refusal}</p>}
    </div>
  );
}
