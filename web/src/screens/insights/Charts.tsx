// The Insights charts: four tiles and four charts, each titled with the question it answers and each with its words and
// figures written out beside the drawing. The tiles stay open; each chart is folded under its question, closed at first
// (Miller's Law, Choice Overload). UX: a chart's title is the question and it says how much it rests on
// (Cognitive Bias); figures come in groups of four or fewer (Chunking); never state by colour alone (Von Restorff), so
// every group has its word, its figure and a line style of its own; Simple mode has no ids or technical wording.
// With one project shown, a title also names it (and the spend chart its total), except "Why do attempts fail?"; Simple
// mode then leaves the name out below that title, where Advanced mode keeps it for the project id.
// The data comes in as props (no fetch) and InsightsScreen mounts it with the data as props.
import type { ReactNode } from 'react';
import type { Figure, InsightsData, Note, ProjectRef, TimeGroup } from '../../../../shared/insights.ts';
import {
  count, DOLLAR_NOTE, duration, NO_PERSON_PLAIN, NO_PROJECTS, NOT_ENOUGH, percent, shortDay,
  TIME_GROUPS, UNNAMED_JOB_PLAIN, usd,
} from '../../../../shared/insights.ts';
import { modelWorkShare } from '../../../../shared/insights-finding.ts';
import { Fold } from '../../components/Fold.tsx';
import { Words } from '../../components/Words.tsx';
import { useMode } from '../../lib/mode.ts';
import { cx } from '../../lib/ui.ts';

export interface ChartsProps {
  data: InsightsData;
  /** The plain name of each job (a person's template) for "Who spends the money?", by template. */
  jobNames?: Readonly<Record<string, string>>;
  /** Which charts are open, kept by whoever may take the charts away and draw them again. */
  folds?: ChartFolds;
}

/** A chart's fixed name for remembering it: its title can change with the project and the figures. */
export type ChartKey = 'time' | 'perDay' | 'failures' | 'spend';
export interface ChartFolds {
  isOpen: (chart: ChartKey) => boolean;
  setOpen: (chart: ChartKey, open: boolean) => void;
}

/** One line width everywhere (1 px, 2 px in E-ink), so a bar's outline is as strong as the appearance's other lines. */
const OUTLINE = { borderWidth: 'var(--bw)' } as const;

/** What a figure says in the reader's mode. */
const useSay = () => {
  const simple = useMode() === 'simple';
  return { simple, say: (plain: string, tech: string): ReactNode => (simple ? plain : <span className="mono">{tech}</span>) };
};

/** Words for a missing figure: the recorded note, in both wordings. */
const Nothing = ({ note }: { note: Note }) => <div className="text-mut"><Words t={note} /></div>;

/** The question, with the project it is about when the chart shows just one, and a figure after the name if given. */
function titled(question: string, projects: readonly ProjectRef[], figure?: string): string {
  if (projects.length !== 1) return question;
  return `${question} (${projects[0].name}${figure ? `, ${figure}` : ''})`;
}

/** Whether a name under a titled() title would only repeat it: one project, and in Simple mode no id to add to it. */
const repeatsTitle = (projects: readonly ProjectRef[], simple: boolean): boolean => simple && projects.length === 1;

function Chart({ chart, folds, title, children }: { chart: ChartKey; folds?: ChartFolds; title: string; children: ReactNode }) {
  return (
    <Fold title={title} startOpen={folds?.isOpen(chart)} onToggle={folds && ((open) => folds.setOpen(chart, open))}>
      <div className="box min-w-0 space-y-3 p-4">
        {children}
      </div>
    </Fold>
  );
}

/** A project's part of a chart: its name, how much it rests on, then the drawing, or the note's words with nothing to rest on. */
function ForProject({ project, unnamed, basis, children }: { project: ProjectRef & Figure; unnamed: boolean; basis: ReactNode; children: ReactNode }) {
  const { simple } = useSay();
  return (
    <div className="min-w-0 space-y-2" data-project={simple ? undefined : project.projectId}>
      {!unnamed && <h3 className="font-medium">{project.name}{!simple && <span className="mono text-sm text-mut"> · {project.projectId}</span>}</h3>}
      {project.note ? <Nothing note={project.note} /> : (
        <>
          <p className="figures text-sm text-mut">{basis}</p>
          {children}
        </>
      )}
    </div>
  );
}

