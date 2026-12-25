// How a project is tested: the quick checks, the whole-project checks and the time limit. Both modes read the summary;
// Advanced mode lists the commands and Change opens an inline form (never a dialog) that saves with Undo.
// UX: Jakob's law (a plain settings form); Undo instead of confirmation; every target is 44 px (Fitts's law).
import { useId, useState } from 'react';
import type { CheckSpec } from '../../../../shared/runner-api.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

interface Answer { static: CheckSpec[]; full: CheckSpec[]; timeout_s: number; install?: string }

const BAD_MINUTES = 'The time limit must be a whole number of minutes from 1 to 360. Nothing was changed.';
const minutesOf = (s: number) => Math.max(1, Math.round(s / 60));
const linesOf = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);
/** Each line keeps the stored expect of the same command, otherwise it must exit 0. */
const specsOf = (text: string, stored: CheckSpec[]): CheckSpec[] =>
  linesOf(text).map((cmd) => ({ cmd, expect: stored.find((c) => c.cmd === cmd)?.expect ?? 'exit0' }));
const same = (a: CheckSpec[], b: CheckSpec[]) => a.length === b.length && a.every((c, i) => c.cmd === b[i]!.cmd && c.expect === b[i]!.expect);

function Form({ stored, path, onClose, onSaved }: { stored: Answer; path: string; onClose: () => void; onSaved: () => void }) {
  const [quick, setQuick] = useState(stored.static.map((c) => c.cmd).join('\n'));
  const [whole, setWhole] = useState(stored.full.map((c) => c.cmd).join('\n'));
  const [minutes, setMinutes] = useState(String(minutesOf(stored.timeout_s)));
  const [install, setInstall] = useState(stored.install ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof bothWords> | null>(null);

  async function save() {
    const typed = minutes.trim();
    const n = Number(typed);
    if (!/^\d+$/.test(typed) || n < 1 || n > 360) { setProblem({ plain: BAD_MINUTES, tech: BAD_MINUTES }); return; }
    const body: Record<string, unknown> = {};
    const nextQuick = specsOf(quick, stored.static);
    const nextWhole = specsOf(whole, stored.full);
    if (!same(nextQuick, stored.static)) body.static = nextQuick;
    if (!same(nextWhole, stored.full)) body.full = nextWhole;
    if (n !== minutesOf(stored.timeout_s)) body.timeout_s = n * 60;
    if (install.trim() !== (stored.install ?? '')) body.install = install.trim();
    setProblem(null);
    if (Object.keys(body).length === 0) { toast('Nothing was changed.'); onClose(); return; }
    setBusy(true);
    try {
      const { changeId } = await recorded('PATCH', path, body, 'action_no_answer');
      if (changeId) offerUndo('How it is tested is saved.', () => undoChange(changeId));
      else toast('Nothing was changed.');
      onClose();
      onSaved();
    } catch (x) {
      setProblem(bothWords(x));
      setBusy(false);
      rereadIfUnanswered(x);
    }
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Test settings" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="Quick checks, one command per line">
        {(c) => <textarea {...c} rows={4} className="mono w-full rounded-ui border border-field bg-panel px-3 py-2" value={quick} onChange={(e) => setQuick(e.target.value)} />}
      </Field>
      <Field label="Whole-project checks, one command per line">
        {(c) => <textarea {...c} rows={4} className="mono w-full rounded-ui border border-field bg-panel px-3 py-2" value={whole} onChange={(e) => setWhole(e.target.value)} />}
      </Field>
      <Field label="A test run stops after (minutes)">
        {(c) => <input {...c} type="number" min={1} max={360} step={1} className="min-h-target w-full rounded-ui border border-field bg-panel px-3" value={minutes} onChange={(e) => setMinutes(e.target.value)} />}
      </Field>
      <Field label="How are its packages installed?" hint="Runs with internet, before the work starts and again when a change adds or alters packages. Everything else runs without.">
        {(c) => <input {...c} type="text" spellCheck={false} autoCapitalize="none" autoCorrect="off" className="mono min-h-target w-full rounded-ui border border-field bg-panel px-3" value={install} onChange={(e) => setInstall(e.target.value)} />}
      </Field>
      {problem && <p role="alert" className="text-sm text-bad"><Said {...problem} /></p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void save(); }}>Save</Button>
        <Button variant="quiet" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function Commands({ title, rows }: { title: string; rows: CheckSpec[] }) {
  return (
    <div className="space-y-1">
      <h3 className="font-medium">{title}</h3>
      {rows.length === 0
        ? <p className="text-mut">None yet.</p>
        : <ul className="space-y-1">{rows.map((c, i) => <li key={`${i}-${c.cmd}`} className="mono text-sm">{c.cmd}</li>)}</ul>}
    </div>
  );
}

export function Checks({ project }: { project: string }) {
  const heading = useId();
  const advanced = useMode() !== 'simple';
  const [open, setOpen] = useState(false);
  const path = `/projects/${encodeURIComponent(project)}/checks`;
  const answer = useResource<Answer>(`/api${path}`, ['loops']);
  const data = answer.data;
  if (!data) return <LoadState what="the checks" error={answer.error} problem={answer.problem} onRetry={answer.reload} />;
  const m = minutesOf(data.timeout_s);

  return (
    <>
      {answer.error && <LoadState what="the checks" error={answer.error} problem={answer.problem} onRetry={answer.reload} />}
      <section aria-labelledby={heading} className="box space-y-3 p-4">
        <h2 id={heading} className="text-lg font-semibold">How it is tested</h2>
        <p>Quick checks on every change: {data.static.length}.</p>
        <p>Whole-project checks before changes merge together: {data.full.length}.</p>
        <p>A test run stops after {m === 1 ? '1 minute' : `${m} minutes`}.</p>
        {data.install && <p>Its packages are installed before the work starts.</p>}
        <p className="text-sm text-mut">Each task's own checks run too.</p>
        {advanced && (
          <>
            <Commands title="Quick checks" rows={data.static} />
            <Commands title="Whole-project checks" rows={data.full} />
            {data.install && <Commands title="How its packages are installed" rows={[{ cmd: data.install, expect: 'exit0' }]} />}
            {open
              ? <Form stored={data} path={path} onClose={() => setOpen(false)} onSaved={answer.reload} />
              : <Button aria-label="Change how it is tested" onClick={() => setOpen(true)}>Change</Button>}
          </>
        )}
      </section>
    </>
  );
}
