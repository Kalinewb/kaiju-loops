import { timeOfDay } from '../../../shared/time-of-day.ts';
import { updateNow, useUpdated } from '../lib/live.ts';
import { Button } from './Button.tsx';

/** E-ink only: nothing refreshes by itself, so the screen says how old it is and offers "Update now". */
export function UpdatedLine() {
  const at = useUpdated();
  return <p className="figures flex flex-wrap items-center gap-2">{at === null ? 'Not updated yet' : `Updated ${timeOfDay(at)}`} · <Button variant="plain" onClick={() => { void updateNow(); }}>Update now</Button></p>;
}