/** All projects of a chart, or the words for there being none. `inTitle` says the chart's title is a titled() one. */
function PerProject<P extends ProjectRef & Figure>({ projects, inTitle = false, basis, children }: { projects: readonly P[]; inTitle?: boolean; basis: (p: P) => ReactNode; children: (p: P) => ReactNode }) {
  const { simple } = useSay();
  const unnamed = inTitle && repeatsTitle(projects, simple);
  if (projects.length === 0) return <Nothing note={NO_PROJECTS} />;
  return <div className="space-y-5">{projects.map((p) => <ForProject key={p.projectId} project={p} unnamed={unnamed} basis={basis(p)}>{children(p)}</ForProject>)}</div>;
}

// ---- The four tiles -------------------------------------------------------------------------------------------

function Tile({ title, big, children }: { title: string; big?: ReactNode; children: ReactNode }) {
  return (
    <article className="box min-w-0 space-y-2 p-3">
      <h3 className="text-sm text-mut">{title}</h3>
      {big && <p className="figures text-2xl font-semibold">{big}</p>}
      {children}
    </article>
  );
}

/** A project's line in a tile: its name and figure, and under them what the figure rests on, or the note's words. */
function Row({ name, note, figure, rests }: { name: string; note: Note | null; figure: ReactNode; rests: ReactNode }) {
  return (
    <li className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
      {note
        ? <><span className="font-medium">{name}</span><div className="text-sm text-mut"><Words t={note} /></div></>
        : <><span className="font-medium">{name}</span> <span className="figures font-semibold">{figure}</span><span className="figures block text-sm text-mut">{rests}</span></>}
    </li>
  );
}

function Tiles({ data }: { data: InsightsData }) {
  const { say } = useSay();
  const none = (projects: readonly unknown[]) => (projects.length === 0 ? <Nothing note={NO_PROJECTS} /> : null);
  const { merged, share, cost, unmerged } = data;
  return (
    <section aria-label="Key figures" className="grid gap-3 grid-cols-1 min-[47.5rem]:grid-cols-2 min-[75rem]:grid-cols-4">
      <Tile title="Merged" big={merged.note ? undefined : count(merged.total)}>
        {merged.note ? <Nothing note={merged.note} /> : (none(merged.projects) ?? (
          <ul className="space-y-1">
            {merged.projects.map((p) => (
              <Row key={p.projectId} name={p.name} note={p.note} figure={count(p.merged)} rests={say(p.merged === 1 ? 'task merged' : 'tasks merged', `${p.basis} tasks with merged_at`)} />
            ))}
          </ul>
        ))}
        {!merged.note && <p className="figures text-sm text-mut">{say(`Rests on ${count(merged.basis)} merged ${merged.basis === 1 ? 'task' : 'tasks'}.`, `basis: ${merged.basis} tasks with merged_at`)}</p>}
      </Tile>
      <Tile title="Attempts that ended in a merge">
        {none(share.projects) ?? (
          <ul className="space-y-1">
            {share.projects.map((p) => (
              <Row key={p.projectId} name={p.name} note={p.note ?? (p.share === null ? NOT_ENOUGH : null)} figure={percent(p.share)}
                rests={say(`${count(p.merged)} of ${count(p.attempts)} finished attempts`, `${p.merged} of ${p.attempts} counted attempts, outcome merged`)} />
            ))}
          </ul>
        )}
      </Tile>
      <Tile title="Cost per merged task">
        {none(cost.projects) ?? (
          <ul className="space-y-1">
            {cost.projects.map((p) => (
              <Row key={p.projectId} name={p.name} note={p.note ?? (p.usdPerTask === null ? NOT_ENOUGH : null)} figure={p.usdPerTask === null ? '' : usd(p.usdPerTask, true)}
                rests={say(`${usd(p.spentUsd)} spent in all, ${count(p.merged)} ${p.merged === 1 ? 'task' : 'tasks'} merged, from ${count(p.basis)} priced pieces of work`,
                  `${usd(p.spentUsd)} over ${p.merged} merged tasks, ${p.basis} priced model_runs`)} />
            ))}
          </ul>
        )}
      </Tile>
      <Tile title="Spent on work that did not merge">
        {none(unmerged.projects) ?? (
          <ul className="space-y-1">
            {unmerged.projects.map((p) => (
              <Row key={p.projectId} name={p.name} note={p.note} figure={`${usd(p.unmergedUsd)} of ${usd(p.totalUsd)}`}
                rests={say(`spent on attempts, from ${count(p.basis)} priced pieces of work`, `${usd(p.unmergedUsd)} on attempts of tasks with no merged_at, ${p.basis} priced model_runs`)} />
            ))}
          </ul>
        )}
      </Tile>
    </section>
  );
}

// ---- Where does an attempt's time go? ----------------------------------------------------------------------------

