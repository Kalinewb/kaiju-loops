// What Now says around the board (docs/design/screens.md "Now" and "Agent assigning"): the failing main line, the figures
// and the team's moves. Pure: the caller passes every time and the server words every line; this only orders and labels.
import type { Words } from './api.ts';

/** A project whose main line fails its tests. `status` is the recorded line (its plain wording names the project). */
export interface RedMain {
  projectName: string;
  status: Words;
  /** What behind "Why?": the checks that fail and what is done about them. */
  why: Words;
}

export interface Waiting { count: number; cause: Words }

export interface NowFigures {
  atWork: number;
  engineers: number;
  /** Why nobody is at work. Read only when `atWork` is 0. */
  idle: Words;
  tests: Waiting;
  slot: Waiting;
  mergedToday: number;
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
const waiting = (label: string, w: Waiting): Figure => ({ label, value: String(w.count), ...(w.count > 0 && { cause: caused(w.cause) }) });

/** The four figures, in the order the design gives them. */
export function nowFigures(f: NowFigures): Figure[] {
  return [
    { label: 'Engineers at work', value: `${f.atWork} of ${f.engineers}`, ...(f.atWork === 0 && { cause: caused(f.idle) }) },
    waiting('Waiting for the tests', f.tests),
    waiting('Waiting for a slot', f.slot),
    { label: 'Merged today', value: String(f.mergedToday) },
  ];
}

/** Newest first; moves made at the same moment keep the order they came in. */
export const newestFirst = (moves: readonly TeamMove[]): TeamMove[] => [...moves].sort((a, b) => b.at - a.at);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');

/** "16:12" for a move made today, "19 Dec 16:12" for an older one, so yesterday is not read as today. */
export function moveTime(at: number, startOfDay: number): string {
  const d = new Date(at);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return at >= startOfDay ? time : `${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
}
