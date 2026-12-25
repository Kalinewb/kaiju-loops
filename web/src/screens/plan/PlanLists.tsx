// The Plan's three lists: goals in order, the queue of next tasks and the ideas the owner typed. Goals and the queue stay
// open; the ideas are folded away under their title, which says how many there are and how many wait for the owner
// (Chunking, Choice Overload). Data and changes come in as props; every change is made at once and offers Undo (UX: Flow,
// no confirmation dialogs). The queue shows a handful with "Show all" (Miller, Chunking), each list is one region (Common Region), a goal shows how far it is
// (show progress towards an end) and only an idea's "Shape it" is filled (Von Restorff). E-ink has pages instead of
// scrolling. A closed goal, or a dropped or shaped idea, takes its button with it, so the keyboard moves to that list's
// heading (Working Memory: keep the context on screen).
// Goals are numbered by their place in the list, so after "Move up" or "Move down" the keyboard follows the goal that
// moved once the new order is drawn (to its other move button at the first or last place, to the heading when it is on
// another E-ink page). "Top" disables its own button, so the keyboard goes to the queue's heading. A refused or
// unanswered change gives the keyboard back to the pressed button. A keyboard the owner has put somewhere else in the
// meantime stays there. Goals, queued tasks and ideas are drawn by what they are, not by their place, so a list read again
// never leaves the keyboard on the "Top" or "Drop" of another one.
// "Rename" opens its form with the keyboard in the input. Each opening is its own: a late answer closes only the form it
// was sent from, never one opened since. "Add a goal" keeps the keyboard while it is on its way.
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';
import type { Words } from '../../../../shared/api.ts';
import { PRIORITY_LETTER } from '../../../../shared/board.ts';
import type { Priority } from '../../../../shared/pick.ts';
import type { Changed, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { Field } from '../../components/Field.tsx';
import { Fold, takeKeyboard } from '../../components/Fold.tsx';
import { Meter } from '../../components/Meter.tsx';
import { Paged } from '../../components/Paged.tsx';
import { offWhile, Saving } from '../../components/Saving.tsx';
import { ApiError } from '../../lib/api.ts';
import { useAppearance } from '../../lib/appearance.ts';
import { useMode } from '../../lib/mode.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo } from '../../lib/undo.ts';
import { RenameGoal } from './RenameGoal.tsx';

type Draft = [string, (title: string) => void];

export interface PlanListsProps {
  /** The most important first, as the server gives them. */
  goals: PlanGoal[];
  /** The next one first. */
  queue: QueueTask[];
  /** The newest first. */
  ideas: PlanIdea[];
  /** To ask which project an idea is for, when it was typed for none. */
  projects: PlanProject[];
  /** Adds a goal at the end. When not given, no way to add one is drawn. */
  onAddGoal?: (title: string) => Promise<Changed>;
  /** What is typed under "Add a goal", when the caller holds it. */
  goalDraft?: Draft;
  /** Renames a goal. When not given, no way to rename one is drawn. */
  onRename?: (goalId: string, title: string) => Promise<Changed>;
  /** Marks a goal done or drops it. When not given, no such buttons are drawn. */
  onClose?: (goalId: string, state: 'done' | 'dropped') => Promise<Changed>;
  onMove: (goalId: string, dir: 'up' | 'down') => Promise<Changed>;
  onTop: (taskId: string) => Promise<Changed>;
  onShape: (ideaId: string, projectId?: string) => Promise<Changed>;
  onDrop: (ideaId: string) => Promise<Changed>;
  onUndo: (changeId: string) => Promise<unknown>;
}

/** A pressed button whose keyboard still has to be placed. "drop" is a goal's "Drop goal", "forget" an idea's "Drop". */
interface Pressed {
  key: 'up' | 'down' | 'top' | 'done' | 'drop' | 'shape' | 'forget';
  /** The goal, task or idea, and for a move the place it had when pressed. */
  id: string; from?: number;
  node: Element;
  /** Whether the server made the change. Not set while it is running. */
  made?: boolean;
}

const QUEUE_SHOWN = 8;
const TONE: Record<Priority, Tone> = { critical: 'bad', high: 'warn', medium: 'acc', low: 'neutral' };

interface RegionProps {
  title: string; empty: string; count: number; children: ReactNode; after?: ReactNode;
  /** To move the keyboard to the heading. It is not a tab stop. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
  /** Set for a list that is folded away until wanted: how many in it wait for the owner. */
  folded?: { waiting: number };
}

function Region({ title, empty, count, children, after, headingRef, folded }: RegionProps) {
  const body = <>{count === 0 ? <p className="text-mut">{empty}</p> : children}{after}</>;
  if (folded) return (
    <div data-pick={`the ${title} list`}>
      <Fold title={title} count={count} waiting={folded.waiting} headingRef={headingRef}>
        <div className="box space-y-3 p-4">{body}</div>
      </Fold>
    </div>
  );
  return (
    <section aria-label={title} data-pick={`the ${title} list`} className="box space-y-3 p-4">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg">{title}</h2>
      {body}
    </section>
  );
}

/** The changes are passed in, so one may fail with any Error: its own sentence is kept, as its only wording. */
const tellFailed = (x: unknown) => tellRefusal(x instanceof Error && !(x instanceof ApiError) ? new ApiError(0, { error: x.message }) : x);

/** One question: what the loops should work towards. A blank title does nothing; the input is emptied once the goal is
 * added, so a refused one is not lost. The change is made at once and offers Undo (no confirmation). */
export function AddGoal({ onAddGoal, onUndo, draft }: { onAddGoal: (title: string) => Promise<Changed>; onUndo: (changeId: string) => Promise<unknown>; draft?: Draft }) {
  const simple = useMode() === 'simple';
  const [busy, once] = useOnce();
  const own = useState('');
  const [title, setTitle] = draft ?? own;
  const savingId = useId();
  const add = (e: FormEvent) => {
    e.preventDefault();
    const typed = title.trim();
    if (!typed) return;
    void once(async () => {
      try {
        const { changeId, note } = await onAddGoal(typed);
        setTitle('');
        const text = simple ? note.plain : note.tech;
        if (changeId) offerUndo(text, () => onUndo(changeId));
        else toast(text);
      } catch (x) {
        tellFailed(x);
      }
    });
  };
  return (
    <form className="flex flex-wrap items-end gap-3 border-t border-line pt-3" onSubmit={add}>
      <div className="min-w-0 flex-1 basis-60">
        <Field label="What should the loops work towards?">
          {(c) => <input {...c} type="text" value={title} onChange={(e) => setTitle(e.target.value)} />}
        </Field>
      </div>
      <Button type="submit" {...offWhile(busy, savingId)}>Add a goal</Button>
      {busy && <Saving id={savingId} />}
    </form>
  );
}

export function PlanLists({ goals, queue, ideas, projects, onAddGoal, goalDraft, onRename, onClose, onMove, onTop, onShape, onDrop, onUndo }: PlanListsProps) {
  const simple = useMode() === 'simple';
  const eink = useAppearance()[0] === 'eink';
  const [busy, once] = useOnce();
  const [all, setAll] = useState(false);
  // The goal whose rename form is open, and which opening this is: the same goal may be opened again.
  const [renaming, setRenaming] = useState<{ id: string; open: number } | null>(null);
  const openings = useRef(0);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const goalsHeading = useRef<HTMLHeadingElement>(null);
  const ideasHeading = useRef<HTMLHeadingElement>(null);
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const pressed = useRef<Pressed | null>(null);
  const [ended, setEnded] = useState(0);
  const renameField = useRef<HTMLInputElement>(null);
  // Only on opening: a form drawn again (another E-ink page and back) does not take the keyboard.
  useEffect(() => { renameField.current?.focus(); }, [renaming]);
  // The buttons the keyboard may have to go back to, by what they do and to which goal, task or idea.
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const keep = (name: string) => (el: HTMLButtonElement | null) => {
    if (!el) return;
    buttons.current.set(name, el);
    return () => { buttons.current.delete(name); };
  };
  const say = (w: Words) => (simple ? w.plain : <span className="mono">{w.tech}</span>);

  // `focus`: where the keyboard goes once the server has made a change that leaves the pressed button unusable.
  // `from`: the button to give the keyboard back to after a refusal or no answer; a move also follows it to the new place.
  const change = (job: () => Promise<Changed>, { focus, from }: { focus?: RefObject<HTMLHeadingElement | null>; from?: Pressed } = {}) => once(async () => {
    pressed.current = from ?? null;
    try {
      const { changeId, note } = await job();
      const text = simple ? note.plain : note.tech;
      if (changeId) offerUndo(text, () => onUndo(changeId));
      else toast(text);
      takeKeyboard(focus?.current);
      if (from) from.made = true;
    } catch (x) {
      tellFailed(x);
      if (from) from.made = false;
    } finally {
      setEnded((n) => n + 1);
    }
  });

  // The new order is read after the request has ended, so this waits for the lists to show it.
  useEffect(() => {
    const p = pressed.current;
    if (!p || p.made === undefined || busy) return;
    const [list, heading]: [{ id: string }[], RefObject<HTMLHeadingElement | null>] = p.key === 'top' ? [queue, queueHeading]
      : p.key === 'shape' || p.key === 'forget' ? [ideas, ideasHeading] : [goals, goalsHeading];
    const at = list.findIndex((x) => x.id === p.id);
    // Only a move that was made waits for the new order. The others have their place already.
    if (p.made && ((p.key !== 'up' && p.key !== 'down') || at === p.from)) return;
    pressed.current = null;
    // Gone after a move: closed elsewhere, or another project was chosen.
    if (p.made && at < 0) return;
    const here = document.activeElement;
    if (here && here !== document.body && here !== p.node) return;
    let key = p.key;
    if (key === 'up' && at === 0) key = 'down';
    else if (key === 'down' && at === list.length - 1) key = 'up';
    const button = p.key === 'top' && at === 0 ? undefined : buttons.current.get(`${key}:${p.id}`);
    takeKeyboard(button ?? heading.current);
  }, [goals, queue, ideas, busy, ended]);

  return (
    <div className="space-y-4">
      <Region title="Goals, in order" empty="No goals yet." count={goals.length} headingRef={goalsHeading}
        after={onAddGoal && <AddGoal onAddGoal={onAddGoal} onUndo={onUndo} draft={goalDraft} />}>
        <Paged items={goals.map((g, i) => ({ g, i }))} pageSize={5} label="Goals" keyOf={({ g }) => g.id}>
          {({ g, i }) => (
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-2">
              <span className="figures w-6 text-mut">{i + 1}</span>
              <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                <p className="font-medium">{g.title}</p>
                <p className="text-sm text-mut">{g.project ? `${g.project} · ` : ''}{say(g.progress)}</p>
                {g.total > 0 && <Meter label="Done" value={(g.merged / g.total) * 100} />}
              </div>
              <Button ref={keep(`up:${g.id}`)} disabled={busy || i === 0} aria-label={`Move up: ${g.title}`} onClick={(e) => change(() => onMove(g.id, 'up'), { from: { key: 'up', id: g.id, from: i, node: e.currentTarget } })}>Move up</Button>
              <Button ref={keep(`down:${g.id}`)} disabled={busy || i === goals.length - 1} aria-label={`Move down: ${g.title}`} onClick={(e) => change(() => onMove(g.id, 'down'), { from: { key: 'down', id: g.id, from: i, node: e.currentTarget } })}>Move down</Button>
              {onRename && <Button ref={keep(`rename:${g.id}`)} aria-label={`Rename: ${g.title}`} aria-expanded={renaming?.id === g.id} onClick={() => { if (renaming?.id === g.id) renameField.current?.focus(); else setRenaming({ id: g.id, open: ++openings.current }); }}>Rename</Button>}
              {onClose && <Button ref={keep(`done:${g.id}`)} disabled={busy} aria-label={`Mark done: ${g.title}`} onClick={(e) => change(() => onClose(g.id, 'done'), { focus: goalsHeading, from: { key: 'done', id: g.id, node: e.currentTarget } })}>Mark done</Button>}
              {onClose && <Button ref={keep(`drop:${g.id}`)} disabled={busy} aria-label={`Drop: ${g.title}`} onClick={(e) => change(() => onClose(g.id, 'dropped'), { focus: goalsHeading, from: { key: 'drop', id: g.id, node: e.currentTarget } })}>Drop goal</Button>}
              {onRename && renaming?.id === g.id && (
                <RenameGoal key={g.id} goalId={g.id} title={g.title} onRename={onRename} onUndo={onUndo} onClose={() => setRenaming((r) => (r?.open === renaming.open ? null : r))}
                  inputRef={renameField} opener={() => buttons.current.get(`rename:${g.id}`)} />
              )}
            </div>
          )}
        </Paged>
      </Region>

      <Region title="Queue" empty="Nothing is waiting in the queue." count={queue.length} headingRef={queueHeading}>
        <Paged items={(eink || all ? queue : queue.slice(0, QUEUE_SHOWN)).map((t, i) => ({ t, i }))} pageSize={4} label="Queue" keyOf={({ t }) => t.id}>
          {({ t, i }) => (
            <div className="flex flex-wrap items-center gap-3 border-t border-line pt-2">
              <span className="figures w-6 text-mut">{i + 1}</span>
              <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                <p className="font-medium">{!simple && <span className="mono text-sm text-mut">{t.id} </span>}{t.title}</p>
                <p className="text-sm text-mut">{t.project}{t.why && <> · {say(t.why)}</>}</p>
              </div>
              <Chip tone={TONE[t.priority]}>{PRIORITY_LETTER[t.priority].word}</Chip>
              <Button ref={keep(`top:${t.id}`)} disabled={busy || i === 0} aria-label={`Top: ${t.title}`} onClick={(e) => change(() => onTop(t.id), { focus: queueHeading, from: { key: 'top', id: t.id, from: i, node: e.currentTarget } })}>Top</Button>
            </div>
          )}
        </Paged>
        {!eink && queue.length > QUEUE_SHOWN && (
          <Button variant="quiet" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${queue.length}`}</Button>
        )}
      </Region>

      {/* A new idea waits for the owner to shape or drop it. */}
      <Region title="Ideas" empty="No ideas yet. Use “+ Idea” to add one." count={ideas.length} headingRef={ideasHeading}
        folded={{ waiting: ideas.filter((i) => i.state === 'new').length }}>
        <Paged items={ideas} pageSize={4} label="Ideas" keyOf={(idea) => idea.id}>
          {(idea) => {
            const ask = !idea.projectId && projects.length > 1;
            const project = chosen[idea.id] ?? projects[0]?.id;
            return (
              <div className="flex flex-wrap items-end gap-3 border-t border-line pt-2">
                <div className="min-w-0 flex-1 basis-60 [overflow-wrap:anywhere]">
                  <p className="font-medium">{idea.text}</p>
                  {idea.project && <p className="text-sm text-mut">{idea.project}</p>}
                  {idea.status && <p className="text-sm text-mut" data-state="waiting">{say(idea.status)}</p>}
                </div>
                {idea.state === 'new' && (
                  <>
                    {ask && (
                      <Field label="Project">
                        {(control) => (
                          <select {...control} value={project} onChange={(e) => setChosen({ ...chosen, [idea.id]: e.target.value })}>
                            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        )}
                      </Field>
                    )}
                    <Button ref={keep(`shape:${idea.id}`)} variant="filled" disabled={busy} aria-label={`Shape it: ${idea.text}`} onClick={(e) => change(() => onShape(idea.id, ask ? project : undefined), { focus: ideasHeading, from: { key: 'shape', id: idea.id, node: e.currentTarget } })}>Shape it</Button>
                    <Button ref={keep(`forget:${idea.id}`)} disabled={busy} aria-label={`Drop: ${idea.text}`} onClick={(e) => change(() => onDrop(idea.id), { focus: ideasHeading, from: { key: 'forget', id: idea.id, node: e.currentTarget } })}>Drop</Button>
                  </>
                )}
              </div>
            );
          }}
        </Paged>
      </Region>
    </div>
  );
}
