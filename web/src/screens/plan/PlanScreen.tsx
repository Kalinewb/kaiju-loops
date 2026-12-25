// Plan: steering by goals and ideas, not by single tasks. Reads the goals and ideas and the queue, draws them as three
// lists and sends each change to the server, which answers with its undo line. Every change offers Undo (UX: Flow).
// The lists follow the project chosen in the top bar; with 'all' they show every project and a goal moves among them all.
// When the owner closes or drops the last thing here, the keyboard moves to the empty state's heading. Goals marked done or
// dropped are folded away under the lists, and under the empty state (ClosedGoals.tsx). What one project's app must have
// stands between the two (PlanItems.tsx); a project that has such items is not empty. When that section empties with the
// keyboard in it, the keyboard moves to the empty state's heading, or else to the goals' heading.
import { useEffect, useRef, useState } from 'react';
import { EmptyState } from '../../components/EmptyState.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { SampleNote } from '../../components/SampleNote.tsx';
import type { Changed, Plan, QueueTask } from '../../../../shared/plan.ts';
import { req, rereadIfUnanswered } from '../../lib/api.ts';
import { ALL_PROJECTS, useScope } from '../../lib/scope.ts';
import { useResource } from '../../lib/resource.ts';
import { undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { ClosedGoals } from './ClosedGoals.tsx';
import { PlanItems, usePlanItems } from './PlanItems.tsx';
import { AddGoal, PlanLists } from './PlanLists.tsx';

// A goal's place and a task's pin both change the queue, and Top and the engine's stage changes publish only `tasks`.
// Undo of "Use this summary" takes goals away and announces only `loops`. The line under an idea also says why nobody
// shapes it: a loop that starts or stops announces `loops`, and a computer that goes away or comes back only `machines`.
const TOPICS = ['plan', 'tasks', 'loops', 'machines'] as const;

const id = encodeURIComponent;
// Every change has a limit, so a lost answer cannot leave the buttons off without a word. It may still have been made, so
// the lists are read again; the sentence is said where a refusal is said.
const send = (method: string, path: string, body: unknown) => req<Changed>(method, path, body, 'action_no_answer')
  .catch((x: unknown) => { rereadIfUnanswered(x); throw x; });
const addGoal = (title: string) => send('POST', '/goals', { title });
const renameGoal = (goalId: string, title: string) => send('PATCH', `/goals/${id(goalId)}`, { title });
const closeGoal = (goalId: string, state: 'done' | 'dropped') => send('PATCH', `/goals/${id(goalId)}`, { state });
const moveGoal = (goalId: string, dir: 'up' | 'down') => send('POST', `/goals/${id(goalId)}/move`, { dir });
const topTask = (taskId: string) => send('POST', `/tasks/${id(taskId)}/top`, {});
const shapeIdea = (ideaId: string, project?: string) => send('POST', `/ideas/${id(ideaId)}/shape`, project ? { project } : {});
const reopenGoal = (goalId: string) => send('PATCH', `/goals/${id(goalId)}`, { state: 'open' });
const dropIdea = (ideaId: string) => send('POST', `/ideas/${id(ideaId)}/drop`, {});

export function PlanScreen() {
  const [scope] = useScope();
  const ask = scope === ALL_PROJECTS ? '' : `?project=${id(scope)}`;
  const plan = useResource<Plan>(`/api/plan${ask}`, TOPICS);
  const queue = useResource<{ tasks: QueueTask[] }>(`/api/queue${ask}`, TOPICS);
  const error = plan.error ?? queue.error;
  const problem = plan.error ? plan.problem : queue.problem;
  const reload = () => Promise.all([plan.reload(), queue.reload()]);
  const data = plan.data && queue.data ? { ...plan.data, queue: queue.data.tasks } : null;
  const bare = data !== null && data.goals.length === 0 && data.queue.length === 0 && data.ideas.length === 0;
  // Held here: a goal that was added without an answer replaces the empty state, and the typed text must stay.
  const goalDraft = useState('');
  // An item belongs to one project: the chosen one, or with 'all' the only one there is.
  const project = scope !== ALL_PROJECTS ? scope : data?.projects.length === 1 ? data.projects[0]!.id : null;
  const items = usePlanItems(project);
  // Until the items are read it is not known whether there is nothing; a failed read leaves the empty state usable.
  const itemsUnknown = project !== null && !items.data && !items.error;
  const nothing = bare && !itemsUnknown && !items.data?.items.length && !items.data?.dropped.length;
  const drawn = data !== null && !nothing && !(bare && itemsUnknown) ? data : null;

  // Closing or dropping the last thing replaces the lists, and the heading that had the keyboard goes with them. So the
  // owner's change is remembered, with what was on screen when the server made it, until a re-read shows the outcome.
  const [closed, setClosed] = useState<{ ask: string; plan?: Plan; queue?: unknown } | null>(null);
  const shown = useRef<{ plan?: Plan; queue?: unknown }>({});
  shown.current = { plan: plan.data, queue: queue.data };
  const emptyHeading = useRef<HTMLHeadingElement>(null);
  // The goals heading is the first one in the lists.
  const lists = useRef<HTMLDivElement>(null);
  const goalsHeading = () => lists.current?.querySelector<HTMLElement>('h2') ?? null;
  const remember = async (change: Promise<Changed>) => {
    const made = await change;
    setClosed({ ask, ...shown.current });
    return made;
  };
  useEffect(() => {
    if (!closed) return;
    const elsewhere = closed.ask !== ask;
    if (!elsewhere && nothing) emptyHeading.current?.focus();
    // Both lists read again and something is still there: the change did not empty the Plan.
    const stillThere = plan.data !== closed.plan && queue.data !== closed.queue;
    if (elsewhere || nothing || stillThere || error) setClosed(null);
  }, [closed, ask, nothing, plan.data, queue.data, error]);

  return (
    <Page title="Plan">
      <SampleNote project={scope === ALL_PROJECTS ? undefined : scope} />
      {/* When only the latest read failed, what was read before stays on screen under the reason. */}
      {(error || !data || (bare && itemsUnknown)) && <LoadState error={error} problem={problem} onRetry={reload} />}
      {nothing && (
        <EmptyState title="Nothing to plan yet." headingRef={emptyHeading}>Your goals in order, the queue of next tasks and the ideas you typed will appear here.</EmptyState>
      )}
      {nothing && <div className="box p-4"><AddGoal onAddGoal={addGoal} onUndo={undoChange} draft={goalDraft} /></div>}
      {drawn && (
        <div ref={lists}>
          <PlanLists goals={drawn.goals} queue={drawn.queue} ideas={drawn.ideas} projects={drawn.projects}
            onAddGoal={addGoal} goalDraft={goalDraft} onRename={renameGoal} onClose={(goalId, state) => remember(closeGoal(goalId, state))} onMove={moveGoal} onTop={topTask} onShape={shapeIdea} onDrop={(ideaId) => remember(dropIdea(ideaId))} onUndo={undoChange} />
        </div>
      )}
      {data && project && <PlanItems key={project} read={items} headingWhenGone={() => emptyHeading.current ?? goalsHeading()} />}
      {data && <ClosedGoals goals={data.closed ?? []} onReopen={reopenGoal} onUndo={undoChange} goalsHeading={goalsHeading} />}
    </Page>
  );
}
