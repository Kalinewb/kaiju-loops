// Around the board on Now: the failing main line, the figures and the team's moves. UX: one red element however many
// projects fail (Von Restorff), four figures at most (Miller), every wait with its cause, a handful of moves and an "and N
// more" button for the rest, as in the board's columns (Jakob; pages in E-ink). Props only; the three parts are exported on their own because the board sits between them.
import { useId, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { moveTime, newestFirst, nowFigures } from '../../../../shared/now-status.ts';
import type { NowFigures, RedMain, TeamMove } from '../../../../shared/now-status.ts';
import type { Words as Wording } from '../../../../shared/api.ts';
import { TASK_FLOW_TITLE } from '../../../../shared/task-flow.ts';
import { Button } from '../../components/Button.tsx';
import { Paged } from '../../components/Paged.tsx';
import { StatusLine } from '../../components/StatusLine.tsx';
import { Words } from '../../components/Words.tsx';
import { useAppearance } from '../../lib/appearance.ts';
import { useMode } from '../../lib/mode.ts';

const MOVES_SHOWN = 5;

const midnight = () => new Date().setHours(0, 0, 0, 0);

function useSay() {
  const simple = useMode() === 'simple';
  return (w: Wording) => (simple ? w.plain : <span className="mono">{w.tech}</span>);
}

/** Nothing at all while every main line is fine. */
export function RedLine({ red }: { red: readonly RedMain[] }) {
  const simple = useMode() === 'simple';
  if (red.length === 0) return null;
  return (
    <div className="[overflow-wrap:anywhere]">
      <StatusLine state="failed" why={red.map((r, i) => <Words key={i} t={r.why} />)}>
        {/* The technical line does not name its project, so Advanced adds it. */}
        {red.map((r, i) => <span key={i} className="block">{simple ? r.status.plain : <span className="mono">{r.projectName}: {r.status.tech}</span>}</span>)}
      </StatusLine>
    </div>
  );
}

export function Figures({ figures }: { figures: NowFigures }) {
  const say = useSay();
  // These parts are also drawn on their own, where there is no page to go to.
  const routed = useInRouterContext();
  return (
    <div className="space-y-2">
    <ul aria-label="Figures" className="box grid gap-3 p-3 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))]">
      {nowFigures(figures).map((f) => (
        <li key={f.label} className="min-w-0 [overflow-wrap:anywhere]">
          <span className="block">{f.label} <strong className="figures">{f.value}</strong></span>
          {f.cause && <span className="block text-sm text-mut">{say(f.cause)}</span>}
        </li>
      ))}
    </ul>
    {figures.note && <p className="text-sm text-mut [overflow-wrap:anywhere]">{say(figures.note)}</p>}
    {routed && <p><Link to="/how" className="inline-flex min-h-target items-center underline">{TASK_FLOW_TITLE}</Link></p>}
    </div>
  );
}

/** `since` is when "today" began; left out, it is this device's midnight. `titled` is off where a Fold carries the title. */
export function TeamMoves({ moves, since = midnight(), titled = true }: { moves: readonly TeamMove[]; since?: number; titled?: boolean }) {
  const say = useSay();
  const eink = useAppearance()[0] === 'eink';
  const heading = useId();
  const [open, setOpen] = useState(false);
  const all = newestFirst(moves);
  const listed = eink || open ? all : all.slice(0, MOVES_SHOWN);
  const label = open ? 'Show fewer' : `and ${all.length - MOVES_SHOWN} more`;
  return (
    <section aria-labelledby={titled ? heading : undefined} className="space-y-2">
      {titled && <h2 id={heading} className="text-lg">Team's moves</h2>}
      {all.length === 0
        ? <p className="text-mut">No moves yet. What the team does shows here.</p>
        : (
          <Paged items={listed} pageSize={MOVES_SHOWN} label="Team's moves">
            {(m) => (
              <p className="[overflow-wrap:anywhere]">
                <time dateTime={new Date(m.at).toISOString()} className="figures text-mut">{moveTime(m.at, since)}</time> · {say(m.text)}
              </p>
            )}
          </Paged>
        )}
      {!eink && all.length > MOVES_SHOWN && (
        <Button className="figures w-full" aria-expanded={open} aria-label={`${label} of the team's moves`} onClick={() => setOpen(!open)}>{label}</Button>
      )}
    </section>
  );
}

export function Status({ red, figures, moves, since }: { red: readonly RedMain[]; figures: NowFigures; moves: readonly TeamMove[]; since?: number }) {
  return (
    <div className="space-y-3">
      <RedLine red={red} />
      <Figures figures={figures} />
      <TeamMoves moves={moves} since={since} />
    </div>
  );
}
