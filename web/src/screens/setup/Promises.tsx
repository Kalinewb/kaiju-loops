// "Check the promises" on Add a project (PRODUCT.md "From idea to a working app", step 4): the sentences the finished app
// must keep, and what is not included, asked for once a look is chosen. The app writes the list and the owner only corrects
// it (UX: Tesler's Law), in two short lists (Chunking). Every change saves at once with Undo, and a refusal keeps what was
// typed. The sentences are shown as text, never as markup.
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { Looks } from '../../../../shared/looks.ts';
import type { PromiseLine, PromiseState } from '../../../../shared/promise-list.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { costLine } from './ChooseLook.tsx';

/** What the routes under /api/projects/:id/promises/lines answer (server/routes/project-promises.ts). */
interface Changed { changeId: string | null; note: { tech: string; plain: string } }
type Kind = PromiseLine['kind'];
/** A refused press: `at` is 'write' (also for going back), 'add:<kind>' or 'line:<id>'. */
interface Refused { at: string; why: ReturnType<typeof bothWords> }

const LISTS = [
  { kind: 'promise', title: 'Your app will', add: 'Add to what your app will do', none: null },
  { kind: 'not_included', title: 'Not included', add: 'Add to what is not included', none: 'Nothing is left out so far.' },
] as const;

const INPUT = 'w-full min-h-target rounded-ui border border-field bg-panel px-3 py-2';

/** The look of a button that is off. It is not `disabled`, which would drop the keyboard. */
const OFF = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

const onKeys = (enter: () => void, escape?: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); enter(); }
  else if (e.key === 'Escape' && escape) { e.preventDefault(); escape(); }
};

