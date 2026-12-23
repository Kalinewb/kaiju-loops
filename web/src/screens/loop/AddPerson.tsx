// "Add a person" on the Loop page: a dashed card that opens the add form. Ready-made jobs (chips) fill the whole form, the
// person's fields follow, and nothing is sent until "Add this person". It is given the choices and `onAdd`, and fetches
// nothing. UX: a template gives a working start (Postel's law); the caller offers Undo (user control and freedom).
import { useRef, useState } from 'react';
import { PERSON_TEMPLATES, personFromTemplate } from '../../../../shared/presets.ts';
import { SETUP, defaultsOf, validateChange } from '../../../../shared/setup-schema.ts';
import type { Choices, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { FieldList, useSettings } from '../../setup/fields.tsx';

// The template chosen is kept in the draft, but is not a field to fill in: the chips are how it is chosen.
const FIELDS = SETUP.person.fields.filter((f) => f.key !== 'template');
const ALL = SETUP.person.fields;
/** A ready-made job's values for the settings the form has. When they work is not one: their loop decides that. */
const fromTemplate = (id: string, over: SettingsChange = {}): SettingsChange =>
  Object.fromEntries(Object.entries(personFromTemplate(id, over)).filter(([key]) => ALL.some((f) => f.key === key)));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function Form({ draft, choices, onTemplate, onAdd, onClose }: {
  draft: { current: SettingsChange };
  choices?: Choices;
  onTemplate: (id: string) => void;
  onAdd: (values: SettingsChange) => Promise<boolean> | boolean;
  onClose: () => void;
}) {
  const [, redraw] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Typing stores into the draft and answers true: nothing is sent until the button is pressed.
  const settings = useSettings({
    kind: 'person', values: draft.current, choices,
    onChange: (change) => { draft.current = { ...draft.current, ...change }; redraw((n) => n + 1); return true; },
  });

  async function add() {
    setProblem(null);
    // What is still being typed counts, and a field that is missing is marked beside the field.
    settings.flush(FIELDS);
    const complete = settings.complete(FIELDS);
    const result = validateChange('person', draft.current, { choices });
    if (!result.ok || !complete) {
      // `complete` marks the fields it can; any other first problem is told here, so nothing is left unsaid.
      if (!result.ok && complete) setProblem(Object.values(result.errors)[0].plain);
      return;
    }
    setBusy(true);
    let ok = false;
    try { ok = (await onAdd(result.change)) !== false; } catch { ok = false; }
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add a person" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <div className="space-y-2">
        <h3 className="font-medium">Start from a ready-made job</h3>
        <div className="flex flex-wrap gap-2">
          {Object.entries(PERSON_TEMPLATES).map(([id, t]) => (
            <Button key={id} aria-pressed={draft.current.template === id}
              onClick={() => { settings.flush(FIELDS); onTemplate(id); }}>{t.name}</Button>
          ))}
        </div>
      </div>
      <FieldList fields={FIELDS} settings={settings} />
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void add(); }}>Add this person</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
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

  if (!open) {
    return <Button className="w-full border-dashed" onClick={() => setOpen(true)}>Add a person</Button>;
  }
  return <Form key={key} draft={draft} choices={choices} onTemplate={applyTemplate} onAdd={onAdd} onClose={close} />;
}
