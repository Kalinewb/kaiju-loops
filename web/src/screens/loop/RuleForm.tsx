// "Add a rule" and "Edit" on the Team page: one small form for both. "When" picks what a task must be like (one choice,
// with the one extra field it needs), "Give it to" and "On" say who and how strong a model; "Then" (a second person) waits
// behind "More choices". It sends exactly the body the rule routes accept and is given `onSave`, which resolves to both
// wordings of a refusal (shown beside the form, typed values kept) or null when it was saved.
// UX: few choices at a time; no dialog (the caller offers Undo). loop.ceo: work is assigned with a stated reason, so
// every rule gets both its wordings written from what was chosen: a plain sentence, and a technical line made of the
// stored values. A sensitive area is only ever chosen, never typed: a name that matches nothing would protect nothing.
// A read that is waiting or failed is always said where the answer was asked for (`RuleFormUnread` for the people, a
// sentence under "Which area" for the sensitive areas), never with a second alert. With no areas yet, the form says they
// are added on the Checks and approvals page and links there.
// Only a press of save that cannot go through is answered with the form's alert.
// A new rule that is not saved yet is kept per project (kept-rule.ts) until "Close" or a save; an edit is not kept.
// Why a new rule was not added is kept with it, so a form drawn after the answer came still says it.
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { matchTech } from '../../../../shared/assign.ts';
import { TIER_OPTIONS, tierWord } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords } from '../../lib/api.ts';
import { RULE_START, forgetRefusal, forgetRule, keepRule, openForm, readRule, refusedRule, ruleOnTheWay, sendRule } from './kept-rule.ts';
import type { KeptRule } from './kept-rule.ts';

export interface RuleFull {
  id: string;
  match: { area?: string; kind?: string; failedMin?: number; size?: string; words?: string[] };
  personId: string | null; tier: string | null; thenPersonId: string | null;
  labelPlain: string; labelTech: string;
}
export interface PersonChoice { id: string; name: string }

/** The body a save sends: a new rule sends all of it, an edit only what changed. */
export type RuleBody = Record<string, unknown>;

/** A list the form needs and does not have yet: whether reading it failed, and a way to read again. */
export interface Unread { failed: boolean; retry: () => void }

/** Both wordings of a refused save. */
type Refusal = ReturnType<typeof bothWords>;

type When = 'all' | 'area' | 'failed' | 'words' | 'kept';

const WHEN: { value: Exclude<When, 'kept'>; label: string }[] = [
  { value: 'all', label: 'Everything else' },
  { value: 'area', label: 'A sensitive area' },
  { value: 'failed', label: 'A task that failed several times' },
  { value: 'words', label: 'Words in the title' },
];
const USUAL = 'Their usual';
/** A person the rule names who is not in the list, in the list shown and in both wordings. */
const GONE = 'Someone no longer here';
/** A save refused because no area is known yet: its sentence follows the read, and goes when the areas arrive. */
const NO_AREAS = Symbol('areas unread');
/** Goes by itself once there is an area to show as chosen. */
const CHOOSE_AREA = 'Choose which sensitive area.';
const field = 'min-h-target w-full rounded-ui border border-field bg-panel px-3';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** An area's name as the engine compares it: letter case and spaces around it do not count. */
const areaKey = (name: string) => name.trim().toLowerCase();
const wordsOf = (text: string) => text.split(',').map((w) => w.trim()).filter(Boolean);

/** Which "When" choice shows a match: a match the form cannot express is kept as it is, never rewritten. */
function whenOf(m: RuleFull['match']): When {
  const keys = Object.keys(m);
  if (keys.length === 0) return 'all';
  if (keys.length === 1 && m.area !== undefined) return 'area';
  if (keys.length === 1 && m.failedMin !== undefined) return 'failed';
  if (keys.length === 1 && m.words !== undefined) return 'words';
  return 'kept';
}

