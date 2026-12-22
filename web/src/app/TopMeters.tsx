// The two usage meters of the top bar ("Week 66%", "5-hour 42%"). A window nobody has reported yet is left out, and while
// the read is loading or failed nothing is drawn at all: the bar never shows an error or a placeholder for missing figures.
import { useEffect, useState } from 'react';
import type { MetersAnswer } from '../../../shared/meters.ts';
import { resetLine } from '../../../shared/meter-reset.ts';
import { Meter } from '../components/Meter.tsx';
import { useResource } from '../lib/resource.ts';

// Under the meters, one calm sentence when the week is used up. The polite live region is always drawn (empty until then),
// so a screen reader announces the sentence when its text appears. The reset text comes from the same helper as the meters.
export function usedUpSentence(usedPct: number, resetsAt: number | null, now: number): string {
  if (!(usedPct >= 100)) return '';
  const reset = resetLine(resetsAt, now);
  return reset ? `The week is used up. Work starts again ${reset.replace(/^resets /, '')}.` : 'The week is used up.';
}

export function TopMeters() {
  const { data, reload } = useResource<MetersAnswer>('/api/meters', ['events', 'loops']);
  const [, setTick] = useState(0);
  // When the earliest reset time passes, read the meters again and draw once more, so a reset text or "used up" sentence
  // that is no longer true goes away. The delay is capped: a larger one would make setTimeout fire at once.
  useEffect(() => {
    const t = Date.now();
    const next = [data?.week?.resetsAt, data?.fiveHour?.resetsAt].filter((r): r is number => typeof r === 'number' && r > t).sort((a, b) => a - b)[0];
    if (next === undefined) return;
    const id = setTimeout(() => { reload(); setTick((n) => n + 1); }, Math.min(next - t, 2_147_483_647));
    return () => clearTimeout(id);
  }, [data, reload]);
  const week = data?.week ?? null;
  const five = data?.fiveHour ?? null;
  const now = Date.now();
  return (
    <div className="flex flex-col">
      {(week || five) && (
        <div data-pick="the usage meters" aria-label="Usage" className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {week && <Meter label="Week" value={week.usedPct} note={resetLine(week.resetsAt, now) ?? undefined} />}
          {five && <Meter label="5-hour" value={five.usedPct} note={resetLine(five.resetsAt, now) ?? undefined} />}
        </div>
      )}
      <p aria-live="polite" data-pick="the week used-up sentence" className="text-xs text-mut">
        {week ? usedUpSentence(week.usedPct, week.resetsAt, now) : ''}
      </p>
    </div>
  );
}
