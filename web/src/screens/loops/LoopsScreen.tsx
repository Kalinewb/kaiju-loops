// Loops: one card per project with its loop's state and why, and the one button that moves it on. Start and Stop act at
// once and offer Undo (no confirmation). A project with no machine says so and offers the choice, saved like any setting.
// "No machine has joined yet" is said only once the list of machines has been read; before that the card says why not.
// AI providers and machines have their own pages; Loops links to each with one line of how it stands (Chunking, Hick's Law).
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { LoopEntry, LoopsAnswer, ProjectLoopEntry, ProjectLoopsAnswer } from '../../../../shared/loops.ts';
import type { MachineEntry, MachinesAnswer } from '../../../../shared/machines.ts';
import type { ProviderEntry, ProvidersAnswer } from '../../../../shared/providers.ts';
import type { Option } from '../../../../shared/setup-schema.ts';
import { Button, LinkButton } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { SampleNote } from '../../components/SampleNote.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { useHandOver } from '../../lib/hand-over.ts';
import { loopSaid } from '../../lib/loop-said.ts';
import { useResource, type Snapshot } from '../../lib/resource.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';
import { Page } from '../Page.tsx';
import { Machines } from './Machines.tsx';
import type { AddMachinePlace } from './Machines.tsx';
import { Providers } from './Providers.tsx';

const STAGE: Record<LoopEntry['stage'], string> = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };

const canStart = (l: LoopEntry) => l.setup_state === 'ready' && !!l.machine && (l.state === 'setting_up' || l.state === 'stopped');

/** One change: sent through `recorded`, so the connection, the sign-in and every list follow. A refusal is shown in the server's words, in both wordings. */
async function change(method: string, path: string, body: unknown, saying: string | ((reply: LoopEntry | undefined) => string), setBusy: (b: boolean) => void) {
  setBusy(true);
  try {
    const { reply, changeId } = await recorded<LoopEntry | undefined>(method, path, body, 'action_no_answer');
    tellChange(changeId, typeof saying === 'function' ? saying(reply) : saying);
  } catch (x) { tellRefusal(x); rereadIfUnanswered(x); }
  finally { setBusy(false); }
}

/** The machines to choose from. `list` is undefined until it has been read once; a later failed read keeps it. */
interface Machinery { list: Option[] | undefined; problem: Snapshot<unknown>['problem']; reading: boolean; retry: () => void }

/**
 * A list that could not be read: the line, the server's reason and 'Try again', which waits while the new read runs.
 * `about` is the id of the card's heading: every control in a card is described by it, as each card repeats their names.
 */
function Unread({ role, line, about, problem, reading, retry }: { role: 'alert' | 'status'; line: string; about: string; problem: NonNullable<Machinery['problem']>; reading: boolean; retry: () => void }) {
  return (
    <div className="space-y-2">
      <div role={role}>
        <p>{line}</p>
        <p><Said {...problem} about={about} /></p>
      </div>
      <Button aria-describedby={about} disabled={reading} onClick={retry}>Try again</Button>
    </div>
  );
}

/**
 * "Runs on" for a project with no machine, or what stands in its place: still looking, could not be read, none joined.
 * The read is one for all cards, so only the card with `announce` announces it: the search as a status, a failure as an alert.
 * Where none has joined, the card offers the way to 'Add a machine' on the machines page (Fitts's Law).
 */
