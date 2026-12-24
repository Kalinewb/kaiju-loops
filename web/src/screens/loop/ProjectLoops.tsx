// "Loops" at the top of a project's page: one row per loop with what it does, when it wakes, its state and why, and one
// button, Pause or Start (a stopping loop also has Stop now, and a running loop that looks only when asked has Ask now);
// an added loop also has Change (ChangeLoop.tsx), People (who is in it, the cards of People.tsx) and, while it is paused,
// Remove; then "Add a loop". Every change acts at once and offers Undo, never a dialog. Only one form or list of people is
// open at a time. UX: what belongs to one loop sits in one box (Law of Proximity); the add form asks one of its four
// questions at a time (Hick's Law).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Words as Wording } from '../../../../shared/api.ts';
import type { LoopJob } from '../../../../shared/loop-work.ts';
import type { LoopWakes, ProjectLoopEntry, ProjectLoopsAnswer } from '../../../../shared/loops.ts';
import { defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { Choices, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button, LinkButton } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { SelectCard } from '../../components/SelectCard.tsx';
import { Words } from '../../components/Words.tsx';
import { recorded } from '../../lib/api.ts';
import { loopSaid } from '../../lib/loop-said.ts';
import { useResource } from '../../lib/resource.ts';
import { tellChange } from '../../lib/tell.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';
import { ChangeForm, MOMENTS, MomentCards, PeopleCards, Question, limitsFor, useOnce, wakesWords } from './ChangeLoop.tsx';
import type { NewJob } from './ChangeLoop.tsx';
import { changePerson } from './changePerson.ts';
import { People } from './People.tsx';
import type { PersonRow } from './People.tsx';

const DOES: Record<LoopJob, string> = {
  build: 'Builds what is planned',
  maintain: 'Fixes bugs and keeps things up to date',
  check: 'Looks around and reports',
};

const paused = (l: ProjectLoopEntry) => l.state === 'stopped' || l.state === 'setting_up';
/** Stored reasons of a stopped maintenance loop that was never started. */
const NEVER_RAN = ['loop_waits_release', 'loop_stopped_ready'];

/**
 * Says the line about ideas for a paused project: nothing runs, some loop that takes work was paused (a loop never
 * started is not), and a computer is chosen, without which no idea is turned into a task.
 */
const pausedProject = (loops: readonly ProjectLoopEntry[]) => loops.every(paused)
  && !loops.some((l) => l.reason.code === 'loop_no_machine')
  && loops.some((l) => l.state === 'stopped' && (l.job === 'build' || (l.job === 'maintain' && !NEVER_RAN.includes(l.reason.code))));

function stateChip(l: ProjectLoopEntry, ready: boolean | undefined): [Tone, string] {
  if (l.state === 'running') return ['ok', 'Running'];
  if (l.state === 'stopping') return ['warn', 'Stopping'];
  // Stored as setting up and never started, so nobody paused it. Its reason says whether it could be started.
  if (l.state === 'setting_up') return ['neutral', l.reason.code === 'loop_stopped_ready' ? 'Ready to start' : 'Not started'];
  return ['neutral', ready === false ? 'Not started' : 'Paused'];
}

/** Who is in one added loop. It is drawn only while its list is open, so nothing is asked before. */
function RowPeople({ loop }: { loop: ProjectLoopEntry }) {
  const people = useResource<{ people: PersonRow[]; choices?: Choices }>(`/api/project-loops/${encodeURIComponent(loop.id)}/people`, ['loops']);
  return (
    <div className="space-y-3 border-t border-line pt-4">
      {(people.error || !people.data) && (
        <LoadState what="the people" error={people.error} problem={people.problem}>
          {/* Its own words: the list of the Build loop's people offers "Try again". */}
          <Button className="mt-3" onClick={people.reload}>Read the people again</Button>
        </LoadState>
      )}
      {people.data && <People heading={`Who is in "${loop.name}"`} loopName={loop.name} rows={people.data.people} choices={people.data.choices}
        onChange={(id, what) => changePerson(people.data?.people.find((p) => p.id === id), id, what)} />}
    </div>
  );
}

function Row({ loop, ready, note, changing, onChange, onClose, showingPeople, onPeople }: { loop: ProjectLoopEntry; ready: boolean | undefined; note?: Wording; changing: boolean; onChange: () => void; onClose: () => void; showingPeople: boolean; onPeople: () => void }) {
  const { busy, run } = useOnce();
  const path = `/project-loops/${encodeURIComponent(loop.id)}`;
  const [tone, state] = stateChip(loop, ready);
  const running = loop.state === 'running';
  const stopping = loop.state === 'stopping';
  const noMachine = loop.reason.code === 'loop_no_machine';

  // Stop now goes away once the loop has stopped. A keyboard that was on it goes to Start.
  const wasOnStopNow = useRef(false);
  const start = useRef<HTMLButtonElement>(null);
  // Called again only when the button is taken away, while it is still on the page.
  const stopNow = useCallback((el: HTMLButtonElement | null) => () => {
    if (document.activeElement === el) wasOnStopNow.current = true;
  }, []);
  useEffect(() => {
    // Start cannot take the keyboard while it is disabled, so wait for the press to finish too.
    if (stopping || busy || !wasOnStopNow.current) return;
    wasOnStopNow.current = false;
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected) start.current?.focus();
  }, [stopping, busy]);

  // Ask now goes away while the loop has still to look. A keyboard that was on it goes to Pause.
  const canAsk = running && loop.wakes === 'on_ask' && !loop.asked;
  const wasOnAsk = useRef(false);
  const pause = useRef<HTMLButtonElement>(null);
  const askNow = useCallback((el: HTMLButtonElement | null) => () => {
    if (document.activeElement === el) wasOnAsk.current = true;
  }, []);
  useEffect(() => {
    if (canAsk || busy || !wasOnAsk.current) return;
    wasOnAsk.current = false;
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected) pause.current?.focus();
  }, [canAsk, busy]);

  const row = useRef<HTMLLIElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  /** After Save or Close the keyboard is on 'Change'. One that has gone on to something else stays there. */
  const closeForm = () => {
    const at = document.activeElement;
    if (!at || at === document.body || !at.isConnected || (row.current?.contains(at) && at.closest('form'))) change.current?.focus();
    onClose();
  };

  const move = (to: 'start' | 'stop') => run(async () => {
    const { reply, changeId } = await recorded<ProjectLoopEntry | undefined>('POST', `${path}/${to}`, {}, 'action_no_answer')
      .catch((x: unknown) => { wasOnStopNow.current = false; throw x; });
    const usual = to === 'start' ? `${loop.name} is running.`
      : reply?.state === 'stopping' ? `${loop.name} is pausing. It finishes what it has started.` : `${loop.name} is paused.`;
    tellChange(changeId, loopSaid(loop.name, reply, usual));
  });
  const ask = () => run(async () => {
    const { changeId } = await recorded('POST', `${path}/ask`, {}, 'action_no_answer')
      .catch((x: unknown) => { wasOnAsk.current = false; throw x; });
    tellChange(changeId, `${loop.name} was asked to look around.`);
  });
  const remove = () => run(async () => {
    const { changeId } = await recorded('DELETE', path, undefined, 'action_no_answer');
    tellChange(changeId, `Removed ${loop.name}.`);
  });
  return (
    <li ref={row} className="box space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold [overflow-wrap:anywhere]">{loop.name}</h3>
        <Chip tone={tone}>{state}</Chip>
      </div>
      <p className="text-mut">{DOES[loop.job]} · {wakesWords(loop.wakes, loop.wakes_arg)}</p>
      <Words t={loop.reason} />
      {note && <p className="text-mut"><Words t={note} /></p>}
      <div className="flex flex-wrap gap-2">
        {canAsk && <Button ref={askNow} disabled={busy} aria-label={`Ask now: ${loop.name}`} onClick={(e) => {
          // Noted before the button is disabled, which takes the keyboard off it.
          if (document.activeElement === e.currentTarget) wasOnAsk.current = true;
          void ask();
        }}>Ask now</Button>}
        {running && <Button ref={pause} disabled={busy} aria-label={`Pause: ${loop.name}`} onClick={() => void move('stop')}>Pause</Button>}
        {stopping && <Button ref={stopNow} disabled={busy} aria-label={`Stop now: ${loop.name}`} onClick={(e) => {
          // Noted before the button is disabled, which takes the keyboard off it.
          if (document.activeElement === e.currentTarget) wasOnStopNow.current = true;
          void move('stop');
        }}>Stop now</Button>}
        {!running && ready !== false && !noMachine && <Button ref={start} disabled={busy} aria-label={`Start: ${loop.name}`} onClick={() => void move('start')}>Start</Button>}
        {/* Named by hidden words, not by aria-label: the name still says which loop. */}
        {loop.id !== loop.project_id && <Button ref={change} className="relative" aria-expanded={changing} onClick={changing ? closeForm : onChange}>Change<span className="sr-only">: {loop.name}</span></Button>}
        {loop.id !== loop.project_id && <Button className="relative" aria-expanded={showingPeople} onClick={onPeople}>People<span className="sr-only">: {loop.name}</span></Button>}
        {paused(loop) && loop.id !== loop.project_id && <Button variant="danger" disabled={busy} aria-label={`Remove: ${loop.name}`} onClick={() => void remove()}>Remove</Button>}
      </div>
      {changing && <ChangeForm loop={loop} onClose={closeForm} />}
      {showingPeople && <RowPeople loop={loop} />}
    </li>
  );
}