const timesWord = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} or more times`);

/** Stands where the form will be while the people are not read, so "Add a rule" and "Edit" always answer. */
export function RuleFormUnread({ editing, people, onClose }: { editing: boolean; people: Unread; onClose: () => void }) {
  return (
    <section className="box space-y-3 p-4" aria-label={editing ? 'Edit a rule' : 'Add a rule'}>
      <p role="status">{people.failed ? 'The form needs the list of people, and it cannot be read.' : 'Loading the people. The form opens when they are here.'}</p>
      {people.failed && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={people.retry}>Try again</Button>
          <Button variant="quiet" onClick={onClose}>Close</Button>
        </div>
      )}
    </section>
  );
}

/** Sensitive areas are added on another page of the project, so the way there is offered with the sentence. */
function NoAreas() {
  const { project = '' } = useParams();
  return (
    <>
      <p role="status" className="text-sm text-mut">There are no sensitive areas yet. Add one under "Sensitive areas" on the Checks and approvals page, then choose it here.</p>
      <Link to={`/loop/${encodeURIComponent(project)}/checks`} className="inline-flex min-h-target items-center underline">Open Checks and approvals</Link>
    </>
  );
}

/** Stands where the form was when the rule being edited is no longer there, so it never just disappears. */
export function RuleFormGone({ onClose }: { onClose: () => void }) {
  return (
    <section className="box space-y-3 p-4" aria-label="Edit a rule">
      <p role="status">This rule was removed, so there is nothing left to change. What you typed was not saved.</p>
      <Button onClick={onClose}>Close</Button>
    </section>
  );
}

export function RuleForm({ rule, people, areas, onSave, onClose }: {
  /** Given when editing; absent when adding. */
  rule?: RuleFull;
  people: PersonChoice[];
  /** The names of the project's sensitive areas, or what is known while they are not read. */
  areas: string[] | Unread;
  onSave: (body: RuleBody) => Promise<Refusal | null> | Refusal | null;
  onClose: () => void;
}) {
  const start = rule?.match ?? {};
  const { project = '' } = useParams();
  type Choices = Omit<KeptRule, 'when'> & { when: When };
  const [choices, setChoices] = useState<Choices>(() => (rule
    ? {
      when: whenOf(start), area: start.area ?? '', failed: String(start.failedMin ?? 2), words: (start.words ?? []).join(', '),
      person: rule.personId ?? '', tier: rule.tier ?? '', then: rule.thenPersonId ?? '', more: Boolean(rule.thenPersonId),
    }
    : readRule(project) ?? RULE_START));
  // The newest choices, also between a change and the next drawing.
  const latest = useRef(choices);
  const change = (part: Partial<Choices>) => {
    latest.current = { ...latest.current, ...part };
    setChoices(latest.current);
    // Only an edit can say 'kept', and an edit is not kept.
    if (rule) return;
    // A changed choice makes an earlier reason old; opening "More choices" changes none.
    if (Object.keys(part).some((k) => k !== 'more')) { forgetRefusal(project); setLate(null); }
    keepRule(project, latest.current as KeptRule);
  };
  const { when, area: picked, failed, words, person, tier, then, more } = choices;
  const setWhen = (value: When) => change({ when: value });
  const setArea = (value: string) => change({ area: value });
  const setFailed = (value: string) => change({ failed: value });
  const setWords = (value: string) => change({ words: value });
  const setPerson = (value: string) => change({ person: value });
  const setTier = (value: string) => change({ tier: value });
  const setThen = (value: string) => change({ then: value });
  const setMore = (value: boolean) => change({ more: value });
  const names = Array.isArray(areas) ? areas : null;
  // Until one is chosen, the first in the list is shown, so it is also the one that is saved.
  const area = picked || (names?.[0] ?? '');
  /** The listed area the chosen name means; none while the areas are not read, or when it is gone. */
  const listed = names?.find((n) => areaKey(n) === areaKey(area));
  // A save that began before this form was opened again is still on its way, so it cannot be sent twice.
  const [busy, setBusy] = useState(() => !rule && ruleOnTheWay(project));
  /** Why a new rule was not added, also when the form that sent it is gone. */
  const [late, setLate] = useState(() => (rule ? null : refusedRule(project)));
  const close = useRef(onClose);
  close.current = onClose;
  const adding = !rule;
  useLayoutEffect(() => (adding
    ? openForm(project, { current: () => latest.current as KeptRule, sending: setBusy, refused: setLate, close: () => close.current() })
    : undefined), [adding, project]);
  const [problem, setProblem] = useState<string | Refusal | typeof NO_AREAS | null>(null);
  const noAreas = Array.isArray(areas) ? null : areas.failed
    ? 'The sensitive areas cannot be read, so none can be chosen. Press "Try again" under "Which area".'
    : 'The sensitive areas are still loading. Save again in a moment.';
  // One alert: what this form's own press found, else why the last send was not added.
  const said = (problem === NO_AREAS ? noAreas : problem === CHOOSE_AREA && area ? null : problem) ?? late;

  const nameOf = (id: string) => people.find((p) => p.id === id)?.name ?? GONE;
  // A rule whose person left the list still shows its person, so nothing is lost by opening it.
  const options = (id: string) => (id && !people.some((p) => p.id === id) ? [{ id, name: GONE }, ...people] : people);

  /** The match the form describes, or the sentence that says what is missing. */
  function matchOf(): { match: RuleFull['match'] } | { error: string | typeof NO_AREAS } {
    if (when === 'kept') return { match: start };
    if (when === 'all') return { match: {} };
    // An area left as the rule has it is not sent again, however it is spelled.
    if (when === 'area' && whenOf(start) === 'area' && picked === start.area) return { match: start };
    if (when === 'area') return area.trim() ? { match: { area: area.trim() } } : { error: names ? CHOOSE_AREA : NO_AREAS };
    if (when === 'failed') {
      const n = Number(failed);
      return failed.trim() !== '' && Number.isInteger(n) && n >= 1 ? { match: { failedMin: n } } : { error: 'Write how many times, as a whole number from 1.' };
    }
    const list = wordsOf(words);
    return list.length ? { match: { words: list } } : { error: 'Write at least one word, separated by commas.' };
  }

  function wording(match: RuleFull['match']) {
    const who = nameOf(person), how = tierWord(tier)?.toLowerCase();
    const to = `${who}${how ? ` on ${how}` : ''}${then ? `, then ${nameOf(then)}` : ''}`;
    const cond = when === 'all' ? 'Everything else'
      : when === 'area' ? `Work in ${area.trim()}`
      : when === 'failed' ? `A task that failed ${timesWord(match.failedMin!)}`
      : when === 'words' ? `Words in the title: ${(match.words ?? []).join(', ')}`
      : null;
    // A kept match keeps its own wording, unless the person or strength changed.
    const label = cond === null ? rule!.labelPlain.split(' → ')[0] : cond;
    const toTech = `${who}${tier ? ` (${tier})` : ''}${then ? `, then ${nameOf(then)}` : ''}`;
    return { labelPlain: `${label} → ${to}`, labelTech: `${matchTech(match)} → ${toTech}` };
  }

  async function save() {
    setProblem(null);
    if (!rule) { forgetRefusal(project); setLate(null); }
    const made = matchOf();
    if ('error' in made) { setProblem(made.error); return; }
    if (!person) { setProblem('Choose who gets the task.'); return; }
    const next = { match: made.match, personId: person, tier: tier || null, thenPersonId: then || null };
    let body: RuleBody;
    if (!rule) {
      body = { ...next, ...wording(made.match) };
    } else {
      const was = { match: rule.match, personId: rule.personId, tier: rule.tier, thenPersonId: rule.thenPersonId };
      body = {};
      for (const k of Object.keys(next) as (keyof typeof next)[]) if (!same(next[k], was[k])) body[k] = next[k];
      if (Object.keys(body).length) Object.assign(body, wording(made.match));
    }
    setBusy(true);
    const send = async () => {
      try { return await onSave(body); } catch (x) { return bothWords(x); }
    };
    // A new rule that was made closes its form through `sendRule`, which also forgets what was kept.
    const why = rule ? await send() : await sendRule(project, latest.current as KeptRule, send);
    setBusy(false);
    if (why !== null) setProblem(why); else if (rule) onClose();
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label={rule ? 'Edit a rule' : 'Add a rule'} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="When">
        {(c) => (
          <select {...c} className={field} value={when} onChange={(e) => setWhen(e.target.value as When)}>
            {when === 'kept' && <option value="kept">As it is now</option>}
            {WHEN.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
          </select>
        )}
      </Field>
      {when === 'area' && (names && (names.length || area)
        ? (
          <Field label="Which area" hint={listed === undefined ? 'There is no such area now, so this rule matches nothing. Choose another one.' : undefined}>
            {(c) => (
              <select {...c} className={field} value={listed ?? area} onChange={(e) => setArea(e.target.value)}>
                {listed === undefined && <option value={area}>{area}</option>}
                {names.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            )}
          </Field>
        )
        : (
          <div className="space-y-1">
            <p className="font-medium">Which area</p>
            {area && <p className="[overflow-wrap:anywhere]">{area}</p>}
            {Array.isArray(areas)
              ? <NoAreas />
              : (
                <>
                  <p role="status" className="text-sm text-mut">{areas.failed ? 'The sensitive areas cannot be read.' : 'Loading the sensitive areas.'}</p>
                  {areas.failed && <Button onClick={areas.retry}>Try again</Button>}
                </>
              )}
          </div>
        ))}
      {when === 'failed' && (
        <Field label="How many times">
          {(c) => <input {...c} type="number" inputMode="numeric" min={1} className={field} value={failed} onChange={(e) => setFailed(e.target.value)} />}
        </Field>
      )}
      {when === 'words' && (
        <Field label="Words" hint="Separate them with commas.">
          {(c) => <input {...c} type="text" className={field} value={words} onChange={(e) => setWords(e.target.value)} />}
        </Field>
      )}
      <Field label="Give it to">
        {(c) => (
          <select {...c} className={field} value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Choose a person</option>
            {options(person).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
      </Field>
      <Field label="On">
        {(c) => (
          <select {...c} className={field} value={tier} onChange={(e) => setTier(e.target.value)}>
            <option value="">{USUAL}</option>
            {TIER_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        )}
      </Field>
      {more
        ? (
          <Field label="Then" hint="A second person who takes it after the first.">
            {(c) => (
              <select {...c} className={field} value={then} onChange={(e) => setThen(e.target.value)}>
                <option value="">Nobody</option>
                {options(then).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
          </Field>
        )
        : <Button variant="quiet" aria-expanded={false} onClick={() => setMore(true)}>More choices</Button>}
      {said && <p role="alert" className="text-sm text-bad">{typeof said === 'string' ? said : <Said {...said} />}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void save(); }}>{rule ? 'Save this rule' : 'Add this rule'}</Button>
        <Button variant="quiet" onClick={() => { if (!rule) forgetRule(project); onClose(); }}>Close</Button>
      </div>
    </form>
  );
}
