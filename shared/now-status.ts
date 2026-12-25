// What Now says around the board (docs/design/screens.md "Now" and "Agent assigning"): the failing main line, the figures
// and the team's moves. Pure: the caller passes every time and the server words every line; this only orders and labels.
import type { Words } from './api.ts';
import { dayMonth } from './day-month.ts';
import { timeOfDay } from './time-of-day.ts';

/** A project whose main line fails its tests. `status` is the recorded line (its plain wording names the project). */
export interface RedMain {
  projectName: string;
  status: Words;
  /** What behind "Why?": the checks that fail and what is done about them. */
  why: Words;
}

export interface Waiting {
  count: number;
  cause: Words;
  /** The project `cause` speaks of, as `idleProject` for the idle line. */
  project?: Words;
}

export interface NowFigures {
  atWork: number;
  engineers: number;
  /** Why nobody is at work. Read only when `atWork` is 0. */
  idle: Words;
  /** The project `idle` speaks of (tech: its key, plain: its name), when several are shown and it is one project's reason. */
  idleProject?: Words;
  tests: Waiting;
  slot: Waiting;
  mergedToday: number;
  /** Why so many wait for the tests. Left out when there is nothing to explain. */
  note?: Words;
}

export interface TeamMove {
  /** Epoch ms. */
  at: number;
  text: Words;
}

export interface Figure {
  label: string;
  value: string;
  /** Set on a figure that says something is waiting or idle. */
  cause?: Words;
}

/** Shown when a wait arrives with an empty cause, so that no wait line is ever bare. */
export const CAUSE_UNKNOWN: Words & { code: string } = {
  code: 'cause_unknown', tech: 'no cause recorded', plain: 'The reason has not been reported yet.',
};

const caused = (w: Words): Words => ({ tech: w.tech.trim() || CAUSE_UNKNOWN.tech, plain: w.plain.trim() || CAUSE_UNKNOWN.plain });
const waiting = (label: string, w: Waiting): Figure => ({ label, value: String(w.count), ...(w.count > 0 && { cause: namedIdle(caused(w.cause), w.project) }) });

/** A reason (the idle line's, or a waiting figure's) with its project in front, as the team's moves name theirs under "All projects". */
export const namedIdle = (idle: Words, project?: Words): Words =>
  project ? { tech: `${project.tech}: ${idle.tech}`, plain: `${project.plain}: ${idle.plain}` } : idle;

/** The four figures, in the order the design gives them. */
export function nowFigures(f: NowFigures): Figure[] {
  return [
    { label: 'Engineers at work', value: `${f.atWork} of ${f.engineers}`, ...(f.atWork === 0 && { cause: namedIdle(caused(f.idle), f.idleProject) }) },
    waiting('Waiting for the tests', f.tests),
    waiting('Waiting for a slot', f.slot),
    { label: 'Merged today', value: String(f.mergedToday) },
  ];
}

/** Newest first; moves made at the same moment keep the order they came in. */
export const newestFirst = (moves: readonly TeamMove[]): TeamMove[] => [...moves].sort((a, b) => b.at - a.at);

/** "16:12" for a move made today, "19 Dec 16:12" for an older one, so yesterday is not read as today. */
export function moveTime(at: number, startOfDay: number): string {
  const time = timeOfDay(at);
  return at >= startOfDay ? time : `${dayMonth(at)} ${time}`;
}

/** "one test run takes about 43 minutes and only one runs at a time". Insights says the same, so it is one place. */
export function testRunLine(minutes: number, slots: number): string {
  const long = minutes === 1 ? 'about 1 minute' : `about ${minutes} minutes`;
  return `one test run takes ${long} and only ${slots === 1 ? 'one runs' : `${slots} run`} at a time`;
}

/** The note under the figures. Null when fewer than two wait, no test slot exists or there is no history to tell from. */
export function testWaitNote(o: { minutes: number | null; slots: number; waiting: number; samples: number; machine: string }): (Words & { code: 'tests_wait_note' }) | null {
  if (o.waiting < 2 || o.slots < 1 || o.minutes === null) return null;
  return {
    code: 'tests_wait_note',
    tech: `test queue on ${o.machine}: ${o.waiting} queued, median run ${o.minutes} min over ${o.samples} runs, test_slots ${o.slots}`,
    plain: `Why so many wait: ${testRunLine(o.minutes, o.slots)}.`,
  };
}
