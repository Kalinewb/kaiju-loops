// Loops, "Where the loops run.": the machines, what each runs, and "Add a machine", which makes the one line to paste on
// the new computer. The line is shown on the page (no dialog) with Copy. Adding a machine is one command (loop.ceo);
// the page shows only what the person needs and accepts what a browser can do (Jakob's Law, Postel's Law).
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Ref } from 'react';
import { SLOT_MAX, SLOT_REFUSAL_CODE, isSlotCount } from '../../../../shared/machines.ts';
import type { JoinCodeAnswer, MachineEntry, MachinesAnswer } from '../../../../shared/machines.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Refusal } from '../../components/Refusal.tsx';
import { Words } from '../../components/Words.tsx';
import { bothWords, recorded, req } from '../../lib/api.ts';
import { words } from '../../../../shared/words.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { field } from './field.ts';

/** What another part of the page can ask of this section: bring 'Add a machine' into sight and give it the keyboard. */
export interface AddMachinePlace { show: () => void }

export function Machines({ placeRef }: { placeRef?: Ref<AddMachinePlace> }) {
  const machines = useResource<MachinesAnswer>('/api/machines', ['machines', 'loops']);
  const [busy, setBusy] = useState(false);
  const [join, setJoin] = useState<JoinCodeAnswer | null>(null);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [runOut, setRunOut] = useState(false);
  const list = machines.data?.machines ?? [];
  // Keyboard place: a fresh code goes to the line (its onFocus selects it for copying).
  const commandRef = useRef<HTMLInputElement>(null);
  const [codes, setCodes] = useState(0);
  useEffect(() => { if (codes > 0) commandRef.current?.focus(); }, [codes]);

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

  // While a code is being made the button is switched off and cannot hold the keyboard, so the section's heading takes
  // it. No scroll behaviour is asked for: the app scrolls at once everywhere.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  useImperativeHandle(placeRef, () => ({
    show() {
      const place = busy ? headingRef.current : addRef.current;
      place?.scrollIntoView({ block: 'center' });
      place?.focus({ preventScroll: true });
    },
  }), [busy]);

  async function add() {
    setBusy(true); setRefusal(null);
    try { setJoin(await req<JoinCodeAnswer>('POST', '/machines/join-code', {})); setCodes((n) => n + 1); }
    catch (x) { setJoin(null); setRefusal(bothWords(x)); }
    finally { setBusy(false); }
  }
  return (
    <section aria-labelledby="machines-heading" className="box space-y-3 p-5">
      <h2 ref={headingRef} id="machines-heading" tabIndex={-1} className="text-lg">Where the loops run.</h2>
      {machines.state === 'loading' || machines.state === 'error' ? <LoadState error={machines.error} problem={machines.problem} onRetry={machines.reload} /> : list.length === 0 ? (
        <p className="text-mut">No machine has joined yet.</p>
      ) : (
        <ul className="space-y-3">
          {list.map((m) => (
            <MachineRow key={m.id} m={m} reload={machines.reload} />
          ))}
        </ul>
      )}
      <div><Button ref={addRef} disabled={busy} onClick={() => void add()}>Add a machine</Button></div>
      <Refusal words={refusal} />
      {join && (
        <div className="space-y-2">
          {!runOut && <p>{join.note}</p>}
          <CommandLine inputRef={commandRef} label="The line to run on the new computer" command={join.command} canCopy={!runOut} />
          {runOut
            ? <p role="status" className="text-mut">{words('machine_join_run_out').plain}</p>
            : <p className="text-mut">{words('machine_join_lifetime').plain}</p>}
        </div>
      )}
    </section>
  );
}

async function copy(command: string) {
  try { await navigator.clipboard.writeText(command); toast('Copied.'); }
  catch { toast('Could not copy. Select the line and copy it yourself.', { tone: 'bad' }); }
}

/** A line to run on a computer, in a field that selects itself when it gets the keyboard, with Copy. */
function CommandLine({ inputRef, label, command, canCopy }: { inputRef: Ref<HTMLInputElement>; label: string; command: string; canCopy: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input ref={inputRef} readOnly aria-label={label} value={command} className={`mono ${field} min-w-0 flex-1`} onFocus={(e) => e.currentTarget.select()} />
      {canCopy && <Button onClick={() => void copy(command)}>Copy</Button>}
    </div>
  );
}

