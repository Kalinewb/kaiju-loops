// The Plan's three lists: goals in order, the queue of next tasks and the ideas the owner typed. Data and changes come
// in as props; every change is made at once and offers Undo (UX: Flow, no confirmation dialogs). The queue shows a
// handful with "Show all" (Miller, Chunking), each list is one region (Common Region), a goal shows how far it is
// (show progress towards an end) and only an idea's "Shape it" is filled (Von Restorff). E-ink has pages instead of
// scrolling. A closed goal, or a dropped or shaped idea, takes its button with it, so the keyboard moves to that list's
// heading (Working Memory: keep the context on screen).
// Goals are drawn by their place in the list, so after "Move up" or "Move down" the pressed button belongs to another
// goal: once the new order is drawn the keyboard follows the goal that moved (to its other move button at the first or
// last place, to the heading when it is on another E-ink page). "Top" disables its own button, so the keyboard goes to
// the queue's heading. A refused change gives the keyboard back to the pressed button. A keyboard the owner has put
// somewhere else in the meantime stays there.
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';
import type { Words } from '../../../../shared/api.ts';
import { PRIORITY_LETTER } from '../../../../shared/board.ts';
import type { Priority } from '../../../../shared/pick.ts';
import type { Changed, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../../../shared/plan.ts';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { Field } from '../../components/Field.tsx';
import { Meter } from '../../components/Meter.tsx';
import { Paged } from '../../components/Paged.tsx';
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

/** A pressed "Move up", "Move down" or "Top" whose keyboard still has to be placed. */
interface Pressed {
  key: 'up' | 'down' | 'top';
  /** The goal or task, and the place it had when pressed. */
  id: string; from: number;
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
}

function Region({ title, empty, count, children, after, headingRef }: RegionProps) {
  return (
    <section aria-label={title} data-pick={`the ${title} list`} className="box space-y-3 p-4">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg">{title}</h2>
      {count === 0 ? <p className="text-mut">{empty}</p> : children}
      {after}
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
      <Button type="submit" disabled={busy}>Add a goal</Button>
    </form>
  );
}

export function PlanLists({ goals, queue, ideas, projects, onAddGoal, goalDraft, onRename, onClose, onMove, onTop, onShape, onDrop, onUndo }: PlanListsProps) {
  const simple = useMode() === 'simple';
  const eink = useAppearance()[0] === 'eink';
  const [busy, once] = useOnce();
  const [all, setAll] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const goalsHeading = useRef<HTMLHeadingElement>(null);
  const ideasHeading = useRef<HTMLHeadingElement>(null);
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const pressed = useRef<Pressed | null>(null);
  const [ended, setEnded] = useState(0);
  // The move and Top buttons on the page, by what they do and to which goal or task.
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const keep = (name: string) => (el: HTMLButtonElement | null) => {
    if (!el) return;
    buttons.current.set(name, el);
    return () => { buttons.current.delete(name); };
  };
  const say = (w: Words) => (simple ? w.plain : <span className="mono">{w.tech}</span>);

  // `focus`: where the keyboard goes once the server has made a change that leaves the pressed button unusable.
  // `from`: the button to give the keyboard back to after a refusal, and after a move to follow to the goal's new place.
  const change = (job: () => Promise<Changed>, { focus, from }: { focus?: RefObject<HTMLHeadingElement | null>; from?: Pressed } = {}) => once(async () => {
    pressed.current = from ?? null;
    try {
      const { changeId, note } = await job();
      const text = simple ? note.plain : note.tech;
      if (changeId) offerUndo(text, () => onUndo(changeId));
      else toast(text);
      focus?.current?.focus();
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
    const list: { id: string }[] = p.key === 'top' ? queue : goals;
    const at = list.findIndex((x) => x.id === p.id);
    if (p.made && (p.key === 'top' || at === p.from)) return;
    pressed.current = null;
    // Gone after a move: closed elsewhere, or another project was chosen.
    if (p.made && at < 0) return;
    const here = document.activeElement;
    if (here && here !== document.body && here !== p.node) return;
    let key = p.key;
    if (key === 'up' && at === 0) key = 'down';
    else if (key === 'down' && at === list.length - 1) key = 'up';
    const heading = p.key === 'top' ? queueHeading : goalsHeading;
    const button = p.key === 'top' && at === 0 ? undefined : buttons.current.get(`${key}:${p.id}`);
    (button ?? heading.current)?.focus();
  }, [goals, queue, busy, ended]);

  return (
    <div className="space-y-4">
      <Region title="Goals, in order" empty="No goals yet." count={goals.length} headingRef={goalsHeading}
        after={onAddGoal && <AddGoal onAddGoal={onAddGoal} onUndo={onUndo} draft={goalDraft} />}>
        <Paged items={goals.map((g, i) => ({ g, i }))} pageSize={5} label="Goals">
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
              {onRename && <Button aria-label={`Rename: ${g.title}`} aria-expanded={renaming === g.id} onClick={() => setRenaming(g.id)}>Rename</Button>}
              {onClose && <Button disabled={busy} aria-label={`Mark done: ${g.title}`} onClick={() => change(() => onClose(g.id, 'done'), { focus: goalsHeading })}>Mark done</Button>}
              {onClose && <Button disabled={busy} aria-label={`Drop: ${g.title}`} onClick={() => change(() => onClose(g.id, 'dropped'), { focus: goalsHeading })}>Drop goal</Button>}
              {onRename && renaming === g.id && (
                <RenameGoal key={g.id} goalId={g.id} title={g.title} onRename={onRename} onUndo={onUndo} onClose={() => setRenaming((r) => (r === g.id ? null : r))} />
              )}
            </div>
          )}
        </Paged>
      </Region>

      <Region title="Queue" empty="Nothing is waiting in the queue." count={queue.length} headingRef={queueHeading}>
        <Paged items={(eink || all ? queue : queue.slice(0, QUEUE_SHOWN)).map((t, i) => ({ t, i }))} pageSize={4} label="Queue">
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

      <Region title="Ideas" empty="No ideas yet. Use “+ Idea” to add one." count={ideas.length} headingRef={ideasHeading}>
        <Paged items={ideas} pageSize={4} label="Ideas">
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
                    <Button variant="filled" disabled={busy} aria-label={`Shape it: ${idea.text}`} onClick={() => change(() => onShape(idea.id, ask ? project : undefined), { focus: ideasHeading })}>Shape it</Button>
                    <Button disabled={busy} aria-label={`Drop: ${idea.text}`} onClick={() => change(() => onDrop(idea.id), { focus: ideasHeading })}>Drop</Button>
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