function MachineChoice({ loop, about, announce, machines: { list, problem, reading, retry }, toAddMachine, busy, setBusy, note }: { note: () => void; loop: LoopEntry; about: string; announce: boolean; machines: Machinery; toAddMachine: () => void; busy: boolean; setBusy: (b: boolean) => void }) {
  if (!list) {
    if (!problem) return <p role={announce ? 'status' : undefined} className="text-mut">Looking for your machines…</p>;
    return <Unread role={announce ? 'alert' : 'status'} line="The machines could not be read." about={about} problem={problem} reading={reading} retry={retry} />;
  }
  if (!list.length) {
    return (
      <div className="space-y-2">
        <p className="text-mut">No machine has joined yet. Add one, then choose it here.</p>
        <Button aria-describedby={about} onClick={toAddMachine}>Go to "Add a machine"</Button>
      </div>
    );
  }
  const id = `${about}-machine`;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block font-medium">Runs on</label>
      <select id={id} aria-describedby={about} value="" disabled={busy}
        onChange={(e) => e.target.value && (note(), void change('PATCH', `/projects/${encodeURIComponent(loop.project_id)}`, { machine_id: e.target.value }, `${loop.name} now runs on ${list.find((m) => m.value === e.target.value)?.label ?? 'that machine'}.`, setBusy))}>
        <option value="">Choose a machine</option>
        {list.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
      </select>
    </div>
  );
}

/**
 * What the loops besides Build are counted as, in the order the line names them. Each is found by the key: the state of a
 * loop that is running or stopping, or the reason of a stopped one. A stopped loop whose reason is not here is paused.
 */
const OTHER_LOOPS: [key: string, words: string][] = [
  ['running', 'running'],
  ['stopping', 'stopping'],
  ['paused', 'paused'],
  ['loop_stopped_ready', 'ready to start'],
  ['loop_finished', 'finished'],
  ['loop_setting_up', 'not started yet'],
  ['loop_waits_release', 'off until the first release'],
  ['loop_no_machine', 'waiting for a machine'],
];

const countedAs = (l: ProjectLoopEntry) => {
  const key = l.state === 'running' || l.state === 'stopping' ? l.state : l.reason.code;
  return OTHER_LOOPS.some(([k]) => k === key) ? key : 'paused';
};

/**
 * The line for the loops of a project besides Build, e.g. '3 more loops: 1 running, 1 paused, 1 finished'; nothing when
 * there is none. A loop that is running or stopping counts by its state. A stopped one is called paused only when it is
 * not ready to start, finished, not started yet, off until the first release or waiting for a machine: nobody paused those.
 * A list that was never read is said to be unread, as a status because every card can say it at once.
 */
function MoreLoops({ project, about }: { project: string; about: string }) {
  const { data, problem, refreshing, reload } = useResource<ProjectLoopsAnswer>(`/api/projects/${encodeURIComponent(project)}/loops`, ['loops']);
  if (!data) {
    return problem && <Unread role="status" line="The other loops of this project could not be read." about={about} problem={problem} reading={refreshing} retry={reload} />;
  }
  const more = data.loops.filter((l) => l.id !== l.project_id);
  if (!more.length) return null;
  const keys = more.map(countedAs);
  const counts = OTHER_LOOPS.map(([key, words]) => ({ n: keys.filter((k) => k === key).length, words }))
    .filter((c) => c.n).map((c) => `${c.n} ${c.words}`).join(', ');
  return <p className="text-mut">{`${more.length} more ${more.length === 1 ? 'loop' : 'loops'}: ${counts}`}</p>;
}

