// "Add a person" on the Loop page: a dashed card that opens the add form. Ready-made jobs (chips) fill the whole form, the
// person's fields follow, and nothing is sent until "Add this person". The form is one question per step when the setup
// view is Guided, and one page otherwise; both fill in the same draft, so switching keeps it. It is given the choices and
// `onAdd`, and fetches nothing. UX: a template gives a working start (Postel's law); one question at a time (Hick's Law,
// chunking); progress is shown (Zeigarnik effect); the caller offers Undo (user control and freedom); a wait says what it
// is (Doherty Threshold). Each opening of the form is its own, with its own draft, typed text, guided step and wait.
// Switching the view keeps the step; a new opening, or a closed one brought back, starts at step 1. Closing a form
// that was filled in offers Undo, so unfinished work can be taken up again and no question interrupts (Flow). An add that
// fails after its form was closed offers to open that same form again, in a message that stays until it is closed, so
// nothing written is lost (Zeigarnik effect, Postel's law). A form that is open then is closed first, as "Close" does it.
// That message names its person, and says "was not added" only when that is known: without an answer the person may have
// been added, so it says to look at the list first (Mental Model).
import { useEffect, useReducer, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { PERSON_TEMPLATES, personFromTemplate } from '../../../../shared/presets.ts';
import { SETUP, defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { Choices, Problem, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { useMode } from '../../lib/mode.ts';
import { useSetupView } from '../../lib/setup-view.ts';
import { dismiss, toast } from '../../lib/toast.ts';
import { offerUndo } from '../../lib/undo.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';
import type { TypedText } from '../../setup/fields.tsx';
import { Wizard } from '../../setup/Wizard.tsx';
import type { StepPlace } from '../../setup/Wizard.tsx';

// The template chosen is kept in the draft, but is not a field to fill in: the chips are how it is chosen.
const FIELDS = SETUP.person.fields.filter((f) => f.key !== 'template');
const ALL = SETUP.person.fields;
/** A ready-made job's values for the settings the form has. When they work is not one: their loop decides that. */
const fromTemplate = (id: string, over: SettingsChange = {}): SettingsChange =>
  Object.fromEntries(Object.entries(personFromTemplate(id, over)).filter(([key]) => ALL.some((f) => f.key === key)));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The whole draft, checked the same way for both views. */
const checkDraft = (draft: SettingsChange, choices?: Choices) => validateChange('person', draft, { choices });

type Heading = RefObject<HTMLHeadingElement | null>;

function Jobs({ chosen, heading, onPick }: { chosen: unknown; heading: Heading; onPick: (id: string) => void }) {
  return (
    <div className="space-y-2">
      <h3 ref={heading} tabIndex={-1} className="font-medium">Start from a ready-made job</h3>
      <div className="flex flex-wrap gap-2">
        {Object.entries(PERSON_TEMPLATES).map(([id, t]) => (
          <Button key={id} aria-pressed={chosen === id} onClick={() => onPick(id)}>{t.name}</Button>
        ))}
      </div>
    </div>
  );
}

const ADDING = 'Adding this person…';

/** How an add ended. 'unanswered': no answer came in time, so the person may have been added. */
export type AddEnd = 'added' | 'failed' | 'unanswered';

/** One opening of the form. The answer to an add touches only the opening it was sent from. */
interface Opening {
  draft: { current: SettingsChange };
  /** Text typed and not applied, such as a refused name: it outlives a change of view and a ready-made job. */
  typed: TypedText;
  /** The step the guided view is on. Not a whole settings store: saves kept in one would outlive a ready-made job. */
  place: StepPlace;
  /** The ready-made job last pressed. */
  last: string | null;
  /** True while this opening's add is on its way. Changed in place, so a second press before the next draw sees it. */
  adding: boolean;
}
const newOpening = (): Opening => ({ draft: { current: defaultsOf('person') }, typed: new Map(), place: { step: null }, last: null, adding: false });

/** Whether closing would lose something: a ready-made job, a changed value, or text typed and not applied. */
function filled({ draft, typed, last }: Opening): boolean {
  const defaults = defaultsOf('person');
  return last !== null || Object.entries(draft.current).some(([key, v]) => !same(v, defaults[key]))
    || [...typed.values()].some((text) => text.trim() !== '');
}

interface FormProps {
  draft: { current: SettingsChange };
  typed: TypedText;
  place: StepPlace;
  adding: boolean;
  choices?: Choices;
  /** The first heading of the form, where the keyboard goes when a closed form is brought back. */
  heading: Heading;
  onTemplate: (id: string) => void;
  /** Adds the person, and closes the form when that worked. */
  onSend: (values: SettingsChange) => Promise<void>;
  onClose: () => void;
}

/** What both views share: typing stores into the draft and answers true, so nothing is sent until the last button. */
function useDraft(draft: FormProps['draft'], typed: TypedText, choices?: Choices) {
  const [, redraw] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  const keep = (change: SettingsChange) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; };
  return { props: { kind: 'person' as const, values: draft.current, typed, choices, onChange: keep }, problem, setProblem };
}

/** What is wrong and is marked at no field, in the wording of the mode, as the fields do it. */
function Told({ problem }: { problem: Problem | null }) {
  const simple = useMode() === 'simple';
  return problem ? <p role="alert" className="text-sm text-bad">{simple ? problem.plain : problem.tech}</p> : null;
}

function OnePage({ draft, typed, adding, choices, heading, onTemplate, onSend, onClose }: FormProps) {
  const { props, problem, setProblem } = useDraft(draft, typed, choices);
  const settings = useSettings(props);

  async function add() {
    if (adding) return;
    setProblem(null);
    // What is still being typed counts, and a field that is missing is marked beside the field.
    settings.flush(FIELDS);
    const complete = settings.complete(FIELDS);
    const result = checkDraft(draft.current, choices);
    if (!result.ok || !complete) {
      // `complete` marks the fields it can; any other first problem is told here, so nothing is left unsaid.
      if (!result.ok && complete) setProblem(Object.values(result.errors)[0]);
      return;
    }
    await onSend(result.change);
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a person" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <Jobs chosen={draft.current.template} heading={heading} onPick={(id) => { settings.flush(FIELDS); onTemplate(id); }} />
      <FieldList fields={FIELDS} settings={settings} />
      <Told problem={problem} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={adding} onClick={(e) => { e.preventDefault(); void add(); }}>Add this person</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
        <p role="status" className="self-center text-sm text-mut">{adding && ADDING}</p>
      </div>
    </form>
  );
}

function Steps({ draft, typed, place, adding, choices, heading, onTemplate, onSend, onClose }: FormProps) {
  const { props, problem, setProblem } = useDraft(draft, typed, choices);

  // Each step has checked its own fields; this is the last look at the whole.
  function add() {
    setProblem(null);
    const result = checkDraft(draft.current, choices);
    if (!result.ok) { setProblem(Object.values(result.errors)[0]); return; }
    return onSend(result.change);
  }

  return (
    <div className="space-y-2">
      <Wizard {...props} place={place} onChange={(change) => { setProblem(null); return props.onChange(change); }} label="Add a person" finishLabel="Add this person" omit={['template']} onDone={add} waitWords={ADDING} sending={adding}
        top={(settings) => <Jobs chosen={draft.current.template} heading={heading} onPick={(id) => { settings.flush(FIELDS); onTemplate(id); }} />} />
      <Told problem={problem} />
      <Button variant="quiet" onClick={onClose}>Close</Button>
    </div>
  );
}

export function AddPerson({ choices, onAdd }: {
  choices?: Choices;
  /** Unless it resolves to 'added', the form and its values stay. */
  onAdd: (values: SettingsChange) => Promise<AddEnd> | AddEnd;
}) {
  const [opening, setOpening] = useState<Opening | null>(null);
  // A new key makes the form start again from the draft, so no half-typed text or old save outlives a template.
  const [key, setKey] = useState(0);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const view = useSetupView();
  const addButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Where the keyboard goes once the next draw has put that place on screen.
  const focusOn = useRef<Heading | RefObject<HTMLButtonElement | null> | null>(null);
  useEffect(() => { focusOn.current?.current?.focus(); focusOn.current = null; });
  // The opening on screen, for an answer that comes after the draw it was sent from.
  const shown = useRef<Opening | null>(null);
  shown.current = opening;
  // The messages that bring a closed form back. Those after "Close" go when a newer form is opened; those after a failed
  // add stay, being the only way back. All go when this page is left.
  const closed = useRef(new Set<number>());
  const failed = useRef(new Set<number>());
  const withdraw = (messages: Set<number>) => { messages.forEach(dismiss); messages.clear(); };
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; withdraw(closed.current); withdraw(failed.current); };
  }, []);

  if (!opening) {
    return <Button ref={addButton} className="w-full border-dashed" onClick={() => { withdraw(closed.current); setOpening(newOpening()); }}>Add a person</Button>;
  }
  const { draft, typed } = opening;

  // A template sets the whole form. What the person changed since the last start is kept; a template value is not.
  function applyTemplate(from: Opening, id: string) {
    const was = { ...defaultsOf('person'), ...(from.last ? fromTemplate(from.last) : {}) };
    const kept: SettingsChange = {};
    for (const f of FIELDS) {
      if (Object.hasOwn(draft.current, f.key) && !same(draft.current[f.key], was[f.key])) kept[f.key] = draft.current[f.key];
    }
    draft.current = { ...defaultsOf('person'), ...fromTemplate(id, kept) };
    from.last = id;
    setKey((n) => n + 1);
  }
  // Closes that opening only: one opened after it stays as it is.
  const close = (from: Opening) => setOpening((now) => (now === from ? null : now));

  // "Close" by hand. While the person is being added there is no Undo: the answer brings its own message.
  function leave(from: Opening) {
    close(from);
    focusOn.current = addButton;
    if (from.adding || !filled(from)) return;
    closed.current.add(offerUndo('Closed. This person was not added.', async () => bringBack(from), 'The form is open again.'));
  }

  // Puts a closed opening on screen again. One that is open now is closed first, so neither of the two is lost.
  function bringBack(from: Opening) {
    if (shown.current && shown.current !== from) leave(shown.current);
    focusOn.current = heading;
    // Back at step 1, where that heading is.
    from.place.step = null;
    // A new start of the form, so nothing marked or half done in the other one is carried over.
    setKey((n) => n + 1);
    setOpening(from);
  }

  // Kept with the opening, not in a view: switching views while the server answers must not allow a second request.
  async function send(from: Opening, values: SettingsChange) {
    if (from.adding) return;
    from.adding = true;
    redraw();
    let end: AddEnd = 'failed';
    try { end = await onAdd(values); } catch { end = 'failed'; }
    from.adding = false;
    if (end === 'added') { close(from); return; }
    redraw();
    // With the form on screen the page's reason is enough. Without it, this is the way back to what was written.
    if (!here.current || shown.current === from) return;
    // The name that was sent: a person cannot be sent without one.
    const what = end === 'unanswered' ? 'may have been added. Look at the list of people before you add them again.' : 'was not added.';
    failed.current.add(toast(`${String(values.name)} ${what} What you filled in is kept.`,
      { tone: 'bad', action: { label: 'Open the form again', run: () => bringBack(from) } }));
  }

  const Form = view === 'guided' ? Steps : OnePage;
  return <Form key={key} draft={draft} typed={typed} place={opening.place} adding={opening.adding} choices={choices} heading={heading}
    onTemplate={(id) => applyTemplate(opening, id)} onSend={(values) => send(opening, values)} onClose={() => leave(opening)} />;
}