/** How a group looks: a fill from the series tokens and a line style, so it is told apart without its colour (E-ink has no colour). */
const GROUP_LOOK: Record<TimeGroup, { fill: string; line: string }> = {
  waiting: { fill: 'bg-panel', line: 'border-dashed' },
  building: { fill: 'bg-s1', line: 'border-solid' },
  tests: { fill: 'bg-s2', line: 'border-solid' },
  review: { fill: 'bg-s3', line: 'border-solid' },
  held: { fill: 'bg-s4', line: 'border-solid' },
  asleep: { fill: 'bg-panel', line: 'border-dotted' },
};
const look = (group: TimeGroup) => cx('border-mut', GROUP_LOOK[group].fill, GROUP_LOOK[group].line);

function TimeChart({ data, folds }: { data: InsightsData['time']; folds?: ChartFolds }) {
  const { simple, say } = useSay();
  return (
    <Chart chart="time" folds={folds} title={titled("Where does an attempt's time go?", data.projects)}>
      <PerProject projects={data.projects} inTitle
        basis={(p) => say(`Rests on ${count(p.basis)} recorded stretches of time, ${duration(p.totalMs)} in all.`, `basis: ${p.basis} phases rows, ${duration(p.totalMs)}`)}>
        {(p) => {
          const parts = TIME_GROUPS
            .map((g) => ({ ...g, ...(p.groups.find((x) => x.group === g.group) ?? { ms: 0, share: null }) }))
            .filter((g) => g.ms > 0);
          const model = modelWorkShare(p);
          const summary = parts.map((g) => `${g.words.plain} ${percent(g.share) ?? ''}`).join(', ');
          return (
            <>
              <div role="img" aria-label={`${p.name}: ${summary}`} className="flex h-8 w-full overflow-hidden rounded-ui">
                {parts.map((g) => <div key={g.group} data-group={g.group} title={`${g.words.plain} ${percent(g.share)}`} className={cx('h-full min-w-[3px]', look(g.group))} style={{ ...OUTLINE, flex: `${g.ms} 1 0%` }} />)}
              </div>
              <ul aria-label={`${p.name}: where the time went`} className="grid gap-x-4 gap-y-1 grid-cols-1 min-[47.5rem]:grid-cols-2">
                {parts.map((g) => (
                  <li key={g.group} data-group={g.group} className="flex min-w-0 items-center gap-2">
                    <span aria-hidden className={cx('inline-block size-4 flex-none rounded-ui', look(g.group))} style={OUTLINE} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{g.words.plain}{!simple && <span className="mono text-sm text-mut"> · {g.words.tech}</span>}</span>
                    <span className="figures ml-auto font-semibold">{percent(g.share)}</span>
                    <span className="figures text-sm text-mut">{duration(g.ms)}</span>
                  </li>
                ))}
              </ul>
              {model !== null && <p className="figures">{percent(model)} of the time is model work{!simple && <span className="mono text-sm text-mut"> (building, review)</span>}.</p>}
              {!simple && <p className="mono text-sm text-mut [overflow-wrap:anywhere]">{p.phases.map((x) => `${x.phase} ${duration(x.ms)}`).join(' · ')}</p>}
            </>
          );
        }}
      </PerProject>
    </Chart>
  );
}

// ---- How many merged each day? -----------------------------------------------------------------------------------

const BAR_PX = 80;

function PerDayChart({ data, folds }: { data: InsightsData['perDay']; folds?: ChartFolds }) {
  const { say } = useSay();
  return (
    <Chart chart="perDay" folds={folds} title={titled('How many merged each day?', data.projects)}>
      <PerProject projects={data.projects} inTitle
        basis={(p) => say(`Rests on ${count(p.basis)} merged ${p.basis === 1 ? 'task' : 'tasks'} over ${count(p.days.length)} ${p.days.length === 1 ? 'day' : 'days'}.`, `basis: ${p.basis} tasks with merged_at, ${p.days.length} days`)}>
        {(p) => {
          const most = Math.max(1, ...p.days.map((d) => d.merged));
          return (
            // The columns wrap rather than scroll, so a long range still fits a phone and E-ink's page.
            <ul aria-label={`${p.name}: merged each day`} className="flex flex-wrap items-end gap-x-1 gap-y-3">
              {p.days.map((d) => (
                <li key={d.day} data-day={d.day} aria-label={`${shortDay(d.day)}: ${d.merged} merged`} className="flex h-[7.5rem] w-11 flex-col items-center justify-end">
                  <span className="figures text-sm font-semibold">{d.merged}</span>
                  <span aria-hidden className={cx('block w-full rounded-t-ui bg-acc', d.merged > 0 && 'border-mut')} style={{ height: d.merged > 0 ? Math.max(3, Math.round((d.merged / most) * BAR_PX)) : 0, ...(d.merged > 0 ? OUTLINE : null) }} />
                  <span className="figures w-full border-t border-mut pt-0.5 text-center text-xs text-mut" style={{ borderTopWidth: 'var(--bw)' }}>{shortDay(d.day)}</span>
                </li>
              ))}
            </ul>
          );
        }}
      </PerProject>
    </Chart>
  );
}