function LoopCard({ loop, first, announce, machines, toAddMachine }: { loop: LoopEntry; first: boolean; announce: boolean; machines: Machinery; toAddMachine: () => void }) {
  const [busy, setBusy] = useState(false);
  // A pressed control leaves the page once the list says what it did, so the keyboard goes to the card's next step:
  // where the person already is (Law of Proximity, Fitts's Law).
  const keep = useHandOver();
  const title = useRef<HTMLHeadingElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const finish = useRef<HTMLAnchorElement>(null);
  const nextStep = () => {
    const step = start.current ?? stop.current ?? finish.current;
    // A button is off only while the request runs, so it is waited for.
    return step ? (step.matches(':disabled') ? undefined : step) : title.current;
  };
  const pressed = useRef<HTMLElement | null>(null);
  /** Called before the request disables the control, which in a browser takes the keyboard off it. */
  const note = () => {
    pressed.current = document.activeElement as HTMLElement | null;
    keep(nextStep);
  };
  // A control that is still there after the request (Stop that is now Stop now, or a refusal) gets the keyboard back.
  useEffect(() => {
    if (busy) return;
    const was = pressed.current;
    pressed.current = null;
    const at = document.activeElement;
    if (was?.isConnected && (!at || at === document.body)) was.focus();
  }, [busy]);
  const base = `/loops/${encodeURIComponent(loop.project_id)}`;
  const heading = `loop-${loop.project_id}`;
  const running = loop.state === 'running' || loop.state === 'stopping';
  const team = [loop.preset, loop.goal, loop.engineers_max > 0 ? `${loop.engineers_max} ${loop.engineers_max === 1 ? 'engineer' : 'engineers'}` : null].filter(Boolean).join(' · ');
  return (
    <li>
      <section aria-labelledby={heading} className="box space-y-3 p-5">
        <h2 id={heading} ref={title} tabIndex={-1} className="text-lg">{loop.name}</h2>
        <p className="text-mut">{STAGE[loop.stage]}{loop.machine ? ` · Runs on ${loop.machine}` : ''}</p>
        {team && <p className="text-mut">{team}</p>}
        {loop.ramp && <Words t={loop.ramp} about={heading} />}
        <Words t={loop.reason} about={heading} />
        <MoreLoops project={loop.project_id} about={heading} />
        {!loop.machine && (
          <div className="space-y-2">
            <p>No machine is chosen for this project yet.</p>
            <MachineChoice loop={loop} about={heading} announce={announce} machines={machines} toAddMachine={toAddMachine} busy={busy} setBusy={setBusy} note={note} />
          </div>
        )}
        {/* What the setup left unsent is said where the loop is started (Zeigarnik Effect). */}
        {loop.start_note && <p className="text-mut"><Words t={loop.start_note} about={heading} /></p>}
        <div className="flex flex-wrap gap-2">
          {loop.setup_state !== 'ready' && <LinkButton ref={finish} aria-describedby={heading} to={`/setup?project=${encodeURIComponent(loop.project_id)}`}>Finish the setup</LinkButton>}
          {canStart(loop) && <Button ref={start} aria-describedby={heading} variant={first ? 'filled' : 'plain'} disabled={busy} onClick={() => (note(), void change('POST', `${base}/start`, {}, (r) => loopSaid(loop.name, r, `${loop.name} is running.`), setBusy))}>Start</Button>}
          {running && <Button ref={stop} aria-describedby={heading} disabled={busy} onClick={() => (note(), void change('POST', `${base}/stop`, {}, (r) => loopSaid(loop.name, r, r?.state === 'stopping' ? `${loop.name} is stopping. It finishes what it has started.` : `${loop.name} is stopped.`), setBusy))}>{loop.state === 'stopping' ? 'Stop now' : 'Stop'}</Button>}
          <LinkButton aria-describedby={heading} to={`/loop/${encodeURIComponent(loop.project_id)}`}>Open loop</LinkButton>
        </div>
      </section>
    </li>
  );
}

const needsAttention = {
  provider: (p: ProviderEntry) => !p.connected || p.status.code === 'provider_needs_model',
  // Asleep is not counted: its work goes on when it wakes.
  machine: (m: MachineEntry) => m.state === 'offline' || !!(m.outdated || m.limits || m.leftovers),
};

/** How many there are and whether one needs a look, in one line. `list` is undefined until it has been read once. */
function standing<T>(list: T[] | undefined, failed: boolean, one: string, needs: (x: T) => boolean): string {
  if (!list) return failed ? 'It could not be read.' : 'Looking…';
  if (!list.length) return 'None yet.';
  const n = list.filter(needs).length;
  const attention = n ? `${n} ${n === 1 ? 'needs' : 'need'} attention.` : 'Nothing needs attention.';
  return `${list.length} ${list.length === 1 ? one : `${one}s`}. ${attention}`;
}