// ---------- adding a loop ----------

const JOBS: { job: NewJob; title: string; line: string; name: string; usual: string }[] = [
  { job: 'maintain', title: 'Keep the app healthy', line: 'Fixes bugs and keeps things up to date, all the time it runs.', name: 'Look after', usual: 'engineer' },
  { job: 'check', title: 'Look around and report', line: 'Reads the app now and then, and files what it finds. It changes no code.', name: 'Look around', usual: 'qa-tester' },
];

/** A name no loop of the project has yet. */
function freeName(base: string, loops: readonly ProjectLoopEntry[]): string {
  let name = base;
  for (let n = 2; loops.some((l) => l.name === name); n++) name = `${base} ${n}`;
  return name;
}

type Step = 'job' | 'wakes' | 'people' | 'limits';

function AddForm({ project, loops, ready, onClose }: { project: string; loops: readonly ProjectLoopEntry[]; ready: boolean | undefined; onClose: () => void }) {
  const group = useId();
  const [job, setJob] = useState<NewJob>('maintain');
  const [wakes, setWakes] = useState<LoopWakes>('daily');
  const [chosen, setChosen] = useState<Record<NewJob, string[]>>({ maintain: [JOBS[0].usual], check: [JOBS[1].usual] });
  const [at, setAt] = useState<Step>('job');
  const [problem, setProblem] = useState<string | null>(null);
  const draft = useRef<SettingsChange>(defaultsOf('loop'));
  const [, redraw] = useState(0);
  const settings = useSettings({
    kind: 'loop', values: draft.current,
    onChange: (change) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; },
  });
  const { busy, run } = useOnce();

  const steps: Step[] = job === 'check' ? ['job', 'wakes', 'people', 'limits'] : ['job', 'people', 'limits'];
  const index = steps.indexOf(at);
  const last = index === steps.length - 1;
  const limits = limitsFor(job);
  const go = (to: Step) => { setProblem(null); setAt(to); };
  const people = chosen[job];
  const toggle = (id: string) => {
    setProblem(null);
    setChosen({ ...chosen, [job]: people.includes(id) ? people.filter((p) => p !== id) : [...people, id] });
  };

  function next() {
    if (at === 'people' && people.length === 0) { setProblem('Choose at least one person.'); return; }
    if (!last) { go(steps[index + 1]); return; }
    void add();
  }

  async function add() {
    settings.flush(limits);
    if (!settings.complete(limits)) return;
    const values = draft.current;
    const keys = limits.filter((f) => settings.shown(f)).map((f) => f.key);
    const checked = validateChange('loop', Object.fromEntries(keys.map((k) => [k, values[k]])));
    if (!checked.ok) return;
    const engineers = Number(checked.change.engineers_max ?? 1);
    const base = JOBS.find((j) => j.job === job)!.name;
    await run(async () => {
      const name = freeName(base, loops);
      const { changeId } = await recorded('POST', `/projects/${encodeURIComponent(project)}/loops`, {
        name, job, ...(job === 'check' ? { wakes } : {}), ...checked.change,
        people: people.map((template) => ({ template, count: template === 'engineer' ? Math.max(1, engineers) : 1 })),
      }, 'action_no_answer');
      const next = ready === false ? 'Finish the setup, then start it.'
        : loops.some((l) => l.reason.code === 'loop_no_machine') ? 'Choose a machine, then start it.' : 'Press Start when you want it to run.';
      tellChange(changeId, `Added ${name}. It is paused. ${next}`);
      onClose();
    });
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a loop" onSubmit={(e) => { e.preventDefault(); next(); }}>
      {at === 'job' && (
        <Question title="What should it do?">
          {JOBS.map((j) => <SelectCard key={j.job} name={`${group}-job`} value={j.job} checked={job === j.job} title={j.title} onSelect={() => setJob(j.job)}>{j.line}</SelectCard>)}
        </Question>
      )}
      {at === 'wakes' && (
        <Question title="When does it wake?">
          <MomentCards cards={MOMENTS} chosen={MOMENTS.find((m) => m.wakes === wakes)!} onSelect={(m) => setWakes(m.wakes)} />
        </Question>
      )}
      {at === 'people' && (
        <Question title="Who is in it?">
          <PeopleCards job={job} ticked={(id) => people.includes(id)} onToggle={toggle} />
        </Question>
      )}
      {at === 'people' && job === 'maintain' && <p className="text-mut">Testers and auditors look around at a moment you choose. Add a loop that looks around for them.</p>}
      {at === 'limits' && (
        <div className="space-y-4">
          <h3 className="text-lg font-medium">How much may it use?</h3>
          <FieldList fields={limits} settings={settings} />
        </div>
      )}
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); next(); }}>{last ? 'Add' : 'Next'}</Button>
        {index > 0 && <Button onClick={() => go(steps[index - 1])}>Back</Button>}
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

