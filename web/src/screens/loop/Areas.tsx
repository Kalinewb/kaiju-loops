// Sensitive areas on the Loop page: "A change is raised one level when it touches a sensitive area." One chip per area,
// each with Change and Remove, and "Add an area". Change and Add open the same small form, one at a time. It is given its
// rows and reports what was pressed; it fetches nothing. UX: Remove and Save act at once and the caller offers Undo,
// never a dialog (user control and freedom); the buttons sit by their area (Law of Proximity); 44 px targets (Fitts's law).
import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import { Field } from '../../components/Field.tsx';
import { useMode } from '../../lib/mode.ts';

export interface AreaRow { id: string; name: string; globs: string[] }

/** One path per line; blank lines are dropped. */
export const globsOf = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** What a change sends: only the parts that differ. */
export interface AreaEdit { name?: string; globs?: string[] }

const differs = (a: string[], b: string[]) => JSON.stringify(a) !== JSON.stringify(b);

/** Without `area` it adds one. With it, it changes that one, starting from what is stored. */
function Form({ area, onSend, onClose, formRef }: {
  area?: AreaRow;
  onSend: (name: string, globs: string[], edit: AreaEdit) => Promise<boolean> | boolean;
  onClose: () => void;
  formRef: RefObject<HTMLFormElement | null>;
}) {
  // What the fields were filled with. A list read again changes `area`, never what is typed.
  const [opened] = useState(area);
  const [name, setName] = useState(opened?.name ?? '');
  const [files, setFiles] = useState(opened?.globs.join('\n') ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);
  const here = useRef(true);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    here.current = true;
    if (opened) first.current?.focus();
    return () => { here.current = false; };
  }, [opened]);

  /** A part is sent when it was edited here and is not what is stored now, so an untouched one never undoes another's change. */
  function editOf(typed: string, globs: string[]): AreaEdit {
    const edit: AreaEdit = {};
    if (area && opened) {
      if (typed !== opened.name && typed !== area.name) edit.name = typed;
      if (differs(globs, opened.globs) && differs(globs, area.globs)) edit.globs = globs;
    }
    return edit;
  }

  async function send() {
    if (sending.current) return;
    const typed = name.trim();
    const globs = globsOf(files);
    if (!typed) { setProblem('Give the area a name.'); return; }
    if (globs.length === 0) { setProblem('Name at least one file or folder, one per line.'); return; }
    setProblem(null);
    const edit = editOf(typed, globs);
    if (area && Object.keys(edit).length === 0) { onClose(); return; }
    sending.current = true;
    setBusy(true);
    let ok = false;
    try { ok = (await onSend(typed, globs, edit)) !== false; } catch { ok = false; }
    sending.current = false;
    // A form closed in the meantime has nothing left to close: another one may be open by now.
    if (!here.current) return;
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <form ref={formRef} noValidate className="box space-y-4 p-4" aria-label={area ? 'Change an area' : 'Add an area'} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <Field label="Name">
        {(c) => <input {...c} ref={first} type="text" className="min-h-target w-full rounded-ui border border-field bg-panel px-3" value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label="Files or folders" hint="One per line.">
        {(c) => <textarea {...c} rows={4} className="mono w-full rounded-ui border border-field bg-panel px-3 py-2" value={files} onChange={(e) => setFiles(e.target.value)} />}
      </Field>
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void send(); }}>{area ? 'Save' : 'Add this area'}</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

/** Whether the keyboard has nowhere left to be, or is still inside `form`. */
function free(form: HTMLFormElement | null): boolean {
  const at = document.activeElement;
  return !at || at === document.body || !at.isConnected || !!form?.contains(at);
}

export function Areas({ rows, onRemove, onAdd, onChange }: {
  rows: AreaRow[];
  onRemove: (id: string) => void;
  /** Resolves to false when the area was not added: the form and what was typed stay. */
  onAdd: (name: string, globs: string[]) => Promise<boolean> | boolean;
  /** Resolves to false when the area was not changed: the form and what was typed stay. */
  onChange: (id: string, edit: AreaEdit) => Promise<boolean> | boolean;
}) {
  const heading = useId();
  const advanced = useMode() === 'advanced';
  // One form at a time: adding, or changing the area with this id.
  const [open, setOpen] = useState<{ add: true } | { id: string } | null>(null);
  const changing = open && 'id' in open ? open.id : null;
  const edited = changing === null ? undefined : rows.find((r) => r.id === changing);
  const gone = changing !== null && !edited;
  const title = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (!gone) return;
    setOpen(null);
    // The form has left the page already, so a keyboard that was in it is now nowhere.
    if (free(null)) title.current?.focus();
  }, [gone]);

  /** Closes the change form and gives the keyboard back, unless the person has moved on to something else. */
  function closeChange(id: string) {
    if (free(form.current)) (buttons.current.get(id) ?? title.current)?.focus();
    setOpen(null);
  }

  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 ref={title} id={heading} tabIndex={-1} className="text-lg">Sensitive areas</h2>
      <p className="text-mut">A change is raised one level when it touches a sensitive area.</p>
      {rows.length === 0
        ? <p>No sensitive areas yet.</p>
        : (
          <ul className="flex flex-wrap gap-2">
            {rows.map((row) => (
              <li key={row.id} className="flex max-w-full flex-wrap items-center gap-1">
                <Chip className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                  {row.name}
                  {advanced && <span className="mono ml-2 text-mut">{row.globs.join(', ')}</span>}
                </Chip>
                <Button ref={(n) => { if (n) buttons.current.set(row.id, n); else buttons.current.delete(row.id); }} onClick={() => setOpen({ id: row.id })} aria-label={`Change: ${row.name}`}>Change</Button>
                <Button variant="danger" onClick={() => onRemove(row.id)} aria-label={`Remove: ${row.name}`}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
      {edited && <Form key={edited.id} formRef={form} area={edited} onSend={(_name, _globs, edit) => onChange(edited.id, edit)} onClose={() => closeChange(edited.id)} />}
      {open && 'add' in open
        ? <Form key="add" formRef={form} onSend={onAdd} onClose={() => setOpen(null)} />
        : <Button onClick={() => setOpen({ add: true })}>Add an area</Button>}
    </section>
  );
}
