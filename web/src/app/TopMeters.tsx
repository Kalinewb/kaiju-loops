// The two usage meters of the top bar ("Week 66%", "5-hour 42%"). A window nobody has reported yet is left out, and while
// the read is loading or failed nothing is drawn at all: the bar never shows an error or a placeholder for missing figures.
import type { MetersAnswer } from '../../../shared/meters.ts';
import { resetLine } from '../../../shared/meter-reset.ts';
import { Meter } from '../components/Meter.tsx';
import { useResource } from '../lib/resource.ts';

export function TopMeters() {
  const { data } = useResource<MetersAnswer>('/api/meters', ['events', 'loops']);
  const week = data?.week ?? null;
  const five = data?.fiveHour ?? null;
  if (!week && !five) return null;
  const now = Date.now();
  return (
    <div data-pick="the usage meters" aria-label="Usage" className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {week && <Meter label="Week" value={week.usedPct} note={resetLine(week.resetsAt, now) ?? undefined} />}
      {five && <Meter label="5-hour" value={five.usedPct} note={resetLine(five.resetsAt, now) ?? undefined} />}
    </div>
  );
}
