// 'Change' on an added loop: its name, when it wakes, its people and its limits, on one page, as the values exist
// already. It also holds the choices that 'Add a loop' (ProjectLoops.tsx) shares with it, so a loop is changed with the
// same choices it was made with (Jakob's law). What a loop does is not offered: that is another loop.
import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { LoopJob } from '../../../../shared/loop-work.ts';
import type { LoopWakes, ProjectLoopEntry } from '../../../../shared/loops.ts';
import { PERSON_TEMPLATES } from '../../../../shared/presets.ts';
import { SETUP } from '../../../../shared/setup-schema.ts';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { SelectCard } from '../../components/SelectCard.tsx';
import { recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';

export type NewJob = Exclude<LoopJob, 'build'>;

/** When a loop wakes, as the end of its row's line. */
export function wakesWords(wakes: LoopWakes, n: number | null): string {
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

/** A moment as a card. `n` is the number of merges or minutes, for the moments that have one. */
export interface Moment { wakes: LoopWakes; n: number | null; title: string }

export const MOMENTS: readonly Moment[] = [
  { wakes: 'daily', n: null, title: 'Once a day' },
  { wakes: 'every_change', n: null, title: 'After every change' },
  { wakes: 'every_n_merges', n: 5, title: 'After every 5 merged changes' },
  { wakes: 'queue_low', n: null, title: 'When there is little left to build' },
  { wakes: 'ideas_low', n: null, title: 'When ideas run low' },
  { wakes: 'on_ask', n: null, title: 'Only when I ask' },
];
const same = (a: Moment, b: Moment) => a.wakes === b.wakes && a.n === b.n;

/** The project has its own lead and product manager, so no added loop gets one. */
const PROJECTS_OWN = ['lead', 'product-manager', 'custom'];

/**
 * The ready-made people a loop with this job can use. A checking loop only wakes people who read or file tasks. A
 * maintenance loop has no moment at which anybody looks around, so only people who may change code have anything to do in
 * it: a tester or an auditor ticked there would never look.
 */
const peopleFor = (job: NewJob) => Object.entries(PERSON_TEMPLATES).filter(([id, t]) =>
  !PROJECTS_OWN.includes(id) && (job === 'maintain' ? t.may === 'code' : t.may !== 'code' && id !== 'reviewer'));

const LIMITS = SETUP.loop.fields.filter((f) => ['goal', 'week_share', 'engineers_max'].includes(f.key));
/** Engineers build, and a checking loop builds nothing. */
export const limitsFor = (job: NewJob) => (job === 'check' ? LIMITS.filter((f) => f.key !== 'engineers_max') : LIMITS);

/** Sends one change for a row or a form. The ref stops a second press before the screen has drawn again. */
export function useOnce() {
  const going = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (send: () => Promise<void>) => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    try { await send(); } catch (x) { tellRefusal(x); rereadIfUnanswered(x); }
    finally { going.current = false; setBusy(false); }
  };
  return { busy, run };
}

export function Question({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
      <legend className="p-0 text-lg font-medium">{title}</legend>
      <div className="grid gap-3 wide:grid-cols-2">{children}</div>
    </fieldset>
  );
}

export function MomentCards({ cards, chosen, onSelect }: { cards: readonly Moment[]; chosen: Moment; onSelect: (m: Moment) => void }) {
  const name = useId();
  return cards.map((m) => (
    <SelectCard key={`${m.wakes}:${m.n}`} name={name} value={m.wakes} checked={same(m, chosen)} title={m.title} onSelect={() => onSelect(m)} />
  ));
}

export function PeopleCards({ job, ticked, onToggle }: { job: NewJob; ticked: (template: string) => boolean; onToggle: (template: string) => void }) {
  return peopleFor(job).map(([id, t]) => (
    <label key={id} className="box flex min-h-target cursor-pointer items-start gap-3 p-3 has-checked:border-acc has-checked:bg-accs has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-acc">
      <input type="checkbox" className="mt-1" value={id} checked={ticked(id)} onChange={() => onToggle(id)} />
      <span><span className="block font-medium">{t.name}</span><span className="block text-mut">{t.job_line}</span></span>
    </label>
  ));
}

export function ChangeForm({ loop, onClose }: { loop: ProjectLoopEntry; onClose: () => void }) {
  const job = loop.job as NewJob; // The Build loop has no 'Change'.
  // Only what the owner has touched is held here. The rest shows what is stored, also after the loops are read again,
  // so a save never puts back a value that was changed somewhere else in the meantime.
  const [typed, setTyped] = useState<string | null>(null);
  const [moment, setMoment] = useState<Moment | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const draft = useRef<SettingsChange>({});
  const [, redraw] = useState(0);
  const { goal, week_share, engineers_max } = loop.limits;
  const stored: SettingsChange = { goal, week_share, engineers_max };
  const settings = useSettings({
    kind: 'loop', values: { ...stored, ...draft.current },
    onChange: (change) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; },
  });
  const { busy, run } = useOnce();
  const limits = limitsFor(job);

  const n = loop.wakes_arg ?? (loop.wakes === 'every_n_merges' ? 5 : loop.wakes === 'every_minutes' ? 10 : null);
  const words = wakesWords(loop.wakes, n);
  const offered = MOMENTS.find((m) => same(m, { wakes: loop.wakes, n, title: '' }));
  // A stored moment that is not offered gets its own card, so that nothing is changed without being seen.
  const now: Moment = offered ?? { wakes: loop.wakes, n, title: words[0].toUpperCase() + words.slice(1) };
  const cards = offered ? MOMENTS : [...MOMENTS, now];

  const working = loop.people.filter((p) => p.working);
  const isIn = (template: string) => working.some((p) => p.template === template);
  const ticked = (template: string) => ticks[template] ?? isIn(template);
  /** People with a job of the owner's own. They cannot be named in what is sent, and the server leaves them alone. */
  const own = working.filter((p) => p.template === 'custom');

  /** Ready-made people who work in the loop and whom the form does not offer. It cannot untick them, so they stay. */
  const kept = (offeredIds: string[]) => [...new Set(working.map((p) => p.template).filter((t) => t !== 'custom' && !offeredIds.includes(t)))];

  /** The whole list the server takes: a ready-made person who is left out rests. */
  function team(offeredIds: string[], engineers: number, engineersChanged: boolean) {
    return [...offeredIds.filter(ticked), ...kept(offeredIds)].map((template) => {
      if (template === 'engineer' && (engineersChanged || !isIn(template))) return { template, count: Math.max(1, engineers) };
      const count = working.filter((p) => p.template === template).reduce((sum, p) => sum + p.count, 0);
      return { template, count: count || (loop.people.find((p) => p.template === template)?.count ?? 1) };
    });
  }

  async function save() {
    setProblem(null);
    settings.flush(limits);
    if (!settings.complete(limits)) return;
    const change: Record<string, unknown> = {};
    const name = (typed ?? loop.name).trim();
    if (name !== loop.name) change.name = name;
    if (moment && !same(moment, now)) {
      change.wakes = moment.wakes;
      // For the same kind of moment the server keeps the stored number unless one is sent.
      if (moment.n !== null && moment.wakes === loop.wakes) change.wakes_arg = moment.n;
    }
    for (const f of limits.filter((x) => settings.shown(x))) {
      const value = draft.current[f.key];
      if (value !== undefined && value !== stored[f.key]) change[f.key] = value;
    }
    const ids = peopleFor(job).map(([id]) => id);
    const reticked = ids.some((id) => ticked(id) !== isIn(id));
    if (!reticked && !Object.keys(change).length) { onClose(); return; }
    if (!own.length && !kept(ids).length && !ids.some(ticked)) { setProblem('Choose at least one person.'); return; }
    const engineersChanged = 'engineers_max' in change;
    if (reticked || engineersChanged) change.people = team(ids, Number(change.engineers_max ?? engineers_max), engineersChanged);
    await run(async () => {
      const { changeId } = await recorded('PATCH', `/project-loops/${encodeURIComponent(loop.id)}`, change, 'action_no_answer');
      tellChange(changeId, `${name} was changed.`);
      onClose();
    });
  }

  return (
    <form noValidate className="space-y-4 border-t border-line pt-4" aria-label={`Change ${loop.name}`} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="Name">
        {(c) => <input {...c} type="text" value={typed ?? loop.name} onChange={(e) => setTyped(e.target.value)} />}
      </Field>
      {job === 'check' && (
        <Question title="When does it wake?">
          <MomentCards cards={cards} chosen={moment ?? now} onSelect={(m) => setMoment(same(m, now) ? null : m)} />
        </Question>
      )}
      <Question title="Who is in it?">
        <PeopleCards job={job} ticked={ticked} onToggle={(id) => { setProblem(null); setTicks({ ...ticks, [id]: !ticked(id) }); }} />
      </Question>
      {own.length > 0 && <p className="text-mut [overflow-wrap:anywhere]">Staying in it, with a job of your own: {own.map((p) => p.name).join(', ')}.</p>}
      <div className="space-y-4">
        <h4 className="text-lg font-medium">How much may it use?</h4>
        <FieldList fields={limits} settings={settings} />
      </div>
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void save(); }}>Save</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}
