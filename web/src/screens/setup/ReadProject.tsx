// "Reading the project" and "What I suggest" on Add a project (docs/design/screens.md, Setup, steps 2 and 3). A computer
// reads the code; what it found is shown and each suggestion is used with one press (UX: Tesler's Law, nothing the code
// already says is typed). A wait says what it is (Doherty Threshold). Nothing is read until the person asks.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { READ_MAX_SECONDS } from '../../../../shared/project-read.ts';
import type { ProjectFound, ProjectRead } from '../../../../shared/project-read.ts';
import { isPlainSentence } from '../../../../shared/plain-sentence.ts';
import { unheldPaths } from '../../../../shared/risk.ts';
import type { CheckSpec } from '../../../../shared/runner-api.ts';
import { SETUP } from '../../../../shared/setup-schema.ts';
import type { Option, SettingsChange } from '../../../../shared/setup-schema.ts';
import { words } from '../../../../shared/words.ts';
import { Button } from '../../components/Button.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { BAD_ANSWER, bothWords, recorded, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { costWords, CoversAll, failedCostSaid } from './ChooseLook.tsx';

type Both = ReturnType<typeof bothWords>;

const GOAL_NAMES = new Map(SETUP.loop.fields.find((f) => f.key === 'goal')!.options!.map((o) => [o.value, o.label]));
const STAGE_NAMES = new Map(SETUP.project.fields.find((f) => f.key === 'stage')!.options!.map((o) => [o.value, o.label]));
const LINES = [['tools', 'Language and tools'], ['how_to_test', 'How to test it'], ['release', 'How it is released'], ['activity', 'How active it is']] as const;
/** Off by aria alone while a press is on its way: a disabled button would drop the keyboard. */
const OFF = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

const sameChecks = (a: CheckSpec[], b: CheckSpec[]) => a.length === b.length && a.every((c, i) => c.cmd === b[i]!.cmd && c.expect === b[i]!.expect);

/** Whether the keyboard is somewhere it must not be taken from. */
function typing(): boolean {
  const at = document.activeElement;
  if (!at) return false;
  if (at.nodeName === 'TEXTAREA' || at.nodeName === 'SELECT') return true;
  return at.nodeName === 'INPUT' && !['radio', 'checkbox'].includes(at.getAttribute('type') ?? '');
}
/** The control that had the keyboard is gone from the page. */
const lost = () => { const at = document.activeElement; return !at || at === document.body || !at.isConnected; };

/** One suggestion: what it is, then the button that uses it, or "In use". */
function Suggestion({ text, label, inUse, onUse }: { text?: ReactNode; label: string; inUse: boolean; onUse: () => Promise<void> }) {
  const [busy, once] = useOnce();
  const pressed = useRef(false);
  const used = useRef<HTMLSpanElement>(null);
  // The button goes once its suggestion is in use, so the words that replace it take the keyboard it had.
  useEffect(() => {
    if (!inUse || !pressed.current) return;
    pressed.current = false;
    if (lost()) used.current?.focus();
  }, [inUse]);
  return (
    <div className="flex flex-wrap items-center gap-3">
      {text && <p className="[overflow-wrap:anywhere]">{text}</p>}
      {inUse
        ? <span ref={used} tabIndex={-1} className="inline-flex min-h-target items-center text-mut">In use</span>
        : <Button aria-disabled={busy || undefined} className={OFF} onClick={() => once(async () => { pressed.current = true; await onUse(); })}>{label}</Button>}
    </div>
  );
}

/**
 * The suggested team and what the loop aims for. A team sets dozens of settings with one choice (UX: Tesler's Law,
 * Hick's Law). The draft's loop holds both, so they are read from it; nothing is drawn when it does not offer the team.
 */
