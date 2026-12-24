// "Confirm the plan" on Add a project (PRODUCT.md "From idea to a working app", step 5): what would go into the plan from the
// mock and the promises, in three short lists (UX: Chunking), and one press that adds it, with Undo. The end of the dry run
// is one clear step (Peak-End Rule). Nothing is built or started. The texts are shown as text, never as markup.
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ConfirmState } from '../../../../shared/confirm.ts';
import type { Looks } from '../../../../shared/looks.ts';
import { Button } from '../../components/Button.tsx';
import { offWhile, Saving } from '../../components/Saving.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { bothWords, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

/** What POST /api/projects/:id/confirm answers (server/routes/project-confirm.ts). */
interface Confirmed { changeId: string | null; note: { tech: string; plain: string } }

const LISTS = [
  { kind: 'part', title: 'What it has' },
  { kind: 'promise', title: 'What it must keep' },
  { kind: 'not_included', title: 'Not included' },
] as const;

export function Confirm({ draftId }: { draftId: string }) {
  const project = `/projects/${encodeURIComponent(draftId)}`;
  // The same read as "Choose a look", so nothing is asked twice and nothing is asked about the plan before a look is chosen.
  const looks = useResource<Looks>(`/api${project}/looks`, ['loops', 'machines']);
  const chosen = looks.data !== undefined && looks.data.chosen !== null;
  const read = useResource<ConfirmState>(chosen ? `/api${project}/confirm` : null, ['loops', 'plan']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce(); // one request at a time: the button is off while it is on its way
  const savingId = useId();
  // Why the last press was refused. A new object each time, so the same words take the keyboard again.
  // `unanswered`: no answer came, so it may still have been done.
  const [refused, setRefused] = useState<{ why: ReturnType<typeof bothWords>; unanswered: boolean } | null>(null);
  const data = chosen ? read.data : undefined;
  const state = data?.state;

  const alertLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refused) alertLine.current?.focus(); }, [refused]);
  // A refusal is old news once what was not ready is ready again.
  const last = useRef(state);
  useEffect(() => {
    if (last.current === 'not_ready' && state !== 'not_ready') setRefused(null);
    last.current = state;
  }, [state]);

  // The button that was pressed, until the answer is on the page. The keyboard then goes from it to the "Confirmed." line,
  // unless the person has moved on meanwhile.
  const button = useRef<HTMLButtonElement>(null);
  const confirmedLine = useRef<HTMLParagraphElement>(null);
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    if (!pressed.current || state !== 'confirmed') return;
    const at = document.activeElement;
    if (!at || at === document.body || at === pressed.current) confirmedLine.current?.focus();
    pressed.current = null;
  });

  // A press without an answer that did arrive is no longer said to be in doubt.
  useEffect(() => {
    if (!refused?.unanswered || state !== 'confirmed') return;
    const at = document.activeElement;
    if (!at || at === document.body || at === alertLine.current) confirmedLine.current?.focus();
    setRefused(null);
  }, [refused, state]);

  const confirm = () => once(async () => {
    setRefused(null);
    pressed.current = null;
    const from = button.current;
    try {
      const done = await req<Confirmed>('POST', `${project}/confirm`, {}, 'action_no_answer');
      const said = advanced ? done.note.tech : done.note.plain;
      const { changeId } = done;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      pressed.current = from;
      markStale('plan'); // the state, at once
    } catch (x) {
      const unanswered = rereadIfUnanswered(x);
      setRefused({ why: bothWords(x), unanswered });
      if (!unanswered) read.reload();
    }
  });

  // A refused press is still said when the reason for it has made the plan not ready.
  if (!chosen || (data ? state === 'not_ready' && !refused : read.state !== 'error')) return null;

  const added = data ? data.items.length - data.missing : 0;
  return (
    <section aria-labelledby="confirm-plan" className="box space-y-3 p-5">
      <h2 id="confirm-plan" className="text-lg">Confirm the plan</h2>
      {!data && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">What goes into the plan could not be loaded. {read.problem && <Said {...read.problem} />}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {data && state !== 'not_ready' && (
        <div className="space-y-3">
          <p>This goes into your plan. Nothing is built or started.</p>
          {LISTS.map(({ kind, title }) => {
            const own = data.items.filter((i) => i.kind === kind);
            return own.length > 0 && (
              <div key={kind} className="space-y-1">
                <h3 className="font-medium">{title}</h3>
                <ul className="list-disc space-y-1 pl-6">
                  {own.map((item) => (
                    <li key={item.text} className="[overflow-wrap:anywhere]">
                      {item.text}
                      {item.asked_by === 'ai' && <span className="ml-2 text-sm text-mut">The AI added this</span>}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          <p><Words t={data.usage} /></p>
          {state === 'ready' && data.can_confirm && (
            <div className="space-y-2">
              {added > 0 && <p>{data.missing === 1 ? '1 is not in your plan yet.' : `${data.missing} are not in your plan yet.`}</p>}
              <Button ref={button} {...offWhile(busy, savingId)} onClick={confirm}>{added > 0 ? 'Add what is new' : 'Confirm the plan'}</Button>
            </div>
          )}
          {state === 'confirmed' && (
            <div className="flex flex-wrap items-center gap-3">
              <p ref={confirmedLine} role="status" tabIndex={-1}>Confirmed. It is in your plan now.</p>
              <Link to="/plan" className="inline-flex min-h-target min-w-target items-center underline">Open Plan</Link>
            </div>
          )}
        </div>
      )}
      {refused && <p ref={alertLine} role="alert" tabIndex={-1} className="text-bad"><Said {...refused.why} /></p>}
      {busy && <Saving id={savingId} />}
    </section>
  );
}
