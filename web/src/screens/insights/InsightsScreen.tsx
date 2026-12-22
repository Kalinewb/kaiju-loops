// Insights: figures that answer a question, each with how much data it rests on. The charts are drawn by Charts; this
// screen reads GET /api/insights for the chosen time range (three choices, Hick's law) and keeps the old figures on
// screen while the new ones arrive.
import { useRef, useState } from 'react';
import type { InsightsAnswer } from '../../../../shared/insights.ts';
import { insightsFinding } from '../../../../shared/insights-finding.ts';
import { Button } from '../../components/Button.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { ALL_PROJECTS, useScope } from '../../lib/scope.ts';
import { Page } from '../Page.tsx';
import { Charts } from './Charts.tsx';

const HOUR = 3_600_000;
const RANGES = [
  { key: 'day', label: 'Last 24 hours', ms: 24 * HOUR },
  { key: 'week', label: 'Last 7 days', ms: 7 * 24 * HOUR },
  { key: 'month', label: 'Last 30 days', ms: 30 * 24 * HOUR },
] as const;
type RangeKey = (typeof RANGES)[number]['key'];
const TOPICS = ['events', 'tasks'] as const;

/** The start of the range, in whole epoch milliseconds. */
const startOf = (key: RangeKey) => Math.floor(Date.now() - RANGES.find((r) => r.key === key)!.ms);

export function InsightsScreen() {
  const [range, setRange] = useState<{ key: RangeKey; since: number }>(() => ({ key: 'week', since: startOf('week') }));
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The project chosen in the top bar; 'all' adds nothing to the question.
  const [scope] = useScope();
  const query = new URLSearchParams({ since: String(range.since), tz });
  if (scope !== ALL_PROJECTS) query.set('project', scope);
  const { data, error, reload, refreshing } = useResource<InsightsAnswer>(`/api/insights?${query}`, TOPICS);
  // The last figures that arrived, so a new range does not blank the page while it is read.
  const last = useRef<InsightsAnswer | undefined>(undefined);
  if (data) last.current = data;
  const shown = data ?? last.current;

  const advanced = useMode() !== 'simple';
  const finding = shown ? insightsFinding(shown.data.time) : null;

  return (
    <Page title="Insights">
      <p className="text-mut">Each chart is titled with the question it answers and says how much it rests on.</p>
      <div role="group" aria-label="Time range" className="flex flex-wrap gap-2">
        {RANGES.map((r) => (
          <Button key={r.key} variant="plain" aria-pressed={range.key === r.key}
            className={range.key === r.key ? 'underline decoration-2 underline-offset-8' : ''}
            onClick={() => setRange({ key: r.key, since: startOf(r.key) })}>{r.label}</Button>
        ))}
      </div>
      {error && <LoadState error={error} onRetry={reload} />}
      {finding && (
        <section aria-label="What stands out" className="box space-y-1 p-4">
          <h2 className="text-lg">What stands out</h2>
          <p>{finding.plain}</p>
          {advanced && <p className="mono text-sm text-mut [overflow-wrap:anywhere]">{finding.tech}</p>}
        </section>
      )}
      {shown ? <div aria-busy={refreshing}><Charts data={shown.data} jobNames={shown.jobNames} /></div> : !error && <LoadState error={null} />}
    </Page>
  );
}