export function Promises({ draftId }: { draftId: string }) {
  const project = `/projects/${encodeURIComponent(draftId)}`;
  // The same read as "Choose a look", so nothing is asked twice and nothing is asked about promises before a look is chosen.
  const looks = useResource<Looks>(`/api${project}/looks`, ['loops', 'machines']);
  const chosen = looks.data !== undefined && looks.data.chosen !== null;
  const read = useResource<PromiseState>(chosen ? `/api${project}/promises` : null, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce(); // one request at a time: the buttons that send one are off while it is on its way
  const [refused, setRefused] = useState<Refused | null>(null);
  // What the last request for the list was answered with, shown until it has been read again.
  const [sent, setSent] = useState<{ list: PromiseState; over: PromiseState | undefined } | null>(null);
  // The lines being changed and what their fields hold, and what the fields under the lists hold.
  const [edits, setEdits] = useState<Record<string, string | undefined>>({});
  const [adds, setAdds] = useState<Record<Kind, string>>({ promise: '', not_included: '' });
  // Where the keyboard goes after a change: the first of these that is drawn. A new object each time.
  const [goTo, setGoTo] = useState<{ to: string[] } | null>(null);
  const drafts = useRef(edits);
  drafts.current = edits;
  const latest = useRef(read.data);
  latest.current = read.data;

  const list = chosen ? (sent && sent.over === read.data ? sent.list : read.data) : undefined;
  const state = list?.state;
  const reasonId = useId();
  const savingId = useId();
  const sends = { 'aria-disabled': busy || undefined, 'aria-describedby': busy ? savingId : undefined, className: OFF };

  const heading = useRef<HTMLHeadingElement>(null);
  const alertLine = useRef<HTMLParagraphElement>(null);
  const places = useRef(new Map<string, HTMLElement>());
  const place = (key: string) => (node: HTMLElement | null) => { if (node) places.current.set(key, node); else places.current.delete(key); };

  // What has the keyboard may be taken off the page by an answer, so the keyboard is then handed on.
  const held = useRef<{ node: Element; to: () => HTMLElement | null } | null>(null);
  const keep = (to: () => HTMLElement | null) => { held.current = document.activeElement ? { node: document.activeElement, to } : null; };
  useEffect(() => {
    const h = held.current;
    if (!h || h.node.isConnected) return;
    held.current = null;
    const at = document.activeElement;
    if (!at || at === document.body || at === h.node) h.to()?.focus();
  });
  useEffect(() => { goTo?.to.map((key) => places.current.get(key)).find(Boolean)?.focus(); }, [goTo]);
  // A refusal takes the keyboard. It keeps it if the line moves because what was refused is no longer there.
  useEffect(() => {
    if (!refused) return;
    alertLine.current?.focus();
    keep(() => alertLine.current);
  }, [refused]);
  // A refused request for the list is old news once the list that was waited for is here.
  const waited = useRef(false);
  useEffect(() => {
    if (state === 'waiting' || state === 'writing') { waited.current = true; return; }
    if (!waited.current || state === undefined || state === 'none') return;
    waited.current = false;
    setRefused((now) => (now?.at === 'write' ? null : now));
  }, [state]);

  const write = () => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const reply = await req<PromiseState>('POST', `${project}/promises`, {});
      waited.current = true;
      setSent({ list: reply, over: latest.current });
    } catch (x) {
      setRefused({ at: 'write', why: bothWords(x) });
      read.reload();
    }
  });

  // Back to the finished list from before. Nothing new is written, so an undecided part of the mock does not stop it.
  const goBack = () => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const reply = await req<PromiseState>('POST', `${project}/promises/back`);
      setSent({ list: reply, over: latest.current });
      markStale('loops');
    } catch (x) {
      setRefused({ at: 'write', why: bothWords(x) });
      read.reload();
    }
  });

  /** Sends one change of a line, says what changed with Undo, then does `done`. */
  const change = (at: string, method: 'POST' | 'PATCH' | 'DELETE', path: string, body: object | undefined, done: () => void) => once(async () => {
    setRefused(null);
    try {
      const reply = await req<Changed>(method, `${project}/promises/lines${path}`, body);
      const said = advanced ? reply.note.tech : reply.note.plain;
      const { changeId } = reply;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      done();
      markStale('loops'); // the list, at once
    } catch (x) {
      setRefused({ at, why: bothWords(x) });
      read.reload();
    }
  });

  const edit = (id: string, text: string | undefined) => setEdits((now) => ({ ...now, [id]: text }));
  const closeEdit = (id: string) => {
    edit(id, undefined);
    setRefused((now) => (now?.at === `line:${id}` ? null : now));
    setGoTo({ to: [`change:${id}`] });
  };
  const save = (id: string) => {
    const text = edits[id] ?? '';
    if (!text.trim()) { places.current.get(`field:${id}`)?.focus(); return; }
    // The field stays open if it was typed in or closed while the answer was on its way.
    void change(`line:${id}`, 'PATCH', `/${encodeURIComponent(id)}`, { text }, () => { if (drafts.current[id] === text) closeEdit(id); });
  };
  const remove = (line: PromiseLine) => {
    const same = list!.lines.filter((l) => l.kind === line.kind);
    const next = same[same.findIndex((l) => l.id === line.id) + 1];
    void change(`line:${line.id}`, 'DELETE', `/${encodeURIComponent(line.id)}`, undefined, () => {
      // The next line may have been opened or closed while the answer was on its way, so both are offered.
      setGoTo({ to: [...(next ? [`field:${next.id}`, `remove:${next.id}`] : []), `list:${line.kind}`] });
    });
  };
  const add = (kind: Kind) => {
    const text = adds[kind];
    if (!text.trim()) { places.current.get(`add:${kind}`)?.focus(); return; }
    void change(`add:${kind}`, 'POST', '', { kind, text }, () => setAdds((now) => (now[kind] === text ? { ...now, [kind]: '' } : now)));
  };

  if (!chosen) return null;
  // Nothing is offered before there is a mock to work from. A refused press is still said when the mock has gone meanwhile.
  if (list ? list.state === 'none' && !list.can_make && !list.undecided && !refused : read.state !== 'error') return null;

  const lines = state === 'done' ? list!.lines : [];
  const refusal = refused && <p ref={alertLine} role="alert" tabIndex={-1} className="text-bad"><Said {...refused.why} /></p>;
  const beside = (at: string) => refused?.at === at && refusal;
  // Where the refusal stands: beside its control, or in the section when that control is no longer drawn.
  const placed = refused !== null && (refused.at === 'write' ? state !== undefined && state !== 'writing'
    : state === 'done' && (refused.at.startsWith('add:') || lines.some((l) => `line:${l.id}` === refused.at)));

  const backButton = list?.back && <Button {...sends} onClick={goBack}>Go back to the last list</Button>;

  /** A button that asks for the list. It is off, with the reason, while a part of the mock is undecided. `other` stands beside it. */
  const writeButton = (label: string, note?: ReactNode, other?: ReactNode) => {
    const why = list!.undecided > 0;
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={why} {...(why ? { 'aria-describedby': reasonId } : sends)} onClick={write}>{label}</Button>
          {other}
          {why && <span id={reasonId} className="text-sm text-mut">First choose Keep or Remove for every part above.</span>}
          {note}
        </div>
        {beside('write')}
      </div>
    );
  };

  return (
    <section aria-labelledby="check-promises" className="box space-y-3 p-5">
      <h2 id="check-promises" ref={heading} tabIndex={-1} className="text-lg">Check the promises</h2>
      {!list && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">The promises could not be loaded. {read.problem && <Said {...read.problem} />}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {state === 'none' && (
        <div className="space-y-2">
          <p>Get one page of plain sentences your app must keep. Nothing is built or started.</p>
          {writeButton('Write the promises')}
        </div>
      )}
      {state === 'waiting' && (
        <div className="space-y-2">
          {list!.wait && <div role="status"><Words t={list!.wait} /></div>}
          {writeButton('Ask again', undefined, backButton)}
        </div>
      )}
      {state === 'writing' && <p role="status">Writing the promises</p>}
      {state === 'failed' && (
        <div className="space-y-2">
          <div role="status">{list!.failure && <Words t={list!.failure} />}</div>
          {writeButton('Try again', undefined, backButton)}
        </div>
      )}
      {state === 'done' && (
        <div className="space-y-4">
          {list!.outdated && (
            <div className="space-y-2">
              <p>The mock changed after these were written.</p>
              {writeButton('Write them again', <span className="text-sm text-mut">Your own sentences stay.</span>)}
            </div>
          )}
          <p>The finished app must keep these. Change what is not right.</p>
          {LISTS.map(({ kind, title, add: addLabel, none }) => {
            const own = lines.filter((l) => l.kind === kind);
            return (
              <div key={kind} className="space-y-2">
                <h3 ref={place(`list:${kind}`)} tabIndex={-1} className="font-medium">{title}</h3>
                {own.length === 0 && none && <p className="text-mut">{none}</p>}
                <ul className="space-y-2">
                  {own.map((line) => {
                    const { id, text } = line;
                    const draft = edits[id];
                    return (
                      <li key={id} className="box space-y-2 p-3">
                        {draft === undefined ? (
                          <>
                            <p className="[overflow-wrap:anywhere]">{text}</p>
                            {line.by === 'owner' && <p className="text-sm text-mut">Yours</p>}
                            <div className="flex flex-wrap items-center gap-2">
                              <Button ref={place(`change:${id}`)} aria-label={`Change: ${text}`} onClick={() => { edit(id, text); setGoTo({ to: [`field:${id}`] }); }}>Change</Button>
                              <Button ref={place(`remove:${id}`)} aria-label={`Remove: ${text}`} {...sends} onClick={() => remove(line)}>Remove</Button>
                            </div>
                          </>
                        ) : (
                          <>
                            <Field label="Change this sentence">
                              {(c) => <input {...c} ref={place(`field:${id}`)} type="text" className={INPUT} value={draft} onChange={(e) => edit(id, e.target.value)} onKeyDown={onKeys(() => save(id), () => closeEdit(id))} />}
                            </Field>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button {...sends} onClick={() => save(id)}>Save</Button>
                              <Button variant="quiet" onClick={() => closeEdit(id)}>Cancel</Button>
                            </div>
                          </>
                        )}
                        {beside(`line:${id}`)}
                      </li>
                    );
                  })}
                </ul>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-0 flex-1 basis-60">
                    <Field label={addLabel}>
                      {(c) => <input {...c} ref={place(`add:${kind}`)} type="text" className={INPUT} value={adds[kind]} onChange={(e) => setAdds((now) => ({ ...now, [kind]: e.target.value }))} onKeyDown={onKeys(() => add(kind))} />}
                    </Field>
                  </div>
                  <Button {...sends} onClick={() => add(kind)}>Add</Button>
                </div>
                {beside(`add:${kind}`)}
              </div>
            );
          })}
          {!list!.outdated && writeButton('Write them again')}
          <p>{costLine(list!.cost_usd, list!.cost_partial)}</p>
        </div>
      )}
      {!placed && refusal}
      {/* Held in view (above the phone's bar), so it is seen beside whichever button was pressed. */}
      {busy && <p id={savingId} role="status" className="sticky bottom-[calc(var(--spacing-bar)+0.5rem)] w-fit rounded-ui border border-line bg-panel px-3 py-1 text-sm text-mut wide:bottom-2">Saving…</p>}
    </section>
  );
}
