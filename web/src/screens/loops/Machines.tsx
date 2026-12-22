// Loops, "Where the loops run.": the machines, what each runs, and "Add a machine", which makes the one line to paste on
// the new computer. The line is shown on the page (no dialog) with Copy. Adding a machine is one command (loop.ceo);
// the page shows only what the person needs and accepts what a browser can do (Jakob's Law, Postel's Law).
import { useEffect, useState } from 'react';
import type { JoinCodeAnswer, MachineEntry, MachinesAnswer } from '../../../../shared/machines.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Words } from '../../components/Words.tsx';
import { recorded, req } from '../../lib/api.ts';
import { words } from '../../../../shared/words.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

export function Machines() {
  const machines = useResource<MachinesAnswer>('/api/machines', ['machines', 'loops']);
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
            <MachineRow key={m.id} m={m} reload={machines.reload} />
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
            ? <p role="status" className="text-mut">{words('machine_join_run_out').plain}</p>
            : <p className="text-mut">{words('machine_join_lifetime').plain}</p>}
        </div>
      )}
    </section>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const field = 'min-h-target w-full rounded-ui border border-field bg-panel px-3 text-fg';

// One machine: what it is and runs, how much it takes at once, and Change, an inline form (no dialog) that renames it
// or sets those numbers. Save sends only what changed and offers Undo (lawsofux: Undo instead of a confirmation).
function MachineRow({ m, reload }: { m: MachineEntry; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(m.name);
  const [tasks, setTasks] = useState(String(m.engineerSlots));
  const [tests, setTests] = useState(String(m.testSlots));
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  function openForm() { setName(m.name); setTasks(String(m.engineerSlots)); setTests(String(m.testSlots)); setRefusal(null); setOpen(true); }
  const num = (v: string) => (v.trim() === '' ? NaN : Number(v));

  const okCount = (v: string) => /^\d+$/.test(v.trim()) && Number(v) <= 16;

  async function save() {
    if (!okCount(tasks)) { setRefusal('Tasks at once must be a whole number from 0 to 16. Nothing was changed.'); return; }
    if (!okCount(tests)) { setRefusal('Test runs at once must be a whole number from 0 to 16. Nothing was changed.'); return; }
    const body: Record<string, string | number> = {};
    const trimmed = name.trim();
    if (trimmed !== m.name) body.name = trimmed;
    if (num(tasks) !== m.engineerSlots) body.engineer_slots = num(tasks);
    if (num(tests) !== m.testSlots) body.test_slots = num(tests);
    if (Object.keys(body).length === 0) { setOpen(false); setRefusal(null); toast('Nothing was changed.'); return; }
    setSaving(true); setRefusal(null);
    try {
      const { changeId } = await recorded('PATCH', `/machines/${encodeURIComponent(m.id)}`, body);
      setOpen(false);
      if (changeId) offerUndo(`${trimmed || m.name} saved.`, () => undoChange(changeId));
      else toast('Nothing was changed.');
      reload();
    } catch (x) { setRefusal((x as Error).message); }
    finally { setSaving(false); }
  }

  return (
    <li className="space-y-1">
      <p className="font-medium">{m.name}</p>
      <Words t={m.status} />
      {m.detail && <p className="text-mut">{m.detail}</p>}
      <p className="text-mut">{m.runs.length ? `Runs ${m.runs.join(', ')}` : 'Runs no project yet.'}</p>
      <p className="text-mut">{`Up to ${plural(m.engineerSlots, 'task')} and ${plural(m.testSlots, 'test run')} at once.`}</p>
      {!open && <div><Button aria-label={`Change ${m.name}`} onClick={openForm}>Change</Button></div>}
      {open && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div>
            <label htmlFor={`machine-name-${m.id}`}>Name</label>
            <input id={`machine-name-${m.id}`} type="text" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor={`machine-tasks-${m.id}`}>Tasks at once</label>
            <input id={`machine-tasks-${m.id}`} type="number" min={0} max={16} value={tasks} onChange={(e) => setTasks(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor={`machine-tests-${m.id}`}>Test runs at once</label>
            <input id={`machine-tests-${m.id}`} type="number" min={0} max={16} value={tests} onChange={(e) => setTests(e.target.value)} className={field} />
          </div>
          {refusal && <p role="alert" className="text-bad">{refusal}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="filled" disabled={saving} onClick={(e) => { e.preventDefault(); void save(); }}>Save</Button>
            <Button onClick={() => { setOpen(false); setRefusal(null); }}>Cancel</Button>
          </div>
        </form>
      )}
    </li>
  );
}
