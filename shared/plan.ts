// What the Plan's routes answer (server/routes/plan.ts and plan-items.ts), shared so the web app never imports server
// code. Types and the limits of a plan item.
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

// ---------- a project's plan items ----------

/** One line of a plan item is at most this long. */
export const PLAN_ITEM_TEXT_MAX = 300;
/** A project holds at most this many open items. */
export const PLAN_ITEMS_OPEN_MAX = 200;

/** 'part': something the app has. 'promise': a sentence that must stay true. 'not_included': left out on purpose. */
export type PlanItemKind = 'part' | 'promise' | 'not_included';
export type PlanItemState = 'open' | 'done' | 'dropped';
export type AskedBy = 'owner' | 'ai';
export interface PlanItem {
  id: string; projectId: string; kind: PlanItemKind;
  /** Typed by a person or written by a model: show it as text, never as markup. */
  text: string;
  askedBy: AskedBy;
  /** The round of building, from 1. Null for a promise about the whole app and for 'not_included'. */
  slice: number | null;
  state: PlanItemState;
  /** Why an agent suggests dropping it, or null. A model's words: show them as text. */
  dropSuggested: string | null;
  createdAt: number;
  /** How many of its tasks are merged. Only on an open part with a linked task that was not dropped. */
  progress?: Words;
}
/** What a new item needs. A part needs its slice; 'not_included' takes none. */
export interface NewPlanItem { kind: PlanItemKind; text: string; askedBy: AskedBy; slice?: number | null }
/** GET /api/projects/:project/plan-items: by slice and place, the whole-app ones after the slices; dropped ones apart. */
export interface PlanItems { items: PlanItem[]; dropped: PlanItem[] }
