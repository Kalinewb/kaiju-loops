// One control per input type of the settings model (shared/setup-schema.ts), and the state the wizard and the page
// share, so the same input gives the same change from both. A change is applied at once: a choice when it is made, typed
// text when the field is left or Enter is pressed. There is no Save button and no confirmation; the screen that shows
// the form offers Undo. Text whose save failed stays in its box, marked as not saved (Postel's Law, Peak-End Rule: what a
// person has put in is never thrown away). UX: chunking, and few choices at a time (Hick's Law: the rest waits behind
// "More settings", and a long list of cards shows three of them until "Show all").
import { useEffect, useId, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Words } from '../../../shared/api.ts';
import { SETUP, TEAM_MAX, isShown, validateChange, valueOf } from '../../../shared/setup-schema.ts';
import type { Choices, Option, Problem, SettingValue, SettingsChange, SetupField, SetupKind, TeamMember } from '../../../shared/setup-schema.ts';
import { words } from '../../../shared/words.ts';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { SelectCard } from '../components/SelectCard.tsx';
import { useMode } from '../lib/mode.ts';

/** What the wizard and the page are given. Give them a `key` per record, so a half-typed value never moves to another. */
export interface SettingsProps {
  kind: SetupKind;
  /** The stored record. A key that is missing shows its default. */
  values: Readonly<Record<string, unknown>>;
  /** The machines, providers and presets to choose from. */
  choices?: Choices;
  /**
   * Only what changed. Answer (or resolve to) false when it was not saved, or why (`SaveRefusal`) when that is known:
   * a chosen value goes back to the stored one, and typed text stays in its box, marked as not saved.
   */
  onChange: (change: SettingsChange) => unknown;
  /**
   * Where typed text waits until it is applied, when the caller keeps it: the next form given the same store shows it,
   * and says what is wrong with what was refused. Without it, typed text goes when the form does.
   */
  typed?: TypedText;
  /**
   * Everything a form holds beside the stored record, when the caller keeps it: typed and refused text with its reason,
   * saves on their way and failed saves. The next form given the same store goes on from there. Use it for one record
   * only. With it, `typed` is not read.
   */
  store?: SettingsStore;
}

/** Typed and not yet applied, by field. */
export type TypedText = Map<string, string>;

/** Why a save was not made, when it is known. onChange may answer this, or resolve to it, in place of false. */
export type SaveRefusal = Pick<Words, 'plain' | 'tech'>;

const isRefusal = (answer: unknown): answer is SaveRefusal => {
  const { plain, tech } = (answer ?? {}) as Partial<SaveRefusal>;
  return typeof plain === 'string' && typeof tech === 'string';
};

/** A date input's day, as the last moment of that day here: "finish by Friday" includes Friday. */
function endOfDay(day: string): number | string {
  const m = /^([1-9]\d{3})-(\d\d)-(\d\d)$/.exec(day);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999).getTime() : day;
}
function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** What was typed, as a stored value. Anything unreadable is passed on as text, for the check to refuse. */
function parse(field: SetupField, raw: string): unknown {
  if (field.input === 'list') return raw.split('\n');
  if (field.input === 'date') return endOfDay(raw);
  if (field.input !== 'number' || raw.trim() === '') return raw;
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return field.scale ? Math.round(n * field.scale) : n;
}

