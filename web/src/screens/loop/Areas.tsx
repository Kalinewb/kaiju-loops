// Sensitive areas on the Loop page: "A change is raised one level when it touches a sensitive area." One chip per area,
// each with Remove, and "Add an area" opening a small form. It is given its rows and reports what was pressed; it
// fetches nothing. UX: Remove acts at once and the caller offers Undo, never a dialog (user control and freedom);
// every target is 44 px (Fitts's law).
import { useId, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import { Field } from '../../components/Field.tsx';
import { useMode } from '../../lib/mode.ts';

export interface AreaRow { id: string; name: string; globs: string[] }

/** One path per line; blank lines are dropped. */
export const globsOf = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

function Form({ onAdd, onClose }: { onAdd: (name: string, globs: string[]) => Promise<boolean> | boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [files, setFiles] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function add() {
    const globs = globsOf(files);
    if (!name.trim()) { setProblem('Give the area a name.'); return; }
    if (globs.length === 0) { setProblem('Name at least one file or folder, one per line.'); return; }
    setProblem(null);
    setBusy(true);
    let ok = false;
    try { ok = (await onAdd(name.trim(), globs)) !== false; } catch { ok = false; }
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Add an area" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <Field label="Name">
        {(c) => <input {...c} type="text" className="min-h-target w-full rounded-ui border border-field bg-panel px-3" value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label="Files or folders" hint="One per line.">
        {(c) => <textarea {...c} rows={4} className="mono w-full rounded-ui border border-field bg-panel px-3 py-2" value={files} onChange={(e) => setFiles(e.target.value)} />}
      </Field>
      {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" disabled={busy} onClick={(e) => { e.preventDefault(); void add(); }}>Add this area</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

export function Areas({ rows, onRemove, onAdd }: {
  rows: AreaRow[];
  onRemove: (id: string) => void;
  /** Resolves to false when the area was not added: the form and what was typed stay. */
  onAdd: (name: string, globs: string[]) => Promise<boolean> | boolean;
}) {
  const heading = useId();
  const advanced = useMode() === 'advanced';
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby={heading} className="space-y-3">
      <h2 id={heading} className="text-lg">Sensitive areas</h2>
      <p className="text-mut">A change is raised one level when it touches a sensitive area.</p>
      {rows.length === 0
        ? <p>No sensitive areas yet.</p>
        : (
          <ul className="flex flex-wrap gap-2">
            {rows.map((row) => (
              <li key={row.id} className="flex items-center gap-1">
                <Chip>
                  {row.name}
                  {advanced && <span className="mono ml-2 text-mut">{row.globs.join(', ')}</span>}
                </Chip>
                <Button variant="danger" onClick={() => onRemove(row.id)} aria-label={`Remove: ${row.name}`}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
      {open
        ? <Form onAdd={onAdd} onClose={() => setOpen(false)} />
        : <Button onClick={() => setOpen(true)}>Add an area</Button>}
    </section>
  );
}
