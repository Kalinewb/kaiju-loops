// Account, "Safety copies": the daily ones and those made on request, and "Make a copy now". A daily copy that failed
// is said here, where the owner can see it (visible status). Nothing offers to put a copy back, because no route does
// that yet, and none offers a download, because a copy holds the login.
import { useEffect, useState } from 'react';
import { dayMonth } from '../../../../shared/day-month.ts';
import { timeOfDay } from '../../../../shared/time-of-day.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';

interface Copy { name: string; bytes: number; made: string | number }
/** What GET /api/backups answers. */
export interface Backups { daily: Copy[]; manual: Copy[]; last_error: string | null }

const size = (bytes: number) => {
  const kb = Math.max(1, Math.round(bytes / 1000));
  return kb < 1000 ? `${kb} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
};

function Copies({ title, copies }: { title: string; copies: Copy[] }) {
  const advanced = useMode() === 'advanced';
  return (
    <div className="space-y-2">
      <h3 className="text-lg">{title}</h3>
      {copies.length === 0 ? <p className="text-mut">None yet.</p> : (
        <Paged items={copies} label={title}>
          {(c) => {
            const made = new Date(c.made).getTime();
            return (
              <div className="figures">
                {dayMonth(made)} {timeOfDay(made)} · {size(c.bytes)}
                {advanced && <span className="block break-all text-sm text-mut">{c.name}</span>}
              </div>
            );
          }}
        </Paged>
      )}
    </div>
  );
}

export function SafetyCopies() {
  const { data, error, problem, reload } = useResource<Backups>('/api/backups');
  const [made, setMade] = useState(false);
  const [refused, setRefused] = useState<ReturnType<typeof bothWords> | null>(null);
  const [busy, once] = useOnce();
  // No message says when the daily copy ran or failed, so a list kept from an earlier visit is read again.
  useEffect(() => { if (data) reload(); }, []);

  // The list reads again by itself after a change that worked (lib/api.ts).
  const make = () => once(async () => {
    setMade(false); setRefused(null);
    try { await req('POST', '/backups'); setMade(true); } catch (x) { setRefused(bothWords(x)); }
  });

  return (
    <section aria-labelledby="account-copies" className="space-y-3">
      <h2 id="account-copies" className="text-xl">Safety copies</h2>
      <p>VibMngr copies its data every day and keeps the last seven. The copies stay on the computer that runs VibMngr. They hold your login, so they cannot be downloaded here.</p>
      {!data ? <LoadState error={error} problem={problem} onRetry={reload} /> : (
        <>
          {data.last_error && <p className="rounded-ui border border-warn bg-warns px-3 py-2 text-warn">Warning: {data.last_error}</p>}
          <Copies title="Made every day" copies={data.daily} />
          <Copies title="Made when you asked" copies={data.manual} />
          {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
          <Button disabled={busy} onClick={() => void make()}>Make a copy now</Button>
          <p role="status">{made && 'A safety copy was made.'}</p>
        </>
      )}
    </section>
  );
}
