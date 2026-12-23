// The two usage meters of the top bar ("Week 66%", "5-hour 42%"). A window nobody has reported yet is left out, and while
// the read is loading or failed nothing is drawn at all: the bar never shows an error or a placeholder for missing figures.
import type { Meter as Reading, MetersAnswer } from '../../../shared/meters.ts';
import { resetLine } from '../../../shared/meter-reset.ts';
import { Meter } from '../components/Meter.tsx';
import { useRedrawAt } from '../lib/reset-timer.ts';
import { useResource } from '../lib/resource.ts';

// Under the meters, one calm sentence when the week is used up. The polite live region is always drawn (empty until then),
// so a screen reader announces the sentence when its text appears. The reset text comes from the same helper as the meters.
export function usedUpSentence(usedPct: number, resetsAt: number | null, now: number): string {
  // A reset that has passed began a new week, so the old figure says nothing about this one.
  if (!(usedPct >= 100) || (resetsAt !== null && resetsAt <= now)) return '';
  const reset = resetLine(resetsAt, now);
  return reset ? `The week is used up. Work starts again ${reset.replace(/^resets /, '')}.` : 'The week is used up.';
}

// What stands beside a meter. A figure whose reset has passed is from the window before, and says so (Mental Model).
function meterNote(resetsAt: number | null, now: number): string | undefined {
  if (resetsAt !== null && resetsAt <= now) return 'from before the reset';
  return resetLine(resetsAt, now) ?? undefined;
}

// Made-up figures say so in words, so nobody reads them as their own use (Mental Model). Empty when all are real.
function sampleSentence(week: Reading | null, five: Reading | null): string {
  const shown = [week, five].filter((m) => m !== null);
  if (!shown.some((m) => m.sample)) return '';
  if (shown.every((m) => m.sample)) return 'Sample figures, not your own use.';
  return `${week?.sample ? 'Week' : '5-hour'} is a sample figure, not your own use.`;
}

export function TopMeters() {
  const { data, reload } = useResource<MetersAnswer>('/api/meters', ['events', 'loops']);
  // When the earliest reset time passes, the meters are read again and drawn once more.
  useRedrawAt([data?.week?.resetsAt, data?.fiveHour?.resetsAt], reload);
  const week = data?.week ?? null;
  const five = data?.fiveHour ?? null;
  const now = Date.now();
  const madeUp = sampleSentence(week, five);
  return (
    <div className="flex flex-col">
      {(week || five) && (
        <div data-pick="the usage meters" aria-label="Usage" className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {week && <Meter label="Week" value={week.usedPct} note={meterNote(week.resetsAt, now)} />}
          {five && <Meter label="5-hour" value={five.usedPct} note={meterNote(five.resetsAt, now)} />}
        </div>
      )}
      {madeUp && <p data-pick="the sample figures line" className="text-xs text-mut">{madeUp}</p>}
      <p aria-live="polite" data-pick="the week used-up sentence" className="text-xs text-mut">
        {week && !week.sample ? usedUpSentence(week.usedPct, week.resetsAt, now) : ''}
      </p>
    </div>
  );
}
