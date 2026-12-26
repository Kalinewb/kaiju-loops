// Insights: figures that answer a question, each with how much data it rests on. The charts are drawn by Charts; this
// screen reads GET /api/insights for the chosen time range (three choices, Hick's law) and keeps the old figures on
// screen while the new ones arrive. Figures read for another choice leave when that choice cannot be read, so none stand
// under a button they do not belong to. The charts the owner opened are remembered while the page is, so they
// come back open after that. The range moves on with the clock, so a page left open stays true to its label.
import { useEffect, useRef, useState } from 'react';
import { dayMonth } from '../../../../shared/day-month.ts';
import { count } from '../../../../shared/insights.ts';
import type { InsightsAnswer } from '../../../../shared/insights.ts';
import { insightsFinding } from '../../../../shared/insights-finding.ts';
import { timeOfDay } from '../../../../shared/time-of-day.ts';
import { Button } from '../../components/Button.tsx';
import { bothWords, recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { LoadState } from '../../components/LoadState.tsx';
import { SampleNote } from '../../components/SampleNote.tsx';
import { Said } from '../../components/Words.tsx';
import { useAsleep } from '../../lib/insights-asleep.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { ALL_PROJECTS, useScope } from '../../lib/scope.ts';
import { Page } from '../Page.tsx';
import { Charts } from './Charts.tsx';
import type { ChartFolds, ChartKey } from './Charts.tsx';

const HOUR = 3_600_000;
const RANGES = [
  { key: 'day', label: 'Last 24 hours', ms: 24 * HOUR },
  { key: 'week', label: 'Last 7 days', ms: 7 * 24 * HOUR },
  { key: 'month', label: 'Last 30 days', ms: 30 * 24 * HOUR },
] as const;
type RangeKey = (typeof RANGES)[number]['key'];
const TOPICS = ['events', 'tasks'] as const;

const lengthOf = (key: RangeKey) => RANGES.find((r) => r.key === key)!.ms;
/** The start of the range, in whole epoch milliseconds. */
const startOf = (key: RangeKey) => Math.floor(Date.now() - lengthOf(key));

/** The heading line: since when (with `withTime`, to the minute), how many attempts each project rests on, and whether sleeping hours count. */
export function headingLine(a: InsightsAnswer, tz: string, withTime = false): string {
  const from = withTime ? `${dayMonth(a.since, tz)}, ${timeOfDay(a.since)}` : dayMonth(a.since, tz);
  const projects = a.data.share.projects.map((p) => `${p.name} ${count(p.attempts)} ${p.attempts === 1 ? 'attempt' : 'attempts'}`);
  return [
    `Since ${from}`,
    projects.length ? projects.join(', ') : 'no attempts yet',
    a.asleep ? 'the time includes hours a machine slept' : 'the time leaves out hours a machine slept',
  ].join(' · ');
}

export function InsightsScreen() {
  const [range, setRange] = useState<{ key: RangeKey; since: number }>(() => ({ key: 'week', since: startOf('week') }));
  const [asleep, setAsleep] = useAsleep();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The project chosen in the top bar; 'all' adds nothing to the question.
  const [scope] = useScope();
  const query = new URLSearchParams({ since: String(range.since), tz });
  if (asleep) query.set('asleep', '1');
  if (scope !== ALL_PROJECTS) query.set('project', scope);
  const { data, error, problem, reload, refreshing, updatedAt } = useResource<InsightsAnswer>(`/api/insights?${query}`, TOPICS);
  // Each answer that arrives checks the start: worked out over an hour ago, it is worked out again, which reads once more.
  // No timer, so nothing is read for this while nothing else is; a failed read leaves `updatedAt`, and so the range, alone.
  useEffect(() => {
    if (updatedAt === null) return;
    setRange((r) => (Date.now() - (r.since + lengthOf(r.key)) > HOUR ? { key: r.key, since: startOf(r.key) } : r));
  }, [updatedAt]);
  // The last figures that arrived and the choice they were read for, so a new choice does not blank the page while it is
  // read. Once that read has failed they are not the figures of the pressed buttons, so they go.
  const choice = JSON.stringify([range.key, scope, asleep]);
  const last = useRef<{ answer: InsightsAnswer; key: RangeKey; choice: string } | undefined>(undefined);
  if (data) last.current = { answer: data, key: range.key, choice };
  const kept = error && last.current?.choice !== choice ? undefined : last.current;
  const shown = kept?.answer;
  // Held here, not in Charts, which leaves the page with its figures. Nothing is stored on the device.
  const opened = useRef(new Set<ChartKey>());
  const folds: ChartFolds = {
    isOpen: (chart) => opened.current.has(chart),
    setOpen: (chart, open) => { if (open) opened.current.add(chart); else opened.current.delete(chart); },
  };

  const advanced = useMode() !== 'simple';
  const finding = shown ? insightsFinding(shown.data.time, shown.testRuns) : null;
  const run = finding ? shown?.testRuns?.find((r) => r.projectId === finding.projectId) : undefined;
  const [trying, setTrying] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const canTry = !!run && !!run.machineId && run.testSlots === 1;

  async function tryTwo() {
    if (!run?.machineId) return;
    setTrying(true); setRefusal(null);
    try {
      const { changeId } = await recorded('PATCH', `/machines/${encodeURIComponent(run.machineId)}`, { test_slots: 2 }, 'action_no_answer');
      if (changeId) offerUndo(`${run.machineName ?? 'The machine'} now takes two test runs at once.`, () => undoChange(changeId));
      else toast('Nothing was changed.');
      reload();
    } catch (x) {
      const said = bothWords(x);
      setRefusal(said);
      toast(said, { tone: 'bad' });
      rereadIfUnanswered(x);
    } finally { setTrying(false); }
  }

  return (
    <Page title="Insights">
      <SampleNote project={scope === ALL_PROJECTS ? undefined : scope} />
      {kept && <p className="figures">{headingLine(kept.answer, tz, kept.key === 'day')}</p>}
      <div role="group" aria-label="Time range" className="flex flex-wrap gap-2">
        {RANGES.map((r) => (
          <Button key={r.key} variant="plain" aria-pressed={range.key === r.key}
            className={range.key === r.key ? 'underline decoration-2 underline-offset-8' : ''}
            onClick={() => setRange({ key: r.key, since: startOf(r.key) })}>{r.label}</Button>
        ))}
        <Button variant="plain" aria-pressed={asleep} onClick={() => setAsleep(!asleep)}
          className={asleep ? 'underline decoration-2 underline-offset-8' : ''}>Count the hours a machine slept</Button>
      </div>
      {error && <LoadState error={error} problem={problem} onRetry={reload} />}
      {finding && (
        <section aria-label="What stands out" className="box space-y-1 p-4">
          <h2 className="text-lg">What stands out</h2>
          <p>{finding.plain}</p>
          {advanced && <p className="mono text-sm text-mut [overflow-wrap:anywhere]">{finding.tech}</p>}
          {canTry && <div><Button disabled={trying} onClick={() => void tryTwo()}>Try two test runs at once</Button></div>}
          {refusal && <p role="alert"><Said {...refusal} /></p>}
        </section>
      )}
      {shown ? <div aria-busy={refreshing}><Charts data={shown.data} jobNames={shown.jobNames} folds={folds} /></div> : !error && <LoadState error={null} />}
    </Page>
  );
}