function format(field: SetupField, value: SettingValue): string {
  if (value === null) return '';
  if (field.input === 'list') return (value as string[]).join('\n');
  if (field.input === 'date') return dayOf(value as number);
  if (field.input === 'number' && field.scale) return String((value as number) / field.scale);
  return String(value);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface SettingsStore {
  /** Typed and not yet applied. */
  typed: TypedText;
  /** Applied, and not yet seen in `values`. `base` is what was stored at the time. */
  sent: Map<string, { value: SettingValue; base: unknown }>;
  /** Typed, sent and not saved. Apart from `typed`: only Next, Finish and Enter send it again. `base` as above. */
  kept: Map<string, { text: string; base: SettingValue }>;
  /** The stored record of the newest draw, for an answer that comes later. */
  values: Readonly<Record<string, unknown>>;
  errors: Map<string, Problem>;
  /** The newest save of each field, so an older one that fails late says nothing about it. */
  newest: Map<string, object>;
  /** Saves whose answer has not come yet. These never reject. */
  pending: Set<Promise<void>>;
  /** Fields whose newest save failed, until somebody asks (`allSaved`). */
  failed: Set<string>;
  /** Why the newest save of a field was not made, when it said, in the order the answers came. */
  reasons: Map<string, SaveRefusal>;
  /** Draws the form that shows the store now, which may not be the one that sent the save being answered. */
  redraw: () => void;
  /** The cards a folded list showed last, by field, and the fields whose lists were opened in full. */
  three: Map<string, Option['value'][]>;
  open: Set<string>;
  /** The id of the step the guided view is on; none until it was opened. */
  step: string | null;
}

export const newSettingsStore = (typed: TypedText = new Map()): SettingsStore => ({
  typed, sent: new Map(), kept: new Map(), values: {}, errors: new Map(), newest: new Map(), pending: new Set(),
  failed: new Set(), reasons: new Map(), redraw: () => {}, three: new Map(), open: new Set(), step: null,
});

const lastReason = (store: SettingsStore, of: { has: (key: string) => boolean }): SaveRefusal | null =>
  [...store.reasons].filter(([key]) => of.has(key)).at(-1)?.[1] ?? null;

/** Why text that is still marked as not saved was not saved, when that is known. */
export const unsavedReason = (store: SettingsStore) => lastReason(store, store.kept);

/**
 * The three cards of a folded list, in the list's own order: the suggested one, the chosen one, then the first others.
 * What was shown before is kept while it still holds those two, so nothing moves when one of the three is chosen.
 */
function threeOf(options: readonly Option[], chosen: SettingValue, before: readonly Option['value'][] = []): Option[] {
  const must = options.filter((o) => o.suggested || o.value === chosen);
  const kept = options.filter((o) => before.includes(o.value));
  if (kept.length === 3 && must.every((o) => kept.includes(o))) return kept;
  const picked = [...must, ...options.filter((o) => !must.includes(o))].slice(0, 3);
  return options.filter((o) => picked.includes(o));
}

export function useSettings({ kind, values, choices, onChange, typed, store: held }: SettingsProps) {
  const check = (field: SetupField, raw: unknown) => validateChange(kind, { [field.key]: raw }, { choices, now: Date.now() });

  // Changed in place, not replaced: leaving a field and pressing Next arrive before the next draw, and must not send twice.
  const [own] = useState<SettingsStore>(() => {
    const made = newSettingsStore(typed);
    // Text that an earlier form refused is still wrong, and says so from the first draw.
    for (const field of SETUP[kind].fields) {
      const raw = made.typed.get(field.key);
      if (raw === undefined) continue;
      const result = check(field, parse(field, raw));
      if (!result.ok) made.errors.set(field.key, result.errors[field.key]);
    }
    return made;
  });
  const store = held ?? own;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  store.redraw = redraw;

  // Once the stored value moves (the save arrived, saved elsewhere, or Undo), it is what counts.
  store.values = values;
  for (const [key, s] of store.sent) if (!same(values[key], s.base)) store.sent.delete(key);
  // Compared as shown: a record that is only now written out in full, with its defaults, has not moved.
  for (const field of SETUP[kind].fields) {
    const k = store.kept.get(field.key);
    if (k && !same(valueOf(field, values), k.base)) store.kept.delete(field.key);
  }

  const value = (field: SetupField): SettingValue => {
    const s = store.sent.get(field.key);
    return s ? s.value : valueOf(field, values);
  };
  const allValues = (): Record<string, unknown> => ({ ...values, ...Object.fromEntries([...store.sent].map(([k, s]) => [k, s.value])) });

  /** Sends one change. Until the stored values move, what was sent is what is shown. `from`: the box it was typed in. */
  function send(change: SettingsChange, from?: { field: SetupField; text: string }): void {
    const mine = Object.entries(change).map(([key, v]) => [key, { value: v, base: values[key] }] as const);
    for (const [key, entry] of mine) {
      store.sent.set(key, entry);
      store.newest.set(key, entry);
      for (const of of [store.failed, store.kept, store.reasons]) of.delete(key);
    }
    const notSaved = (why?: SaveRefusal) => {
      for (const [key, entry] of mine) {
        if (store.sent.get(key) === entry) store.sent.delete(key);
        if (store.newest.get(key) !== entry) continue;
        store.failed.add(key);
        if (why) store.reasons.set(key, why);
        // What was typed is not thrown away, unless something newer was typed while this was on its way. When the
        // record holds it already (it was saved and only the answer was lost), there is nothing to keep.
        if (!from || store.typed.has(key)) continue;
        const stored = valueOf(from.field, store.values);
        if (!same(stored, entry.value)) store.kept.set(key, { text: from.text, base: stored });
      }
      store.redraw();
    };
    const read = (answer: unknown) => {
      if (isRefusal(answer)) notSaved(answer);
      else if (answer === false) notSaved();
    };
    const answer = onChange(change);
    if (answer instanceof Promise) {
      const answered = (ok: unknown) => { store.pending.delete(save); read(ok); };
      const save: Promise<void> = answer.then(answered, () => answered(false));
      store.pending.add(save);
    } else read(answer);
  }

  /** Checks one value and, when it is new, sends it. False when it was refused. `text`: what was typed for it. */
  function apply(field: SetupField, raw: unknown, text?: string): boolean {
    const { key } = field;
    const result = check(field, raw);
    if (!result.ok) { store.errors.set(key, result.errors[key]); redraw(); return false; }
    store.typed.delete(key);
    store.errors.delete(key);
    const next = result.change[key];
    // A stored null shows the default, so typing that default still has to be saved.
    const unsaved = !store.sent.has(key) && values[key] === null && !field.nullable;
    if (unsaved || !same(next, value(field))) {
      send({ [key]: next }, text === undefined ? undefined : { field, text });
    }
    redraw();
    return true;
  }

  const commit = (field: SetupField): boolean => {
    const raw = store.typed.get(field.key);
    return raw === undefined ? true : apply(field, parse(field, raw), raw);
  };

  /** `commit`, and text whose save failed is sent once more: it counts as typed and not applied again. */
  const commitAgain = (field: SetupField): boolean => {
    const k = store.kept.get(field.key);
    if (k) { store.typed.set(field.key, k.text); store.kept.delete(field.key); }
    return commit(field);
  };

  const shown = (field: SetupField) => isShown(kind, field, allValues());

  return {
    choices,
    value,
    shown,
    text: (field: SetupField) => store.typed.get(field.key) ?? store.kept.get(field.key)?.text ?? format(field, value(field)),
    /** True while this box holds text whose save failed. */
    unsaved: (field: SetupField) => store.kept.has(field.key),
    error: (field: SetupField) => store.errors.get(field.key),
    type: (field: SetupField, raw: string) => { store.typed.set(field.key, raw); store.kept.delete(field.key); redraw(); },
    /** True while this field holds typed text that is not applied yet. */
    typing: (field: SetupField) => store.typed.has(field.key),
    commit,
    /** Enter in a box. */
    enter: commitAgain,
    choose: (field: SetupField, value: unknown) => apply(field, value),
    /** The cards of a long list that are drawn now: all of them once it was opened, three until then. */
    cards(field: SetupField, options: readonly Option[]): readonly Option[] {
      if (options.length <= 3 || store.open.has(field.key)) return options;
      const three = threeOf(options, value(field), store.three.get(field.key));
      store.three.set(field.key, three.map((o) => o.value));
      return three;
    },
    showAll: (field: SetupField) => { store.open.add(field.key); redraw(); },
    /** Resolves once every save sent so far is answered; null when none is on its way. Then ask `allSaved`. */
    pending: (): Promise<unknown> | null => (store.pending.size ? Promise.all(store.pending) : null),
    /** Why one of the saves that failed since `allSaved` was last asked was not made, when one said. */
    why: () => lastReason(store, store.failed),
    /** Why the text these fields still hold as not saved was not saved, when one said. */
    whyUnsaved: (fields: readonly SetupField[]) => lastReason(store, new Set(fields.map((f) => f.key).filter((key) => store.kept.has(key)))),
    /** False when a save failed since the last time this was asked, and no newer one of that field took its place. */
    allSaved(): boolean {
      const fine = store.failed.size === 0;
      store.failed.clear();
      return fine;
    },
    /** Applies what is still being typed. A field that is out of the picture is left alone. */
    flush: (fields: readonly SetupField[]) => fields.filter(shown).forEach(commit),
    /**
     * For Next and Finish: applies what is typed, sends what was not saved once more, and marks what is still missing.
     * True when these fields may be left behind.
     */
    complete(fields: readonly SetupField[]): boolean {
      let fine = true;
      // Hidden fields never hold anyone back: there would be nothing on screen to put right.
      for (const field of fields.filter(shown)) {
        if (!commitAgain(field)) { fine = false; continue; }
        // It was filled in, and the save failed: "Fill this in" would be wrong. `allSaved` tells the caller.
        if (store.failed.has(field.key)) continue;
        const result = field.validation.required ? validateChange(kind, { [field.key]: value(field) }, { choices }) : null;
        if (result && !result.ok) { store.errors.set(field.key, result.errors[field.key]); fine = false; }
      }
      redraw();
      return fine;
    },
  };
}

export type Settings = ReturnType<typeof useSettings>;

function ChoiceControl({ field, settings, error }: ControlProps) {
  const name = useId();
  const note = `${name}-note`;
  const current = settings.value(field);
  const options = (field.optionsFrom ? settings.choices?.[field.optionsFrom] : field.options) ?? [];
  const cards = field.input === 'cards';
  const shown = cards ? settings.cards(field, options) : options;
  const list = useRef<HTMLDivElement>(null);
  // After "Show all", the keyboard goes to the first card that was not there before: the button it stood on is gone.
  const focusAt = useRef<number | null>(null);
  useEffect(() => {
    if (focusAt.current === null) return;
    list.current?.querySelectorAll('input')[focusAt.current]?.focus();
    focusAt.current = null;
  });
  const showAll = () => { focusAt.current = options.findIndex((o) => !shown.includes(o)); settings.showAll(field); };
  return (
    <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0" aria-describedby={note}>
      <legend className="p-0 font-medium">{field.label}</legend>
      <p id={note} role={error ? 'alert' : undefined} className={error ? 'text-sm text-bad' : 'text-sm text-mut'}>{error ?? field.help}</p>
      {options.length === 0 && <p className="text-mut">Nothing to choose yet.</p>}
      <div ref={list} className={cards ? 'grid gap-3 wide:grid-cols-2' : 'flex flex-wrap gap-x-6'}>
        {shown.map((o) => (cards ? (
          <SelectCard key={o.value} name={name} value={String(o.value)} checked={current === o.value} title={o.label}
            mark={o.suggested && options.length > 3 ? 'Suggested' : undefined} onSelect={() => settings.choose(field, o.value)}>
            {o.help}
          </SelectCard>
        ) : (
          <label key={o.value} className="flex min-h-target cursor-pointer items-center gap-2">
            <input type="radio" name={name} value={String(o.value)} checked={current === o.value} onChange={() => settings.choose(field, o.value)} />
            {o.label}
          </label>
        )))}
      </div>
      {shown.length < options.length && <Button variant="quiet" aria-label={`Show all: ${field.label}`} onClick={showAll}>Show all</Button>}
    </fieldset>
  );
}

/** The people of a preset: one row each, with how many, and a list to add from. */
function TeamControl({ field, settings, error }: ControlProps) {
  const id = useId();
  const team = settings.value(field) as TeamMember[];
  const name = (template: string) => field.options!.find((o) => o.value === template)?.label ?? 'A person';
  const rest = field.options!.filter((o) => !team.some((m) => m.template === o.value));
  const set = (next: TeamMember[]) => settings.choose(field, next);
  return (
    <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0" aria-describedby={`${id}-note`}>
      <legend className="p-0 font-medium">{field.label}</legend>
      <p id={`${id}-note`} role={error ? 'alert' : undefined} className={error ? 'text-sm text-bad' : 'text-sm text-mut'}>{error ?? field.help}</p>
      {team.length === 0 ? <p className="text-mut">Nobody yet.</p> : (
        <ul className="space-y-2">
          {team.map((m) => (
            <li key={m.template} className="box flex flex-wrap items-center gap-3 px-3 py-2">
              <span className="min-w-0 flex-1">{name(m.template)}</span>
              <select aria-label={`How many: ${name(m.template)}`} className="figures w-auto" value={String(m.count)}
                onChange={(e) => set(team.map((x) => (x.template === m.template ? { ...x, count: Number(e.target.value) } : x)))}>
                {Array.from({ length: TEAM_MAX }, (_, i) => <option key={i} value={String(i + 1)}>{i + 1}</option>)}
              </select>
              <Button variant="quiet" aria-label={`Remove ${name(m.template)}`} onClick={() => set(team.filter((x) => x.template !== m.template))}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      {rest.length > 0 && (
        <select aria-label="Add a person" value="" onChange={(e) => { if (e.target.value) set([...team, { template: e.target.value, count: 1 }]); }}>
          <option value="">Add a person</option>
          {rest.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
        </select>
      )}
    </fieldset>
  );
}

interface ControlProps { field: SetupField; settings: Settings; error: string | undefined }

function SelectControl({ field, settings, error }: ControlProps) {
  const current = settings.value(field);
  const listed = (field.optionsFrom ? settings.choices?.[field.optionsFrom] : field.options) ?? [];
  const blank = current === null || current === '';
  // A stored value that is not offered is still shown, never silently replaced by the first choice.
  const extra = !blank && !listed.some((o) => o.value === current)
    ? { value: current as string | number, label: field.optionsFrom ? 'The current choice' : `${current}${field.unit ?? ''}` }
    : null;
  return (
    <Field label={field.label} hint={field.help} error={error}>
      {(c) => (
        <select {...c} value={blank ? '' : String(current)}
          onChange={(e) => { const found = listed.find((o) => String(o.value) === e.target.value); settings.choose(field, found ? found.value : e.target.value); }}>
          {(blank || field.nullable) && <option value="">{field.empty ?? 'Choose one'}</option>}
          {extra && <option value={String(extra.value)}>{extra.label}</option>}
          {listed.map((o) => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
        </select>
      )}
    </Field>
  );
}

function TypedControl({ field, settings, error }: ControlProps) {
  const lines = field.input === 'textarea' || field.input === 'list';
  const simple = useMode() === 'simple';
  // Said in the field's own note, not as an alert: why it was not saved is announced elsewhere.
  const said = words('setting_not_saved');
  const hint = settings.unsaved(field) ? `${simple ? said.plain : `${said.tech}.`} ${field.help}` : field.help;
  return (
    <Field label={field.label} hint={hint} error={error}>
      {(c) => {
        const shared = {
          ...c,
          value: settings.text(field),
          required: field.validation.required,
          onChange: (e: { target: { value: string } }) => settings.type(field, e.target.value),
          onBlur: () => { settings.commit(field); },
        };
        if (lines) return <textarea {...shared} />;
        const { min, max } = field.validation;
        return (
          <input {...shared} type={field.input === 'date' ? 'date' : field.input === 'number' ? 'number' : 'text'}
            inputMode={field.input === 'number' ? 'numeric' : undefined}
            min={min === undefined ? undefined : min / (field.scale ?? 1)} max={max === undefined ? undefined : max / (field.scale ?? 1)}
            onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter') settings.enter(field); }} />
        );
      }}
    </Field>
  );
}

function CheckboxControl({ field, settings, error }: ControlProps) {
  const id = useId();
  return (
    <div>
      <label className="flex min-h-target cursor-pointer items-center gap-2 font-medium">
        <input type="checkbox" aria-describedby={`${id}-note`} checked={settings.value(field) === true} onChange={(e) => settings.choose(field, e.target.checked)} />
        {field.label}
      </label>
      <p id={`${id}-note`} role={error ? 'alert' : undefined} className={error ? 'text-sm text-bad' : 'text-sm text-mut'}>{error ?? field.help}</p>
    </div>
  );
}

export function FieldControl({ field, settings }: { field: SetupField; settings: Settings }) {
  const simple = useMode() === 'simple';
  const problem = settings.error(field);
  const p = { field, settings, error: problem && (simple ? problem.plain : problem.tech) };
  switch (field.input) {
    case 'cards': case 'radio': return <ChoiceControl {...p} />;
    case 'team': return <TeamControl {...p} />;
    case 'select': return <SelectControl {...p} />;
    case 'checkbox': return <CheckboxControl {...p} />;
    default: return <TypedControl {...p} />;
  }
}

/**
 * The fields of one step or section. In Simple mode the advanced ones wait behind "More settings"; one with something
 * wrong, or with text that was not saved, is never hidden.
 */
export function FieldList({ fields, settings }: { fields: readonly SetupField[]; settings: Settings }) {
  const simple = useMode() === 'simple';
  const [asked, setAsked] = useState(false);
  const draw = (f: SetupField) => <FieldControl key={f.key} field={f} settings={settings} />;
  const visible = fields.filter((f) => settings.shown(f));
  if (!simple) return <>{visible.map(draw)}</>;
  const more = visible.filter((f) => f.advanced);
  // Typing takes the "not saved" mark away, and must not fold away the box that is being typed in.
  if (!asked && more.some((f) => settings.unsaved(f))) setAsked(true);
  const forced = more.some((f) => settings.error(f) || settings.unsaved(f));
  const open = asked || forced;
  return (
    <>
      {visible.filter((f) => !f.advanced).map(draw)}
      {more.length > 0 && (
        <>
          {!forced && <Button variant="quiet" aria-expanded={open} onClick={() => setAsked(!asked)}>{open ? 'Fewer settings' : 'More settings'}</Button>}
          {open && more.map(draw)}
        </>
      )}
    </>
  );
}
