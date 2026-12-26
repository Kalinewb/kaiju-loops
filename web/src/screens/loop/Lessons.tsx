// The Lessons page's content: what every engineer and reviewer is told before a task. "Add a lesson" and Change open one
// small form with one text box; Turn off and Turn on act at once. Nothing is deleted, so turned-off lessons fold away.
// UX: act at once and offer Undo, never a dialog (user control and freedom); the buttons sit by their lesson (Law of
// Proximity); what is off is out of the way until wanted (Hick's Law); a refused text stays in the box (Postel's Law).
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Fold } from '../../components/Fold.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { tellChange, tellRefusal } from '../../lib/tell.ts';

// The server publishes `loops` for a change made here, and `events` when feedback saves a lesson.
const TOPICS = ['loops', 'events'] as const;

interface Lesson { id: string; text: string; active: boolean; everyProject: boolean; sent: boolean }
interface Changed { changeId: string | null; note: { plain: string; tech: string } }
type Refused = ReturnType<typeof bothWords>;

const send = async (method: string, path: string, body: object) => {
  const done = await req<Changed>(method, path, body, 'action_no_answer');
  tellChange(done.changeId ?? undefined, { plain: done.note.plain, tech: done.note.tech });
};

/** The one form, for a new lesson or for `lesson`. */
function Form({ lesson, onSave, onClose }: { lesson?: Lesson; onSave: (text: string) => Promise<void>; onClose: () => void }) {
  // What the box was filled with. A list read again never changes what is typed.
  const [opened] = useState(lesson?.text ?? '');
  const [text, setText] = useState(opened);
  const [refused, setRefused] = useState<Refused | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const here = useRef(true);
  const box = useRef<HTMLTextAreaElement>(null);
  const savingId = useId();
  useEffect(() => {
    here.current = true;
    box.current?.focus();
    return () => { here.current = false; };
  }, []);

  async function save() {
    if (sending.current) return;
    // An untouched text is not sent, so it never undoes a change made elsewhere.
    if (lesson && text === opened) { onClose(); return; }
    sending.current = true;
    setBusy(true);
    setRefused(null);
    try {
      await onSave(text);
      if (here.current) onClose();
    } catch (x) {
      rereadIfUnanswered(x);
      // A form closed in the meantime cannot show it, so it is said on the page.
      if (here.current) setRefused(bothWords(x)); else tellRefusal(x);
    }
    sending.current = false;
    if (here.current) setBusy(false);
  }

  const off = offWhile(busy, savingId);
  const name = lesson ? 'Change a lesson' : 'Add a lesson';
  return (
    <form noValidate className="box space-y-4 p-4" aria-label={name} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field label="Lesson" hint="A sentence or two, at most 300 characters." error={refused ? <Said {...refused} /> : null}>
        {(c) => <textarea {...c} ref={box} rows={4} className="w-full rounded-ui border border-field bg-panel px-3 py-2" value={text} onChange={(e) => setText(e.target.value)} />}
      </Field>
      {busy && <Saving id={savingId} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="filled" {...off} onClick={(e) => { e.preventDefault(); void save(); }}>{lesson ? 'Save' : 'Add this lesson'}</Button>
        <Button variant="quiet" onClick={onClose}>Close</Button>
      </div>
    </form>
  );
}

const EVERY_PROJECT = 'For every project, so a change to it counts everywhere.';

export function Lessons({ project }: { project: string }) {
  const url = `/api/projects/${encodeURIComponent(project)}/lessons`;
  const read = useResource<{ lessons: Lesson[] }>(url, TOPICS);
  const rows = read.data?.lessons;
  const active = rows?.filter((l) => l.active) ?? [];
  const off = rows?.filter((l) => !l.active) ?? [];
  // null: no form; 'new': adding; otherwise the id of the lesson being changed.
  const [open, setOpen] = useState<string | null>(null);
  const edited = active.find((l) => l.id === open);
  const gone = rows !== undefined && open !== null && open !== 'new' && !edited;
  const heading = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  // The lessons whose Turn off or Turn on is on its way, so a second press asks once.
  const turning = useRef(new Set<string>());
  const changers = useRef(new Map<string, HTMLButtonElement>());
  // The button pressed goes away with its row, or the form with its buttons: where the keyboard goes then. 'title',
  // 'add' or the id of the lesson whose Change opened the form.
  const place = useRef<string | null>(null);

  useEffect(() => { if (gone) { place.current = 'title'; setOpen(null); } }, [gone]);
  useEffect(() => {
    const to = place.current;
    const at = document.activeElement;
    if (!to || (at && at !== document.body && at.isConnected)) return;
    place.current = null;
    (to === 'add' ? addButton.current : changers.current.get(to) ?? title.current)?.focus();
  });

  const turn = async (lesson: Lesson, on: boolean) => {
    if (turning.current.has(lesson.id)) return;
    turning.current.add(lesson.id);
    place.current = 'title';
    try {
      await send('PATCH', `/lessons/${encodeURIComponent(lesson.id)}`, { active: on });
    } catch (x) {
      place.current = null;
      tellRefusal(x);
      rereadIfUnanswered(x);
    }
    turning.current.delete(lesson.id);
  };

  const close = () => { place.current = open === 'new' ? 'add' : open; setOpen(null); };

  const row = (l: Lesson) => (
    <div className="box flex flex-wrap items-center gap-2 p-3">
      <div className="min-w-0 basis-60 grow [overflow-wrap:anywhere]">
        <p>{l.text}</p>
        {l.everyProject && <p className="text-sm text-mut">{EVERY_PROJECT}</p>}
        {l.active && !l.sent && <p className="text-sm text-warn">Not sent now: only the newest 10 go along.</p>}
      </div>
      {l.active
        ? (
          <>
            <Button ref={(n) => { if (n) changers.current.set(l.id, n); else changers.current.delete(l.id); }} onClick={() => setOpen(l.id)} aria-label={`Change: ${l.text}`}>Change</Button>
            <Button onClick={() => void turn(l, false)} aria-label={`Turn off: ${l.text}`}>Turn off</Button>
          </>
        )
        : <Button onClick={() => void turn(l, true)} aria-label={`Turn on: ${l.text}`}>Turn on</Button>}
    </div>
  );

  return (
    <>
      <p className="text-mut">A lesson is told to the engineers and the reviewer before every task, so they keep to it.</p>
      {(read.error || !rows) && <LoadState what="the lessons" error={read.error} problem={read.problem} onRetry={read.reload} />}
      {rows && (
        <>
          <section aria-labelledby={heading} className="space-y-3">
            <h2 ref={title} id={heading} tabIndex={-1} className="text-lg">Your lessons</h2>
            {open === 'new' && <Form key="new" onSave={(text) => send('POST', url.slice('/api'.length), { text })} onClose={close} />}
            {edited && <Form key={edited.id} lesson={edited} onSave={(text) => send('PATCH', `/lessons/${encodeURIComponent(edited.id)}`, { text })} onClose={close} />}
            {open !== 'new' && <Button ref={addButton} onClick={() => setOpen('new')}>Add a lesson</Button>}
            {rows.length === 0 && <p>No lessons yet.</p>}
            {active.length > 0 && <Paged items={active} label="Lessons" keyOf={(l) => l.id}>{row}</Paged>}
          </section>
          {off.length > 0 && (
            <Fold title="Turned off" count={off.length}>
              <Paged items={off} label="Lessons turned off" keyOf={(l) => l.id}>{row}</Paged>
            </Fold>
          )}
        </>
      )}
    </>
  );
}