function Team({ draftId, preset }: { draftId: string; preset: string }) {
  const path = `/loops/${encodeURIComponent(draftId)}/settings`;
  const settings = useResource<{ values: { preset_id: string | null; goal: string }; choices: { presets: Option[] } }>(`/api${path}`, ['loops']);
  const [refused, setRefused] = useState<Both | null>(null);
  const team = settings.data?.choices?.presets.find((p) => p.value === preset);
  if (!team) return null;
  const { values } = settings.data!;
  const use = async () => {
    setRefused(null);
    try {
      const { reply, changeId } = await recorded<object | null>('PATCH', path, { preset_id: preset });
      if (!reply) throw new Error(BAD_ANSWER);
      if (changeId) offerUndo('The project now uses this team.', () => undoChange(changeId));
      else toast('The project already uses this team.');
      markStale('loops'); // "In use", at once
    } catch (x) { setRefused(bothWords(x)); }
  };
  return (
    <div className="space-y-1">
      <Suggestion text={`Team: ${team.label}. ${team.help ?? ''}`} label="Use this team" inUse={values.preset_id === preset} onUse={use} />
      {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
      <p>Goal: {GOAL_NAMES.get(values.goal) ?? values.goal}</p>
      <p className="text-sm text-mut">You can change the team and the goal on the project&apos;s Settings page.</p>
    </div>
  );
}

function Suggestions({ draftId, found, stage, onChange }: { draftId: string; found: ProjectFound; stage: unknown; onChange: (c: SettingsChange) => Promise<boolean> }) {
  const advanced = useMode() === 'advanced';
  const path = `/projects/${encodeURIComponent(draftId)}/checks`;
  const checks = useResource<{ full: CheckSpec[]; install?: string }>(`/api${path}`, ['loops']);
  const [refused, setRefused] = useState<Both | null>(null);
  const [installRefused, setInstallRefused] = useState<Both | null>(null);
  const paths = found.sensitive_areas;
  const project = `/projects/${encodeURIComponent(draftId)}`;
  const areas = useResource<{ areas: { globs: string[] }[] }>(paths.length ? `/api${project}/areas` : null, ['loops']);
  const [areasRefused, setAreasRefused] = useState<Both | null>(null);
  /** Has the server add the found files as a sensitive area, and offers Undo. */
  const useAreas = async () => {
    setAreasRefused(null);
    try {
      const { reply, changeId } = await recorded<{ note?: Both } | null>('POST', `${project}/read/areas`);
      if (!reply?.note) throw new Error(BAD_ANSWER);
      const said = advanced ? reply.note.tech : reply.note.plain;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      markStale('loops'); // "In use", at once
    } catch (x) { setAreasRefused(bothWords(x)); }
  };
  /** Stores one suggestion in how the project is tested, and offers Undo. */
  const store = async (body: { full: CheckSpec[] } | { install: string }, done: string, already: string, refuse: (r: Both | null) => void) => {
    refuse(null);
    try {
      const { reply, changeId } = await recorded<object | null>('PATCH', path, body);
      if (!reply) throw new Error(BAD_ANSWER);
      if (changeId) offerUndo(done, () => undoChange(changeId));
      else toast(already);
      markStale('loops'); // "In use", at once
    } catch (x) { refuse(bothWords(x)); }
  };
  const useTests = () => store({ full: found.checks }, 'The project now uses these tests.', 'The project already uses these tests.', setRefused);
  const { install } = found;
  const count = found.checks.length;
  const noun = advanced ? 'command' : 'check';
  const stageSaid = `Stage: ${STAGE_NAMES.get(found.stage) ?? found.stage}`;
  const stageFull = found.stage_why ? `${stageSaid}. ${found.stage_why}` : stageSaid;
  // In Simple mode a technical reason is left out of the sentence and kept one press away.
  const stageText = advanced || !found.stage_why || isPlainSentence(found.stage_why)
    ? stageFull
    : <Words plain={stageSaid} tech={stageFull} explains="Stage" />;
  return (
    <div className="space-y-3">
      <h3 className="font-medium">What I suggest</h3>
      <Suggestion text={stageText} label="Use this stage" inUse={stage === found.stage}
        onUse={async () => { await onChange({ stage: found.stage }); }} />
      {found.preset && <Team draftId={draftId} preset={found.preset} />}
      <Suggestion text={`How it is tested: ${count} ${count === 1 ? noun : `${noun}s`}`} label="Use these tests"
        inUse={!!checks.data?.full && sameChecks(checks.data.full, found.checks)} onUse={useTests} />
      {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
      {advanced && (
        <ul className="list-disc pl-6 [overflow-wrap:anywhere]">
          {found.checks.map((c, i) => (
            <li key={i}><span className="mono">{c.cmd}</span>{c.expect.startsWith('contains:') && <> must print <span className="mono">{c.expect.slice('contains:'.length)}</span></>}</li>
          ))}
        </ul>
      )}
      {install && (
        <div className="space-y-1">
          <Suggestion text={<Words plain="Its packages are installed before the work starts." tech={`How its packages are installed: ${install}`} />}
            label="Install them this way" inUse={checks.data?.install === install}
            onUse={() => store({ install }, 'The project now installs its packages this way.', 'The project already installs its packages this way.', setInstallRefused)} />
          <p className="text-sm text-mut">It runs with internet. The tests then run without.</p>
          {installRefused && <p role="alert" className="text-bad"><Said {...installRefused} /></p>}
        </div>
      )}
      {paths.length > 0 && (
        <div className="space-y-1">
          {advanced ? (
            <>
              <p>These need extra care:</p>
              <ul className="list-disc pl-6 [overflow-wrap:anywhere]">{paths.map((a) => <li key={a}>{a}</li>)}</ul>
            </>
          ) : (
            // A count in Simple mode, the paths one press away (UX: Cognitive Load).
            <p><Words plain={`These need extra care: ${paths.length} ${paths.length === 1 ? 'file or folder' : 'files or folders'}`} tech={`These need extra care: ${paths.join(', ')}`} /></p>
          )}
          <Suggestion label="Use these areas" onUse={useAreas}
            inUse={!!areas.data?.areas && unheldPaths(areas.data.areas, paths).length === 0} />
          {areasRefused && <p role="alert" className="text-bad"><Said {...areasRefused} /></p>}
          <p className="text-sm text-mut">You can change them under "Sensitive areas" on the Checks and approvals page.</p>
        </div>
      )}
    </div>
  );
}

export function ReadProject({ draftId, stage, onChange }: { draftId: string; stage: unknown; onChange: (c: SettingsChange) => Promise<boolean> }) {
  const url = `/api/projects/${encodeURIComponent(draftId)}/read`;
  const read = useResource<ProjectRead>(url, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce();
  const [refused, setRefused] = useState<Both | null>(null);
  // What the last press was answered with, shown until the reading has been read again.
  const [sent, setSent] = useState<{ reply: ProjectRead; over: ProjectRead | undefined } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;
  const now = sent && sent.over === read.data ? sent.reply : read.data;
  const state = now?.state;

  // When a reading that was waited for arrives, the keyboard moves to it. One that was there when the page opened moves
  // nothing, and neither does one that arrives while the person is typing.
  const heading = useRef<HTMLHeadingElement>(null);
  const waited = useRef(false);
  useEffect(() => {
    if (state === 'waiting' || state === 'reading') { waited.current = true; return; }
    if (state !== 'done' && state !== 'failed') { waited.current = false; return; }
    setRefused(null);
    if (waited.current && !typing()) heading.current?.focus();
    waited.current = false;
  }, [state]);
  // A pressed button that goes with the state it asked to change hands the keyboard to the heading.
  useEffect(() => { if (sent && lost()) heading.current?.focus(); }, [sent]);

  const ask = () => once(async () => {
    setRefused(null);
    try {
      const reply = await req<ProjectRead>('POST', `/projects/${encodeURIComponent(draftId)}/read`);
      waited.current = true;
      setSent({ reply, over: latest.current });
    } catch (x) { setRefused(bothWords(x)); }
  });
  const press = (label: string) => (
    <div className="flex flex-wrap items-center gap-3">
      <Button aria-disabled={busy || undefined} className={OFF} onClick={ask}>{label}</Button>
      {refused && <p role="alert" className="text-bad"><Said {...refused} /></p>}
    </div>
  );

  return (
    <section aria-labelledby="read-project" className="box space-y-3 p-5">
      <h2 ref={heading} id="read-project" tabIndex={-1} className="text-lg">Reading the project</h2>
      {!now && read.state === 'error' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">The reading of the project could not be loaded. {read.problem && <Said {...read.problem} />}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {state === 'none' && (
        <>
          <p>A computer reads the code and suggests how to set it up. Nothing is changed or started.</p>
          {press('Read the project')}
        </>
      )}
      {state === 'waiting' && (
        <>
          <div role="status">{now?.wait ? <Words t={now.wait} /> : <p>Waiting to read the code</p>}</div>
          {press('Ask again')}
        </>
      )}
      {state === 'reading' && (
        <div className="space-y-2">
          <p role="status">Reading the code</p>
          <p>A computer fetches the code, then reads it for at most {READ_MAX_SECONDS / 60} minutes. You can leave this page and come back.</p>
        </div>
      )}
      {state === 'failed' && (
        <>
          {now?.failure && <p role="status"><Words t={now.failure} /></p>}
          {press('Try again')}
          {now && failedCostSaid(now.cost_usd, now.cost_partial) && <p className="text-mut">{costWords(now.cost_usd, now.cost_partial)}</p>}
          {now && <CoversAll cost={now.cost_usd} partial={now.cost_partial} className="text-mut" />}
        </>
      )}
      {state === 'done' && now?.found && (
        <>
          <ul className="space-y-1 [overflow-wrap:anywhere]">
            {LINES.map(([key, name]) => {
              const line = now.found![key];
              // Names of tools are the content of "Language and tools", so that line is never judged.
              const asGiven = advanced || key === 'tools' || isPlainSentence(line);
              return (
                <li key={key}>
                  <span className="font-medium">{name}:</span> {asGiven ? line : <Words t={words('read_line_technical', { line })} explains={name} />}
                </li>
              );
            })}
          </ul>
          <p className="text-mut">{costWords(now.cost_usd, now.cost_partial)}</p>
          <CoversAll cost={now.cost_usd} partial={now.cost_partial} className="text-mut" />
          <Suggestions draftId={draftId} found={now.found} stage={stage} onChange={onChange} />
          {press('Read again')}
        </>
      )}
    </section>
  );
}
