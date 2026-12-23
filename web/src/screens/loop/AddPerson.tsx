// "Add a person" on the Loop page: a dashed card that opens the add form. Ready-made jobs (chips) fill the whole form, the
// person's fields follow, and nothing is sent until "Add this person". The form is one question per step when the setup
// view is Guided, and one page otherwise; both fill in the same draft, so switching keeps it. It is given the choices and
// `onAdd`, and fetches nothing. UX: a template gives a working start (Postel's law); one question at a time (Hick's Law,
// chunking); progress is shown (Zeigarnik effect); the caller offers Undo (user control and freedom); a wait says what it
// is (Doherty Threshold). Each opening of the form is its own, with its own draft, typed text and wait.
import { useReducer, useState } from 'react';
import { PERSON_TEMPLATES, personFromTemplate } from '../../../../shared/presets.ts';
import { SETUP, defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { Choices, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { useSetupView } from '../../lib/setup-view.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';
import type { TypedText } from '../../setup/fields.tsx';
import { Wizard } from '../../setup/Wizard.tsx';

// The template chosen is kept in the draft, but is not a field to fill in: the chips are how it is chosen.
const FIELDS = SETUP.person.fields.filter((f) => f.key !== 'template');
const ALL = SETUP.person.fields;
/** A ready-made job's values for the settings the form has. When they work is not one: their loop decides that. */
const fromTemplate = (id: string, over: SettingsChange = {}): SettingsChange =>
  Object.fromEntries(Object.entries(personFromTemplate(id, over)).filter(([key]) => ALL.some((f) => f.key === key)));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The whole draft, checked the same way for both views. */
const checkDraft = (draft: SettingsChange, choices?: Choices) => validateChange('person', draft, { choices });

function Jobs({ chosen, onPick }: { chosen: unknown; onPick: (id: string) => void }) {
  return (
    <div className="space-y-2">
      <h3 className="font-medium">Start from a ready-made job</h3>
      <div className="flex flex-wrap gap-2">
        {Object.entries(PERSON_TEMPLATES).map(([id, t]) => (
          <Button key={id} aria-pressed={chosen === id} onClick={() => onPick(id)}>{t.name}</Button>
        ))}
      </div>
    </div>
  );
}

const ADDING = 'Adding this person…';

/** One opening of the form. The answer to an add touches only the opening it was sent from. */
interface Opening {
  draft: { current: SettingsChange };
  /** Text typed and not applied, such as a refused name: it outlives a change of view and a ready-made job. */
  typed: TypedText;
  /** The ready-made job last pressed. */
  last: string | null;
  /** True while this opening's add is on its way. Changed in place, so a second press before the next draw sees it. */
  adding: boolean;
}
const newOpening = (): Opening => ({ draft: { current: defaultsOf('person') }, typed: new Map(), last: null, adding: false });

interface FormProps {
  draft: { current: SettingsChange };
  typed: TypedText;
  adding: boolean;
  choices?: Choices;
  onTemplate: (id: string) => void;
  /** Adds the person, and closes the form when that worked. */
  onSend: (values: SettingsChange) => Promise<void>;
  onClose: () => void;
}

/** What both views share: typing stores into the draft and answers true, so nothing is sent until the last button. */
function useDraft(draft: FormProps['draft'], typed: TypedText, choices?: Choices) {
  const [, redraw] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const keep = (change: SettingsChange) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; };
  return { props: { kind: 'person' as const, values: draft.current, typed, choices, onChange: keep }, problem, setProblem };
}

const Told = ({ problem }: { problem: string | null }) => (problem ? <p role="alert" className="text-sm text-bad">{problem}</p> : null);

function OnePage({ draft, typed, adding, choices, onTemplate, onSend, onClose }: FormProps) {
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
      if (!result.ok && complete) setProblem(Object.values(result.errors)[0].plain);
      return;
    }
    await onSend(result.change);
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a person" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <Jobs chosen={draft.current.template} onPick={(id) => { settings.flush(FIELDS); onTemplate(id); }} />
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

function Steps({ draft, typed, adding, choices, onTemplate, onSend, onClose }: FormProps) {
  const { props, problem, setProblem } = useDraft(draft, typed, choices);

  // Each step has checked its own fields; this is the last look at the whole.
  function add() {
    setProblem(null);
    const result = checkDraft(draft.current, choices);
    if (!result.ok) { setProblem(Object.values(result.errors)[0].plain); return; }
    return onSend(result.change);
  }

  return (
    <div className="space-y-2">
      <Wizard {...props} onChange={(change) => { setProblem(null); return props.onChange(change); }} label="Add a person" finishLabel="Add this person" omit={['template']} onDone={add} waitWords={ADDING} sending={adding}
        top={(settings) => <Jobs chosen={draft.current.template} onPick={(id) => { settings.flush(FIELDS); onTemplate(id); }} />} />
      <Told problem={problem} />
      <Button variant="quiet" onClick={onClose}>Close</Button>
    </div>
  );
}

export function AddPerson({ choices, onAdd }: {
  choices?: Choices;
  /** Resolves to false when the person was not added: the form and its values stay. */
  onAdd: (values: SettingsChange) => Promise<boolean> | boolean;
}) {
  const [opening, setOpening] = useState<Opening | null>(null);
  // A new key makes the form start again from the draft, so no half-typed text or old save outlives a template.
  const [key, setKey] = useState(0);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const view = useSetupView();

  if (!opening) {
    return <Button className="w-full border-dashed" onClick={() => setOpening(newOpening())}>Add a person</Button>;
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

  // Kept with the opening, not in a view: switching views while the server answers must not allow a second request.
  async function send(from: Opening, values: SettingsChange) {
    if (from.adding) return;
    from.adding = true;
    redraw();
    let ok = false;
    try { ok = (await onAdd(values)) !== false; } catch { ok = false; }
    from.adding = false;
    if (ok) close(from);
    else redraw();
  }

  const Form = view === 'guided' ? Steps : OnePage;
  return <Form key={key} draft={draft} typed={typed} adding={opening.adding} choices={choices}
    onTemplate={(id) => applyTemplate(opening, id)} onSend={(values) => send(opening, values)} onClose={() => close(opening)} />;
}
