// "Waiting for you: could not be shaped" on Now: each task the product manager has stopped trying to shape, with one Open.
// It has no card on the board, so this is the way to its detail, where the reason and what can be done are (Zeigarnik
// Effect and Fitts's Law: what waits for a person is in sight, and one press away).
import { useId } from 'react';
import type { StoppedTask } from '../../../../shared/now.ts';
import { Button } from '../../components/Button.tsx';
import { useMode } from '../../lib/mode.ts';

export function Unshaped({ tasks, onOpen }: { tasks: StoppedTask[] | undefined; onOpen: (id: string) => void }) {
  const heading = useId();
  const simple = useMode() === 'simple';
  if (!tasks || tasks.length === 0) return null;
  return (
    <section aria-labelledby={heading} className="min-w-0 space-y-2">
      <h2 id={heading} className="text-sm text-mut">Waiting for you: could not be shaped</h2>
      <ul className="space-y-2">
        {tasks.map((t) => (
          <li key={t.id} className="box flex flex-wrap items-center justify-between gap-2 p-3 [overflow-wrap:anywhere]">
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{t.title}</p>
              <p className="text-sm text-mut">{t.projectName} · {simple ? t.status.plain : <span className="mono">{t.status.tech}</span>}</p>
            </div>
            <Button variant="filled" aria-label={`Open: ${t.title}`} className="max-[47.5rem]:w-full" onClick={() => onOpen(t.id)}>Open</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
