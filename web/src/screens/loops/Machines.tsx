// Loops, "Where the loops run.": the machines, what each runs, and "Add a machine", which makes the one line to paste on
// the new computer. The line is shown on the page (no dialog) with Copy. Adding a machine is one command (loop.ceo);
// the page shows only what the person needs and accepts what a browser can do (Jakob's Law, Postel's Law).
import { useEffect, useState } from 'react';
import type { JoinCodeAnswer, MachinesAnswer } from '../../../../shared/machines.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Words } from '../../components/Words.tsx';
import { req } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';

export function Machines() {
  const machines = useResource<MachinesAnswer>('/api/machines', ['machines']);
  const [busy, setBusy] = useState(false);
  const [join, setJoin] = useState<JoinCodeAnswer | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [runOut, setRunOut] = useState(false);
  const list = machines.data?.machines ?? [];

  // One timer for the time the code has left; a fresh code or leaving the screen clears it. A code already past its
  // time shows the run-out sentence at once.
  useEffect(() => {
    if (!join) { setRunOut(false); return; }
    const left = join.expiresAt - Date.now();
    if (left <= 0) { setRunOut(true); return; }
    setRunOut(false);
    const timer = setTimeout(() => setRunOut(true), left);
    return () => clearTimeout(timer);
  }, [join]);

  async function add() {
    setBusy(true); setRefusal(null);
    try { setJoin(await req<JoinCodeAnswer>('POST', '/machines/join-code', {})); }
    catch (x) { setJoin(null); setRefusal((x as Error).message); }
    finally { setBusy(false); }
  }
  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); toast('Copied.'); }
    catch { toast('Could not copy. Select the line and copy it yourself.', { tone: 'bad' }); }
  }

  return (
    <section aria-labelledby="machines-heading" className="box space-y-3 p-5">
      <h2 id="machines-heading" className="text-lg">Where the loops run.</h2>
      {machines.state === 'loading' || machines.state === 'error' ? <LoadState error={machines.error} onRetry={machines.reload} /> : list.length === 0 ? (
        <p className="text-mut">No machine has joined yet.</p>
      ) : (
        <ul className="space-y-3">
          {list.map((m) => (
            <li key={m.id} className="space-y-1">
              <p className="font-medium">{m.name}</p>
              <Words t={m.status} />
              {m.detail && <p className="text-mut">{m.detail}</p>}
              <p className="text-mut">{m.runs.length ? `Runs ${m.runs.join(', ')}` : 'Runs no project yet.'}</p>
            </li>
          ))}
        </ul>
      )}
      <div><Button disabled={busy} onClick={() => void add()}>Add a machine</Button></div>
      {refusal && <p role="alert" className="text-bad">{refusal}</p>}
      {join && (
        <div className="space-y-2">
          {!runOut && <p>{join.note}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <input readOnly aria-label="The line to run on the new computer" value={join.command} className="mono min-h-target min-w-0 flex-1" onFocus={(e) => e.currentTarget.select()} />
            {!runOut && <Button onClick={() => void copy(join.command)}>Copy</Button>}
          </div>
          {runOut
            ? <p role="status" className="text-mut">This code has run out. Press Add a machine for a fresh one.</p>
            : <p className="text-mut">The code works once and for 10 minutes. Press Add a machine again for a fresh one.</p>}
        </div>
      )}
    </section>
  );
}
