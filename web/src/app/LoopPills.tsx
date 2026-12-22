// One pill per project in the top bar: "Notch · running". The state is told by the word and by the dot's line style
// (filled for running, hollow for the rest), never by colour alone. While loading, failed or with no loops nothing is drawn.
import { Link } from 'react-router-dom';
import type { LoopState, LoopsAnswer } from '../../../shared/loops.ts';
import { useNarrow } from '../lib/narrow.ts';
import { useResource } from '../lib/resource.ts';

const WORD: Record<LoopState, string> = { running: 'running', stopping: 'stopping', stopped: 'stopped', setting_up: 'setting up' };

export function LoopPills() {
  const { data } = useResource<LoopsAnswer>('/api/loops', ['loops']);
  const narrow = useNarrow();
  const loops = data?.loops ?? [];
  if (narrow || loops.length === 0) return null;
  return (
    <div data-pick="the loop pills" aria-label="Loops" className="flex flex-wrap items-center gap-x-2">
      {loops.map((l) => (
        <Link key={l.project_id} to={`/loop/${l.project_id}`} className="flex min-h-target items-center gap-2 rounded-ui px-2 text-sm no-underline">
          <span aria-hidden="true" className={`inline-block size-2.5 rounded-full border ${l.state === 'running' ? 'border-ok bg-ok' : 'border-fg bg-transparent'}`} />
          {l.name} · {WORD[l.state] ?? l.state}
        </Link>
      ))}
    </div>
  );
}
