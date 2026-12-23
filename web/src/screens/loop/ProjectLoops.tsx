// "Loops" at the top of a project's page: one row per loop with what it does, when it wakes, its state and why, and one
// button, Pause or Start (a stopping loop also has Stop now); then "Add a loop". Every change acts at once and offers Undo, never a dialog. UX: what belongs
// to one loop sits in one box (Law of Proximity); the form asks one of its four questions at a time (Hick's Law).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { LoopJob } from '../../../../shared/loop-work.ts';
import type { LoopWakes, ProjectLoopEntry, ProjectLoopsAnswer } from '../../../../shared/loops.ts';
import { PERSON_TEMPLATES } from '../../../../shared/presets.ts';
import { SETUP, defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { SelectCard } from '../../components/SelectCard.tsx';
import { Words } from '../../components/Words.tsx';
import { recorded } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';

const DOES: Record<LoopJob, string> = {
  build: 'Builds what is planned',
  maintain: 'Fixes bugs and keeps things up to date',
  check: 'Looks around and reports',
};

/** When a loop wakes, as the end of its row's line. */
function wakesWords(wakes: LoopWakes, n: number | null): string {
  switch (wakes) {
    case 'always': return 'all the time';
    case 'every_change': return 'after every change';
    case 'every_n_merges': return `after every ${n ?? 5} merged changes`;
    case 'daily': return 'daily';
    case 'on_ask': return 'only when you ask';
    case 'queue_low': return 'when there is little left to build';
    case 'ideas_low': return 'when ideas run low';
    case 'every_minutes': return `every ${n ?? 10} minutes`;
  }
}

const paused = (l: ProjectLoopEntry) => l.state === 'stopped' || l.state === 'setting_up';

function stateChip(l: ProjectLoopEntry, ready: boolean | undefined): [Tone, string] {
  if (l.state === 'running') return ['ok', 'Running'];
  if (l.state === 'stopping') return ['warn', 'Stopping'];
  return ['neutral', ready === false ? 'Not started' : 'Paused'];
}

/** Sends one change for a row or the form. The ref stops a second press before the screen has drawn again. */
function useOnce() {
  const going = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (send: () => Promise<void>) => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    try { await send(); } catch (x) { tellRefusal(x); }
    finally { going.current = false; setBusy(false); }
  };
  return { busy, run };
}

function Row({ loop, ready }: { loop: ProjectLoopEntry; ready: boolean | undefined }) {
  const { busy, run } = useOnce();
  const path = `/project-loops/${encodeURIComponent(loop.id)}`;
  const [tone, state] = stateChip(loop, ready);
  const running = loop.state === 'running';
  const stopping = loop.state === 'stopping';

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

  const move = (to: 'start' | 'stop') => run(async () => {
    const { reply, changeId } = await recorded<ProjectLoopEntry | undefined>('POST', `${path}/${to}`, {})
      .catch((x: unknown) => { wasOnStopNow.current = false; throw x; });
    const said = to === 'stop'
      ? (reply?.state === 'stopping' ? `${loop.name} is pausing. It finishes what it has started.` : `${loop.name} is paused.`)
      : (reply?.reason.code === 'loop_sample_still' ? `${loop.name}: ${reply.reason.plain}` : `${loop.name} is running.`);
    tellChange(changeId, said);
  });
  const remove = () => run(async () => {
    const { changeId } = await recorded('DELETE', path);
    tellChange(changeId, `Removed ${loop.name}.`);
  });
  return (
    <li className="box space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold [overflow-wrap:anywhere]">{loop.name}</h3>
        <Chip tone={tone}>{state}</Chip>
      </div>
      <p className="text-mut">{DOES[loop.job]} · {wakesWords(loop.wakes, loop.wakes_arg)}</p>
      <Words t={loop.reason} />
      <div className="flex flex-wrap gap-2">
        {running && <Button disabled={busy} aria-label={`Pause: ${loop.name}`} onClick={() => void move('stop')}>Pause</Button>}
        {stopping && <Button ref={stopNow} disabled={busy} aria-label={`Stop now: ${loop.name}`} onClick={(e) => {
          // Noted before the button is disabled, which takes the keyboard off it.
          if (document.activeElement === e.currentTarget) wasOnStopNow.current = true;
          void move('stop');
        }}>Stop now</Button>}
        {!running && ready !== false && <Button ref={start} disabled={busy} aria-label={`Start: ${loop.name}`} onClick={() => void move('start')}>Start</Button>}
        {paused(loop) && loop.id !== loop.project_id && <Button variant="danger" disabled={busy} aria-label={`Remove: ${loop.name}`} onClick={() => void remove()}>Remove</Button>}
      </div>
    </li>
  );
}

// ---------- adding a loop ----------

