// "Add a person" on the Loop page: a dashed card that opens the add form. Ready-made jobs (chips) fill the whole form, the
// person's fields follow, and nothing is sent until "Add this person". The form is one question per step when the setup
// view is Guided, and one page otherwise; both fill in the same draft, so switching keeps it. It is given the choices and
// `onAdd`, and fetches nothing. UX: a template gives a working start (Postel's law); one question at a time (Hick's Law,
// chunking); progress is shown (Zeigarnik effect); the caller offers Undo (user control and freedom).
import { useRef, useState } from 'react';
import { PERSON_TEMPLATES, personFromTemplate } from '../../../../shared/presets.ts';
import { SETUP, defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { Choices, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { useSetupView } from '../../lib/setup-view.ts';
import { FieldList, useSettings } from '../../setup/fields.tsx';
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

interface FormProps {
  draft: { current: SettingsChange };
  choices?: Choices;
  onTemplate: (id: string) => void;
  /** Adds the person, and closes the form when that worked. */
  onSend: (values: SettingsChange) => Promise<void>;
  onClose: () => void;
}

/** What both views share: typing stores into the draft and answers true, so nothing is sent until the last button. */
function useDraft(draft: FormProps['draft'], choices?: Choices) {
  const [, redraw] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const keep = (change: SettingsChange) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; };
  return { props: { kind: 'person' as const, values: draft.current, choices, onChange: keep }, problem, setProblem };
}

const Told = ({ problem }: { problem: string | null }) => (problem ? <p role="alert" className="text-sm text-bad">{problem}</p> : null);

function OnePage({ draft, choices, onTemplate, onSend, onClose }: FormProps) {
  const [busy, setBusy] = useState(false);
  const { props, problem, setProblem } = useDraft(draft, choices);
  const settings = useSettings(props);

  async function add() {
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
    setBusy(true);
    await onSend(result.change);
    setBusy(false);
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a person" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <Jobs chosen={draft.current.template} onPick={(id) => { settings.flush(FIELDS); onTemplate(id); }} />
      <FieldList fields={FIELDS} settings={settings} />
      <Told problem={problem} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void add(); }}>Add this person</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

function Steps({ draft, choices, onTemplate, onSend, onClose }: FormProps) {
  const { props, problem, setProblem } = useDraft(draft, choices);

  // Each step has checked its own fields; this is the last look at the whole.
  function add() {
    setProblem(null);
    const result = checkDraft(draft.current, choices);
    if (!result.ok) { setProblem(Object.values(result.errors)[0].plain); return; }
    return onSend(result.change);
  }

  return (
    <div className="space-y-2">
      <Wizard {...props} onChange={(change) => { setProblem(null); return props.onChange(change); }} label="Add a person" finishLabel="Add this person" omit={['template']} onDone={add}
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
  const [open, setOpen] = useState(false);
  // A new key makes the form start again from the draft, so no half-typed text or old save outlives a template.
  const [key, setKey] = useState(0);
  const draft = useRef<SettingsChange>(defaultsOf('person'));
  const last = useRef<string | null>(null);
  const view = useSetupView();
  // Here, not in a view: switching views while the server answers must not allow a second request.
  const adding = useRef(false);

  // A template sets the whole form. What the person changed since the last start is kept; a template value is not.
  function applyTemplate(id: string) {
    const was = { ...defaultsOf('person'), ...(last.current ? fromTemplate(last.current) : {}) };
    const kept: SettingsChange = {};
    for (const f of FIELDS) {
      if (Object.hasOwn(draft.current, f.key) && !same(draft.current[f.key], was[f.key])) kept[f.key] = draft.current[f.key];
    }
    draft.current = { ...defaultsOf('person'), ...fromTemplate(id, kept) };
    last.current = id;
    setKey((n) => n + 1);
  }
  const close = () => { setOpen(false); draft.current = defaultsOf('person'); last.current = null; setKey((n) => n + 1); };

  async function send(values: SettingsChange) {
    if (adding.current) return;
    adding.current = true;
    let ok = false;
    try { ok = (await onAdd(values)) !== false; } catch { ok = false; }
    adding.current = false;
    if (ok) close();
  }

  if (!open) {
    return <Button className="w-full border-dashed" onClick={() => setOpen(true)}>Add a person</Button>;
  }
  const Form = view === 'guided' ? Steps : OnePage;
  return <Form key={key} draft={draft} choices={choices} onTemplate={applyTemplate} onSend={send} onClose={close} />;
}