/** What is open: 'Add a loop', or for one loop its 'Change' form or the list of its people. */
type Open = 'add' | { id: string; what: 'change' | 'people' } | null;
const isOpen = (open: Open, id: string, what: 'change' | 'people') => typeof open === 'object' && open?.id === id && open.what === what;

/**
 * `ready` says whether the project's setup is finished; undefined while that is not known. `onChooseMachine` is given
 * only while a finished project has no machine: it leads to the list further down the page. `startNote` is what the setup
 * left unsent, as the server says it; it stands in the Build loop's row.
 */
export function ProjectLoops({ project, ready, startNote, onChooseMachine }: { project: string; ready: boolean | undefined; startNote?: Wording; onChooseMachine?: () => void }) {
  const heading = useId();
  const answer = useResource<ProjectLoopsAnswer>(`/api/projects/${encodeURIComponent(project)}/loops`, ['loops', 'machines']);
  const [open, setOpen] = useState<Open>(null);
  const loops = answer.data?.loops;
  // A form that another one has replaced while it was saving closes nothing.
  const close = (id: string) => setOpen((now) => (isOpen(now, id, 'change') ? null : now));
  // The form or list goes with its row, and does not come back by itself when Undo brings the loop back.
  const gone = typeof open === 'object' && open !== null && !!loops && !loops.some((l) => l.id === open.id);
  useEffect(() => { if (gone) setOpen(null); }, [gone]);
  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 id={heading} className="text-lg">Loops</h2>
      {/* The next step stands where the rows say what is missing (Law of Proximity), once for all of them. */}
      {onChooseMachine && <Button onClick={onChooseMachine}>Choose a machine</Button>}
      {ready === false && <LinkButton to={`/setup?project=${encodeURIComponent(project)}`}>Finish the setup</LinkButton>}
      {(answer.error || !loops) && (
        <LoadState what="the loops" error={answer.error} problem={answer.problem}>
          {/* Its own words: this section is above others that offer "Try again" too. */}
          <Button className="mt-3" onClick={answer.reload}>Read the loops again</Button>
        </LoadState>
      )}
      {loops && (
        <>
          {ready && pausedProject(loops) && <p>All loops are paused. New ideas are still turned into tasks, which uses a little.</p>}
          <ul className="space-y-3">{loops.map((l) => <Row key={l.id} loop={l} ready={ready} note={l.id === l.project_id ? startNote : undefined} changing={isOpen(open, l.id, 'change')} onChange={() => setOpen({ id: l.id, what: 'change' })} onClose={() => close(l.id)}
            showingPeople={isOpen(open, l.id, 'people')} onPeople={() => setOpen(isOpen(open, l.id, 'people') ? null : { id: l.id, what: 'people' })} />)}</ul>
          {open === 'add'
            ? <AddForm project={project} loops={loops} ready={ready} onClose={() => setOpen((now) => (now === 'add' ? null : now))} />
            : <Button onClick={() => setOpen('add')}>Add a loop</Button>}
        </>
      )}
    </section>
  );
}
