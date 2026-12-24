// One pill per project in the top bar: "Notch · running". The word comes from the loop's state, except that a running loop
// whose reason says nothing moves says why instead (a sample project that stands still, a computer that is away, or none chosen), and a
// stopping loop whose computer is away says both: "stopping, computer away". A loop that is set up and was never started
// is still stored as setting up, so it says "ready to start", as the Loops page does; one that cannot be started because
// no computer is chosen says "no machine chosen", whatever its state. The dot is filled only for "running"
// and hollow for the rest, so it is never told by colour alone. It reads again when a loop or a computer changes. While
// loading, failed or with no loops nothing is drawn.
import { Link } from 'react-router-dom';
import type { LoopEntry, LoopState, LoopsAnswer } from '../../../shared/loops.ts';
import { useNarrow } from '../lib/narrow.ts';
import { useResource } from '../lib/resource.ts';

const WORD: Record<LoopState, string> = { running: 'running', stopping: 'stopping', stopped: 'stopped', setting_up: 'setting up' };
/** Reasons under which a running loop does no work. */
const NOT_WORKING: Record<string, string> = { loop_sample_still: 'sample, standing still', loop_machine_away: 'computer away' };

function wordOf({ state, reason }: LoopEntry): string {
  if (reason?.code === 'loop_no_machine' || reason?.code === 'loop_running_no_machine') return 'no machine chosen';
  if (state === 'stopping' && reason.code === 'loop_stopping_away') return 'stopping, computer away';
  if (state === 'setting_up' && reason.code === 'loop_stopped_ready') return 'ready to start';
  return (state === 'running' ? NOT_WORKING[reason.code] : undefined) ?? WORD[state] ?? state;
}

export function LoopPills() {
  const { data } = useResource<LoopsAnswer>('/api/loops', ['loops', 'machines']);
  const narrow = useNarrow();
  const loops = data?.loops ?? [];
  if (narrow || loops.length === 0) return null;
  return (
    <div data-pick="the loop pills" aria-label="Loops" className="flex flex-wrap items-center gap-x-2">
      {loops.map((l) => {
        const word = wordOf(l);
        return (
          <Link key={l.project_id} to={`/loop/${l.project_id}`} className="flex min-h-target items-center gap-2 rounded-ui px-2 text-sm no-underline">
            <span aria-hidden="true" className={`inline-block size-2.5 rounded-full border ${word === WORD.running ? 'border-ok bg-ok' : 'border-fg bg-transparent'}`} />
            {l.name} · {word}
          </Link>
        );
      })}
    </div>
  );
}