// ---- Horizontal bar lists: Why do attempts fail? Who spends the money? -------------------------------------------

/** One line of a bar list: the word, its figures, and a bar as long as its share. The figures are always written out. */
function BarRow({ label, figures, share }: { label: ReactNode; figures: ReactNode; share: number | null }) {
  const width = share === null ? 0 : Math.max(0, Math.min(1, share)) * 100;
  return (
    <li className="space-y-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
        <span className="figures flex-none font-semibold">{figures}</span>
      </div>
      <div aria-hidden className="h-3 w-full overflow-hidden rounded-ui border-mut bg-sunk" style={OUTLINE}>
        <div className="h-full bg-acc" style={{ width: `${width}%`, minWidth: width > 0 ? 2 : 0 }} />
      </div>
    </li>
  );
}

function FailureChart({ data, folds }: { data: InsightsData['failures']; folds?: ChartFolds }) {
  const { simple, say } = useSay();
  return (
    <Chart chart="failures" folds={folds} title="Why do attempts fail?">
      <PerProject projects={data.projects}
        basis={(p) => say(`Rests on ${count(p.basis)} failed ${p.basis === 1 ? 'attempt' : 'attempts'}.`, `basis: ${p.basis} failed or requeued attempts`)}>
        {(p) => (
          <ul aria-label={`${p.name}: why attempts fail`} className="space-y-2">
            {p.reasons.map((r) => (
              <BarRow key={r.code} share={p.basis > 0 ? r.attempts / p.basis : null}
                label={<>{r.plain}{!simple && <span className="mono text-sm text-mut"> · {r.tech}</span>}</>}
                figures={`${count(r.attempts)} · ${percent(p.basis > 0 ? r.attempts / p.basis : null)}`} />
            ))}
          </ul>
        )}
      </PerProject>
    </Chart>
  );
}

function SpendChart({ data, jobNames, folds }: { data: InsightsData['spend']; jobNames: Readonly<Record<string, string>>; folds?: ChartFolds }) {
  const { simple, say } = useSay();
  const job = (template: string | null): ReactNode => {
    const plain = template === null ? NO_PERSON_PLAIN : Object.hasOwn(jobNames, template) ? jobNames[template] : UNNAMED_JOB_PLAIN;
    return <>{plain}{!simple && <span className="mono text-sm text-mut"> · {template ?? 'no person'}</span>}</>;
  };
  // A total with nothing to rest on is left out of the title, as it is out of the chart.
  const [first] = data.projects;
  return (
    <Chart chart="spend" folds={folds} title={titled('Who spends the money?', data.projects, first && !first.note ? usd(first.totalUsd) : undefined)}>
      <PerProject projects={data.projects} inTitle
        basis={(p) => say(`${usd(p.totalUsd)} in all, from ${count(p.basis)} priced pieces of work.`, `basis: ${usd(p.totalUsd)}, ${p.basis} priced model_runs`)}>
        {(p) => (
          <ul aria-label={`${p.name}: who spends the money`} className="space-y-2">
            {p.templates.map((t) => (
              <BarRow key={t.template ?? 'no person'} share={t.share} label={job(t.template)}
                figures={t.share === null ? usd(t.usd) : `${percent(t.share)} · ${usd(t.usd)}`} />
            ))}
          </ul>
        )}
      </PerProject>
    </Chart>
  );
}

// ---- All of it -------------------------------------------------------------------------------------------------------

export function Charts({ data, jobNames = {}, folds }: ChartsProps) {
  return (
    <div className="min-w-0 space-y-4" data-pick="the Insights charts">
      <Tiles data={data} />
      <TimeChart data={data.time} folds={folds} />
      <PerDayChart data={data.perDay} folds={folds} />
      <FailureChart data={data.failures} folds={folds} />
      <SpendChart data={data.spend} jobNames={jobNames} folds={folds} />
      <p className="text-sm text-mut">{DOLLAR_NOTE}</p>
    </div>
  );
}
