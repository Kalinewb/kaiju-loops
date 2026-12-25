// "Your own presets" on the Loop page (design: screens.md "Preset"): save this loop's working team under a name, see
// the saved ones, remove one, and carry one as a file ("Save as a file", "Import a preset file"). Saving, importing and
// removing act at once and offer Undo, never a dialog. The keyboard follows what was done.
import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { PRESET_FILE_MAX } from '../../../../shared/preset-file.ts';
import { SETUP, validateChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { ReadAgain } from '../../components/ReadAgain.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { cx, useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

// The server publishes `loops` when a preset is saved or removed, and when a loop takes one.
const TOPICS = ['loops'] as const;

// What server/routes/presets.ts answers.
interface PresetView { id: string; name: string; line: string; people: string; usedBy: string[] }
interface PresetChanged { changeId: string; note: { plain: string } }

const [NAME, LINE] = ['name', 'line'].map((key) => SETUP.preset.fields.find((f) => f.key === key)!);
const INPUT = 'min-h-target w-full rounded-ui border border-field bg-panel px-3';

const told = (done: PresetChanged) => offerUndo(done.note.plain, () => undoChange(done.changeId));

function SaveForm({ project, onClose }: { project: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [line, setLine] = useState('');
  const [missing, setMissing] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [, once] = useOnce();
  // True only while the request is out: a form that is not filled in sends nothing, so it shows no Saving line.
  const [sending, setSending] = useState(false);
  const savingId = useId();
  const first = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { first.current?.focus(); }, []);
  useEffect(() => { if (refusal) alert.current?.focus(); }, [refusal]);

  const save = () => once(async () => {
    setRefusal(null);
    const checked = validateChange('preset', { name, line });
    if (!checked.ok) { setMissing(Object.values(checked.errors)[0].plain); return; }
    setMissing(null);
    const given = checked.change as { name: string; line: string };
    setSending(true);
    try {
      told(await req<PresetChanged>('POST', `/projects/${encodeURIComponent(project)}/presets`,
        given.line ? given : { name: given.name }, 'action_no_answer'));
      onClose();
    } catch (x) {
      setRefusal(bothWords(x));
      rereadIfUnanswered(x);
    } finally {
      setSending(false);
    }
  });

  const off = offWhile(sending, savingId);
  return (
    <form noValidate className="box space-y-4 p-4" aria-label="Save this setup as my preset" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label={NAME.label} hint={NAME.help} error={missing}>
        {(c) => <input {...c} ref={first} type="text" maxLength={NAME.validation.maxLength} className={INPUT} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label={LINE.label} hint={LINE.help}>
        {(c) => <input {...c} type="text" maxLength={LINE.validation.maxLength} className={INPUT} value={line} onChange={(e) => setLine(e.target.value)} />}
      </Field>
      <p className="text-sm text-mut">Keeps who is working in this loop and how many. What you changed on a person, the goal and the pace stay with this loop.</p>
      {refusal && <p ref={alert} tabIndex={-1} role="alert" className="text-sm text-bad"><Said {...refusal} /></p>}
      {sending && <Saving id={savingId} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" {...off} onClick={(e) => { e.preventDefault(); void save(); }}>Save preset</Button>
        <Button variant="quiet" {...off} onClick={() => { if (!sending) onClose(); }}>Cancel</Button>
      </div>
    </form>
  );
}

// A character takes at most three bytes, and three more may mark the start of the file: enough bytes to hold one
// character past the limit, which is all the server needs to refuse a file that is too long.
const BYTES_READ = (PRESET_FILE_MAX + 1) * 3 + 3;
const UNREADABLE = { plain: 'That file could not be read. Choose it again, or choose another.', tech: 'The browser could not read the chosen file.' };

function ImportFile() {
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [busy, once] = useOnce();
  const readingId = useId();
  const chooser = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refusal) alert.current?.focus(); }, [refusal]);

  const send = (chosen: File) => once(async () => {
    setRefusal(null);
    let file: string;
    try {
      file = (await chosen.slice(0, BYTES_READ).text()).slice(0, PRESET_FILE_MAX + 1);
    } catch {
      setRefusal(UNREADABLE);
      return;
    }
    try {
      told(await req<PresetChanged>('POST', '/presets/import', { file }, 'action_no_answer'));
    } catch (x) {
      setRefusal(bothWords(x));
      rereadIfUnanswered(x);
    }
  });

  const picked = (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = e.target.files?.[0];
    e.target.value = ''; // or choosing the same file again would not be noticed
    if (chosen) void send(chosen);
  };

  const off = offWhile(busy, readingId);
  return (
    <div className="space-y-2">
      <Button variant="quiet" {...off} className={cx('underline', off.className)} onClick={() => { if (!busy) chooser.current?.click(); }}>Import a preset file</Button>
      <input ref={chooser} type="file" accept=".json,application/json" className="hidden" onChange={picked} />
      {/* The Saving line's pattern, with words of its own: nothing is being saved while the file is read. */}
      {busy && <p id={readingId} role="status" className="text-sm text-mut">Reading the file…</p>}
      {refusal && <p ref={alert} tabIndex={-1} role="alert" className="text-sm text-bad"><Said {...refusal} /></p>}
    </div>
  );
}