// A computer that runs older code: says so, and gives the line that updates it. Running the installer again is the
// update; it keeps the computer's token, so the line's code is not used and has no run-out text here. One press gets one
// line (Tesler's Law: the server makes the line, the person only pastes it). No dialog.
function Outdated({ name, said }: { name: string; said: NonNullable<MachineEntry['outdated']> }) {
  const [line, setLine] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  // A ref, not state: a second press must be seen before the page draws again.
  const asking = useRef(false);
  const lineRef = useRef<HTMLInputElement>(null);
  // Keyboard place: the line when one arrives.
  const [lines, setLines] = useState(0);
  useEffect(() => { if (lines > 0) lineRef.current?.focus(); }, [lines]);

  async function show() {
    if (asking.current) return;
    asking.current = true;
    setRefusal(null);
    try { setLine((await req<JoinCodeAnswer>('POST', '/machines/join-code', {})).command); setLines((n) => n + 1); }
    catch (x) { setLine(null); setRefusal(bothWords(x)); }
    finally { asking.current = false; }
  }

  return (
    <div className="space-y-2">
      <Words t={said} explains={`older version on ${name}`} />
      <div><Button aria-label={`Show the update line for ${name}`} onClick={() => void show()}>Show the update line</Button></div>
      <Refusal words={refusal} />
      {line !== null && (
        <div className="space-y-2">
          <p>{words('machine_update_note', { machineName: name }).plain}</p>
          <CommandLine inputRef={lineRef} label={`The line to run on ${name}`} command={line} canCopy />
        </div>
      )}
    </div>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

// One machine: what it is and runs, how much it takes at once, and Change, an inline form (no dialog) that renames it
// or sets those numbers. Save sends only what changed and offers Undo (lawsofux: Undo instead of a confirmation).
function MachineRow({ m, reload }: { m: MachineEntry; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(m.name);
  const [tasks, setTasks] = useState(String(m.engineerSlots));
  const [tests, setTests] = useState(String(m.testSlots));
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  // Keyboard place: opening goes to the name, closing goes back to Change.
  const nameRef = useRef<HTMLInputElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) nameRef.current?.focus();
    else if (wasOpen.current) changeRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  // A mistake found here, before anything is sent, has one sentence.
  const mistake = (code: string) => { const { plain } = words(code); setRefusal({ plain, tech: plain }); };

  function openForm() { setName(m.name); setTasks(String(m.engineerSlots)); setTests(String(m.testSlots)); setRefusal(null); setOpen(true); }
  const num = (v: string) => (v.trim() === '' ? NaN : Number(v));

  async function save() {
    if (!isSlotCount(num(tasks))) { mistake(SLOT_REFUSAL_CODE.engineer_slots); return; }
    if (!isSlotCount(num(tests))) { mistake(SLOT_REFUSAL_CODE.test_slots); return; }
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
    } catch (x) { setRefusal(bothWords(x)); }
    finally { setSaving(false); }
  }

  return (
    <li className="space-y-1">
      <p className="font-medium">{m.name}</p>
      <Words t={m.status} explains={`state of ${m.name}`} />
      {m.leftovers && <Words t={m.leftovers} explains={`files of finished tries on ${m.name}`} />}
      {m.limits && <Words t={m.limits} explains={`what keeps the AI inside the project folder on ${m.name}`} />}
      {m.outdated && <Outdated name={m.name} said={m.outdated} />}
      {m.detail && <p className="text-mut">{m.detail}</p>}
      <p className="text-mut">{m.runs.length ? `Runs ${m.runs.join(', ')}` : 'Runs no project yet.'}</p>
      <p className="text-mut">{`Up to ${plural(m.engineerSlots, 'task')} and ${plural(m.testSlots, 'test run')} at once.`}</p>
      {!open && <div><Button ref={changeRef} aria-label={`Change ${m.name}`} onClick={openForm}>Change</Button></div>}
      {open && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div>
            <label htmlFor={`machine-name-${m.id}`}>Name</label>
            <input ref={nameRef} id={`machine-name-${m.id}`} type="text" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor={`machine-tasks-${m.id}`}>Tasks at once</label>
            <input id={`machine-tasks-${m.id}`} type="number" min={0} max={SLOT_MAX} value={tasks} onChange={(e) => setTasks(e.target.value)} className={field} />
          </div>
          <div>
            <label htmlFor={`machine-tests-${m.id}`}>Test runs at once</label>
            <input id={`machine-tests-${m.id}`} type="number" min={0} max={SLOT_MAX} value={tests} onChange={(e) => setTests(e.target.value)} className={field} />
          </div>
          <Refusal words={refusal} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="filled" disabled={saving} onClick={(e) => { e.preventDefault(); void save(); }}>Save</Button>
            <Button onClick={() => { setOpen(false); setRefusal(null); }}>Cancel</Button>
          </div>
        </form>
      )}
    </li>
  );
}