function PageLink({ to, name, line }: { to: string; name: string; line: string }) {
  return (
    <li>
      <Link to={to} className="box block min-h-target p-5 no-underline hover:border-fg">
        <span className="block text-lg underline">{name}</span>
        <span className="block text-mut">{line}</span>
      </Link>
    </li>
  );
}

function PageLinks() {
  const providers = useResource<ProvidersAnswer>('/api/providers', ['loops']);
  const machines = useResource<MachinesAnswer>('/api/machines', ['machines', 'loops']);
  return (
    <ul className="space-y-4">
      <PageLink to="/loops/providers" name="AI providers" line={standing(providers.data?.providers, !!providers.error, 'AI provider', needsAttention.provider)} />
      <PageLink to="/loops/machines" name="Machines" line={standing(machines.data?.machines, !!machines.error, 'machine', needsAttention.machine)} />
    </ul>
  );
}

/** What a card's way to 'Add a machine' takes along, so that the machines page opens the line at once. */
const ADD_MACHINE = { addMachine: true };

export function LoopsScreen() {
  const loops = useResource<LoopsAnswer>('/api/loops', ['loops', 'machines']);
  const projects = useResource<{ choices: { machines: Option[] } }>('/api/projects', ['loops', 'machines']);
  const navigate = useNavigate();
  const toAddMachine = () => navigate('/loops/machines', { state: ADD_MACHINE });
  const list = loops.data?.loops ?? [];
  const machines: Machinery = { list: projects.data ? projects.data.choices?.machines ?? [] : undefined, problem: projects.problem, reading: projects.refreshing, retry: projects.reload };
  const firstStart = list.findIndex(canStart);
  const firstWithoutMachine = list.findIndex((l) => !l.machine);

  if (loops.state === 'loading' || loops.state === 'error') {
    return <Page title="Loops"><LoadState error={loops.error} problem={loops.problem} onRetry={loops.reload} /></Page>;
  }
  if (!list.length) {
    return (
      <Page title="Loops">
        <EmptyState title="No loops yet." action={<LinkButton variant="filled" to="/setup">Add a project</LinkButton>}>
          A loop is a team working on one project. Each project starts with one, and you can add more.
        </EmptyState>
        <PageLinks />
      </Page>
    );
  }
  return (
    <Page title="Loops">
      <SampleNote />
      <ul className="space-y-4">
        {list.map((l, i) => <LoopCard key={l.project_id} loop={l} first={i === firstStart} announce={i === firstWithoutMachine} machines={machines} toAddMachine={toAddMachine} />)}
      </ul>
      <LinkButton variant={firstStart < 0 ? 'filled' : 'plain'} to="/setup">Add a project</LinkButton>
      <PageLinks />
    </Page>
  );
}

/** A page reached from Loops: its heading, the way back, and its one section. */
function FromLoops({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Page title={title}>
      <Link to="/loops" className="inline-flex min-h-target items-center underline">Back to Loops</Link>
      <SampleNote />
      {children}
    </Page>
  );
}

export function ProvidersScreen() {
  return <FromLoops title="AI providers"><Providers /></FromLoops>;
}

export function MachinesScreen() {
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const addMachine = useRef<AddMachinePlace>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (!(state as typeof ADD_MACHINE | null)?.addMachine || opened.current) return;
    opened.current = true;
    // The person asked for a machine on the card, so the section's own button is pressed for them: show() gives it the
    // keyboard, and the line to run takes the keyboard over when it arrives.
    addMachine.current?.show();
    (document.activeElement as HTMLElement | null)?.click();
    // Taken off this history entry, so that loading the page again or coming Back makes no second code.
    navigate(pathname, { replace: true, state: null });
  }, []);
  return <FromLoops title="Machines"><Machines placeRef={addMachine} /></FromLoops>;
}
