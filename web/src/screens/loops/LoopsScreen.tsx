// Loops: one card per project with its loop's state and why, and the one button that moves it on. Start and Stop act at
// once and offer Undo (no confirmation). A project with no machine says so and offers the choice, saved like any setting.
import { useState } from 'react';
import type { LoopEntry, LoopsAnswer } from '../../../../shared/loops.ts';
import type { Option } from '../../../../shared/setup-schema.ts';
import { Button, LinkButton } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Words } from '../../components/Words.tsx';
import { recorded } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { Machines } from './Machines.tsx';
import { Providers } from './Providers.tsx';

const STAGE: Record<LoopEntry['stage'], string> = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };

const canStart = (l: LoopEntry) => l.setup_state === 'ready' && !!l.machine && (l.state === 'setting_up' || l.state === 'stopped');

/** One change: sent through `recorded`, so the connection, the sign-in and every list follow. A refusal is shown in the server's words. */
async function change(method: string, path: string, body: unknown, saying: string | ((reply: LoopEntry | undefined) => string), setBusy: (b: boolean) => void) {
  setBusy(true);
  try {
    const { reply, changeId } = await recorded<LoopEntry | undefined>(method, path, body);
    const said = typeof saying === 'function' ? saying(reply) : saying;
    if (changeId) offerUndo(said, () => undoChange(changeId));
    else toast(said);
  } catch (x) { toast((x as Error).message, { tone: 'bad' }); }
  finally { setBusy(false); }
}

function LoopCard({ loop, first, machines }: { loop: LoopEntry; first: boolean; machines: Option[] }) {
  const [busy, setBusy] = useState(false);
  const base = `/loops/${encodeURIComponent(loop.project_id)}`;
  const heading = `loop-${loop.project_id}`;
  const running = loop.state === 'running' || loop.state === 'stopping';
  const team = [loop.preset, loop.goal, loop.engineers_max > 0 ? `${loop.engineers_max} ${loop.engineers_max === 1 ? 'engineer' : 'engineers'}` : null].filter(Boolean).join(' · ');
  return (
    <li>
      <section aria-labelledby={heading} className="box space-y-3 p-5">
        <h2 id={heading} className="text-lg">{loop.name}</h2>
        <p className="text-mut">{STAGE[loop.stage]}{loop.machine ? ` · Runs on ${loop.machine}` : ''}</p>
        {team && <p className="text-mut">{team}</p>}
        {loop.ramp && <Words t={loop.ramp} />}
        <Words t={loop.reason} />
        {!loop.machine && (
          <div className="space-y-2">
            <p>No machine is chosen for this project yet.</p>
            {machines.length === 0 ? <p className="text-mut">No machine has joined yet. Add one, then choose it here.</p> : (
              <div className="space-y-1">
                <label htmlFor={`${heading}-machine`} className="block font-medium">Runs on</label>
                <select id={`${heading}-machine`} value="" disabled={busy}
                  onChange={(e) => e.target.value && void change('PATCH', `/projects/${encodeURIComponent(loop.project_id)}`, { machine_id: e.target.value }, `${loop.name} now runs on ${machines.find((m) => m.value === e.target.value)?.label ?? 'that machine'}.`, setBusy)}>
                  <option value="">Choose a machine</option>
                  {machines.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </div>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {loop.setup_state !== 'ready' && <LinkButton to="/setup">Finish the setup</LinkButton>}
          {canStart(loop) && <Button variant={first ? 'filled' : 'plain'} disabled={busy} onClick={() => void change('POST', `${base}/start`, {}, `${loop.name} is running.`, setBusy)}>Start</Button>}
          {running && <Button disabled={busy} onClick={() => void change('POST', `${base}/stop`, {}, (r) => (r?.state === 'stopping' ? `${loop.name} is stopping. It finishes what it has started.` : `${loop.name} is stopped.`), setBusy)}>Stop</Button>}
          <LinkButton to={`/loop/${encodeURIComponent(loop.project_id)}`}>Open loop</LinkButton>
        </div>
      </section>
    </li>
  );
}

export function LoopsScreen() {
  const loops = useResource<LoopsAnswer>('/api/loops', ['loops', 'machines']);
  const projects = useResource<{ choices: { machines: Option[] } }>('/api/projects', ['loops', 'machines']);
  const list = loops.data?.loops ?? [];
  const machines = projects.data?.choices?.machines ?? [];
  const firstStart = list.findIndex(canStart);

  if (loops.state === 'loading' || loops.state === 'error') {
    return <Page title="Loops"><LoadState error={loops.error} onRetry={loops.reload} /></Page>;
  }
  if (!list.length) {
    return (
      <Page title="Loops">
        <EmptyState title="No loops yet." action={<LinkButton variant="filled" to="/setup">Add a project</LinkButton>}>
          A loop is a team working on one project. Each project you add gets one.
        </EmptyState>
        <Providers />
        <Machines />
      </Page>
    );
  }
  return (
    <Page title="Loops">
      <ul className="space-y-4">
        {list.map((l, i) => <LoopCard key={l.project_id} loop={l} first={i === firstStart} machines={machines} />)}
      </ul>
      <Providers />
      <Machines />
      <LinkButton variant={firstStart < 0 ? 'filled' : 'plain'} to="/setup">Add a project</LinkButton>
    </Page>
  );
}