export function MyPresets({ project }: { project: string }) {
  const headingId = useId();
  const saved = useResource<{ presets: PresetView[] }>('/api/presets', TOPICS);
  const [open, setOpen] = useState(false);
  const [, once] = useOnce();
  // The preset whose removal the server has not answered yet.
  const [removing, setRemoving] = useState<string | null>(null);
  const removingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // The button is only drawn again after the form has gone, so the keyboard is sent back to it then.
  const back = useRef(false);
  useEffect(() => {
    if (!open && back.current) { back.current = false; opener.current?.focus(); }
  }, [open]);

  const remove = (id: string) => once(async () => {
    setRemoving(id);
    try {
      told(await req<PresetChanged>('DELETE', `/presets/${encodeURIComponent(id)}`, undefined, 'action_no_answer'));
      heading.current?.focus();
    } catch (x) {
      tellRefusal(x);
      rereadIfUnanswered(x);
    } finally {
      setRemoving(null);
    }
  });

  const off = offWhile(removing !== null, removingId);
  const rows = saved.data?.presets;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h2 id={headingId} ref={heading} tabIndex={-1} className="text-lg">Your own presets</h2>
      {open
        ? <SaveForm project={project} onClose={() => { back.current = true; setOpen(false); }} />
        : <Button ref={opener} className="w-full border-dashed" onClick={() => setOpen(true)}>Save this setup as my preset</Button>}
      <ImportFile />
      {!rows && !saved.error && <p className="text-mut">Loading your presets</p>}
      {!rows && saved.error && (
        <div className="space-y-2">
          <p>Your presets cannot be read.</p>
          {saved.problem && <p><Said {...saved.problem} /></p>}
          <ReadAgain onRead={saved.reload}>Check again</ReadAgain>
        </div>
      )}
      {rows?.length === 0 && <p className="text-mut">None yet.</p>}
      {rows && rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((p) => (
            <li key={p.id} className="box flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0 break-words">
                <h3 className="font-medium">{p.name}</h3>
                {p.line && <p>{p.line}</p>}
                {p.people && <p className="text-sm text-mut">People: {p.people}</p>}
                {p.usedBy.length > 0 && <p className="text-sm text-mut">Used by {p.usedBy.join(', ')}.</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <a href={`/api/presets/${encodeURIComponent(p.id)}/file`} download className="inline-flex min-h-target items-center px-2 underline" aria-label={`Save as a file: preset ${p.name}`}>Save as a file</a>
                {p.usedBy.length === 0 && (
                  <Button variant="danger" {...off} onClick={() => { if (removing === null) void remove(p.id); }} aria-label={`Remove preset ${p.name}`}>Remove</Button>
                )}
              </div>
              {removing === p.id && <p id={removingId} role="status" className="w-full text-sm text-mut">Removing the preset…</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
