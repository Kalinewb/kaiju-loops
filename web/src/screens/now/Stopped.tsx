// "Stopped by you" on Now: the tasks the owner stopped, each with one Start. Stop holds a task until the owner says so, and
// this is where it can be found (visibility of system status). One press starts it, no dialog asks first, Undo is offered.
import { useId } from 'react';
import type { StoppedTask } from '../../../../shared/now.ts';
import { Button } from '../../components/Button.tsx';
import { recorded } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { tellRefusal } from '../../lib/tell.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

function Row({ task, reload }: { task: StoppedTask; reload: () => void }) {
  const simple = useMode() === 'simple';
  const [, once] = useOnce();
  const start = () => once(async () => {
    try {
      const { reply, changeId } = await recorded<{ note: { plain: string; tech?: string } }>('POST', `/tasks/${encodeURIComponent(task.id)}/start`, {}, 'action_no_answer');
      if (changeId) offerUndo(reply.note, () => undoChange(changeId));
      else toast(reply.note);
    } catch (x) {
      tellRefusal(x);
      reload(); // Refused: the task may have moved on.
    }
  });
  return (
    <li className="box flex flex-wrap items-center justify-between gap-2 p-3 [overflow-wrap:anywhere]">
      <div className="min-w-0 space-y-1">
        <p className="font-medium">{task.title}</p>
        <p className="text-sm text-mut">{task.projectName} · {simple ? task.status.plain : <span className="mono">{task.status.tech}</span>}</p>
      </div>
      <Button variant="filled" aria-label={`Start: ${task.title}`} className="max-[47.5rem]:w-full" onClick={() => { void start(); }}>Start</Button>
    </li>
  );
}

export function Stopped({ tasks, reload }: { tasks: StoppedTask[] | undefined; reload: () => void }) {
  const heading = useId();
  if (!tasks || tasks.length === 0) return null;
  return (
    <section aria-labelledby={heading} className="min-w-0 space-y-2">
      <h2 id={heading} className="text-sm text-mut">Stopped by you</h2>
      <ul className="space-y-2">{tasks.map((t) => <Row key={t.id} task={t} reload={reload} />)}</ul>
    </section>
  );
}