type NewJob = Exclude<LoopJob, 'build'>;

const JOBS: { job: NewJob; title: string; line: string; name: string; usual: string }[] = [
  { job: 'maintain', title: 'Keep the app healthy', line: 'Fixes bugs and keeps things up to date, all the time it runs.', name: 'Look after', usual: 'engineer' },
  { job: 'check', title: 'Look around and report', line: 'Reads the app now and then, and files what it finds. It changes no code.', name: 'Look around', usual: 'qa-tester' },
];

// 'only when you ask' is left out: nothing on a screen can ask a loop yet, so it would never wake.
const MOMENTS: { wakes: LoopWakes; title: string }[] = [
  { wakes: 'daily', title: 'Once a day' },
  { wakes: 'every_change', title: 'After every change' },
  { wakes: 'every_n_merges', title: 'After every 5 merged changes' },
  { wakes: 'queue_low', title: 'When there is little left to build' },
  { wakes: 'ideas_low', title: 'When ideas run low' },
];

/** The project has its own lead and product manager, so no added loop gets one. */
const PROJECTS_OWN = ['lead', 'product-manager', 'custom'];

/**
 * The ready-made people a loop with this job can use. A checking loop only wakes people who read or file tasks, and such
 * people work in no other loop.
 */
const peopleFor = (job: NewJob) => Object.entries(PERSON_TEMPLATES).filter(([id, t]) =>
  !PROJECTS_OWN.includes(id) && (job === 'maintain' ? t.may === 'code' || id === 'reviewer' : t.may !== 'code' && id !== 'reviewer'));

const LIMITS = SETUP.loop.fields.filter((f) => ['goal', 'week_share', 'engineers_max'].includes(f.key));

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
  // Engineers build, and a checking loop builds nothing.
  const limits = job === 'check' ? LIMITS.filter((f) => f.key !== 'engineers_max') : LIMITS;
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
      });
      tellChange(changeId, `Added ${name}. It is paused. ${ready === false ? 'Finish the setup, then start it.' : 'Press Start when you want it to run.'}`);
      onClose();
    });
  }

  const question = (title: string, children: ReactNode) => (
    <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
      <legend className="p-0 text-lg font-medium">{title}</legend>
      <div className="grid gap-3 wide:grid-cols-2">{children}</div>
    </fieldset>
  );

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a loop" onSubmit={(e) => { e.preventDefault(); next(); }}>
      {at === 'job' && question('What should it do?', JOBS.map((j) => (
        <SelectCard key={j.job} name={`${group}-job`} value={j.job} checked={job === j.job} title={j.title} onSelect={() => setJob(j.job)}>{j.line}</SelectCard>
      )))}
      {at === 'wakes' && question('When does it wake?', MOMENTS.map((m) => (
        <SelectCard key={m.wakes} name={`${group}-wakes`} value={m.wakes} checked={wakes === m.wakes} title={m.title} onSelect={() => setWakes(m.wakes)} />
      )))}
      {at === 'people' && question('Who is in it?', peopleFor(job).map(([id, t]) => (
        <label key={id} className="box flex min-h-target cursor-pointer items-start gap-3 p-3 has-checked:border-acc has-checked:bg-accs has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-acc">
          <input type="checkbox" className="mt-1" checked={people.includes(id)} onChange={() => toggle(id)} />
          <span><span className="block font-medium">{t.name}</span><span className="block text-mut">{t.job_line}</span></span>
        </label>
      )))}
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

/** `ready` says whether the project's setup is finished; undefined while that is not known. */
export function ProjectLoops({ project, ready }: { project: string; ready: boolean | undefined }) {
  const heading = useId();
  const answer = useResource<ProjectLoopsAnswer>(`/api/projects/${encodeURIComponent(project)}/loops`, ['loops', 'machines']);
  const [open, setOpen] = useState(false);
  const loops = answer.data?.loops;
  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 id={heading} className="text-lg">Loops</h2>
      {(answer.error || !loops) && (
        <LoadState what="the loops" error={answer.error} problem={answer.problem}>
          {/* Its own words: this section is above others that offer "Try again" too. */}
          <Button className="mt-3" onClick={answer.reload}>Read the loops again</Button>
        </LoadState>
      )}
      {loops && (
        <>
          {ready && loops.length > 0 && loops.every(paused) && <p>All loops are paused. New ideas are still turned into tasks, which uses a little.</p>}
          <ul className="space-y-3">{loops.map((l) => <Row key={l.id} loop={l} ready={ready} />)}</ul>
          {open
            ? <AddForm project={project} loops={loops} ready={ready} onClose={() => setOpen(false)} />
            : <Button onClick={() => setOpen(true)}>Add a loop</Button>}
        </>
      )}
    </section>
  );
}
