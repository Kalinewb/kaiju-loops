// Plan: steering by goals and ideas, not by single tasks. Reads the goals and ideas and the queue, draws them as three
// lists and sends each change to the server, which answers with its undo line. Every change offers Undo (UX: Flow).
// The lists follow the project chosen in the top bar; with 'all' they show every project and a goal moves among them all.
import { EmptyState } from '../../components/EmptyState.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import type { Changed, Plan, QueueTask } from '../../../../shared/plan.ts';
import { req } from '../../lib/api.ts';
import { ALL_PROJECTS, useScope } from '../../lib/scope.ts';
import { useResource } from '../../lib/resource.ts';
import { undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { AddGoal, PlanLists } from './PlanLists.tsx';

// A goal's place and a task's pin both change the queue, and Top and the engine's stage changes publish only `tasks`.
const TOPICS = ['plan', 'tasks'] as const;

const id = encodeURIComponent;
const addGoal = (title: string) => req<Changed>('POST', '/goals', { title });
const renameGoal = (goalId: string, title: string) => req<Changed>('PATCH', `/goals/${id(goalId)}`, { title });
const closeGoal = (goalId: string, state: 'done' | 'dropped') => req<Changed>('PATCH', `/goals/${id(goalId)}`, { state });
const moveGoal = (goalId: string, dir: 'up' | 'down') => req<Changed>('POST', `/goals/${id(goalId)}/move`, { dir });
const topTask = (taskId: string) => req<Changed>('POST', `/tasks/${id(taskId)}/top`, {});
const shapeIdea = (ideaId: string, project?: string) => req<Changed>('POST', `/ideas/${id(ideaId)}/shape`, project ? { project } : {});
const dropIdea = (ideaId: string) => req<Changed>('POST', `/ideas/${id(ideaId)}/drop`, {});

export function PlanScreen() {
  const [scope] = useScope();
  const ask = scope === ALL_PROJECTS ? '' : `?project=${id(scope)}`;
  const plan = useResource<Plan>(`/api/plan${ask}`, TOPICS);
  const queue = useResource<{ tasks: QueueTask[] }>(`/api/queue${ask}`, TOPICS);
  const error = plan.error ?? queue.error;
  const reload = () => { plan.reload(); queue.reload(); };
  const data = plan.data && queue.data ? { ...plan.data, queue: queue.data.tasks } : null;
  const nothing = data !== null && data.goals.length === 0 && data.queue.length === 0 && data.ideas.length === 0;

  return (
    <Page title="Plan">
      {/* When only the latest read failed, what was read before stays on screen under the reason. */}
      {(error || !data) && <LoadState error={error} onRetry={reload} />}
      {nothing && (
        <EmptyState title="Nothing to plan yet.">Your goals in order, the queue of next tasks and the ideas you typed will appear here.</EmptyState>
      )}
      {nothing && <div className="box p-4"><AddGoal onAddGoal={addGoal} onUndo={undoChange} /></div>}
      {data && !nothing && (
        <PlanLists goals={data.goals} queue={data.queue} ideas={data.ideas} projects={data.projects}
          onAddGoal={addGoal} onRename={renameGoal} onClose={closeGoal} onMove={moveGoal} onTop={topTask} onShape={shapeIdea} onDrop={dropIdea} onUndo={undoChange} />
      )}
    </Page>
  );
}
