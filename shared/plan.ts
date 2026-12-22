// What the Plan's routes answer (server/routes/plan.ts), shared so the web app never imports server code. Types only.
import type { Words } from './api.ts';
import type { Priority } from './pick.ts';

export interface PlanProject { id: string; name: string }
export interface PlanGoal {
  id: string; title: string;
  /** The project's name, or null for a goal of every project. */
  project: string | null;
  progress: Words;
  merged: number; total: number;
}
/** A goal the owner marked done or dropped. It can be opened again. */
export interface ClosedGoal {
  id: string; title: string;
  /** The project's name, or null for a goal of every project. */
  project: string | null;
  state: 'done' | 'dropped';
}
export interface PlanIdea {
  id: string; text: string; project: string | null; projectId: string | null; state: 'new' | 'shaping';
  /** Set while it is being shaped: what it waits for. */
  status: Words | null;
}
export interface QueueTask {
  id: string; title: string; project: string; priority: Priority;
  /** Why it stands where it does, when something other than its age says so. */
  why: Words | null;
}
/** GET /api/plan. GET /api/queue answers `{ tasks: QueueTask[] }`, the next one first. */
export interface Plan {
  goals: PlanGoal[]; ideas: PlanIdea[]; projects: PlanProject[];
  /** The newest first. Left out when there are none. */
  closed?: ClosedGoal[];
}
/** What every change answers. `changeId` names the undo log line, or is null when nothing had to change. */
export interface Changed { changeId: string | null; note: Words & { code: string } }
