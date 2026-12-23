import { timeOfDay } from '../../../shared/time-of-day.ts';
import { updateNow, useUpdated, useUpdating } from '../lib/live.ts';
import { Button } from './Button.tsx';

/** E-ink only: nothing refreshes by itself, so the screen says how old it is and offers "Update now". The status element is always there, so a screen reader says its text when it comes. */
export function UpdatedLine() {
  const at = useUpdated();
  const updating = useUpdating();
  return <p className="figures flex flex-wrap items-center gap-2">{at === null ? 'Not updated yet' : `Updated ${timeOfDay(at)}`} · <Button variant="plain" onClick={() => { void updateNow(); }}>Update now</Button><span role="status">{updating ? 'Updating…' : ''}</span></p>;
}
