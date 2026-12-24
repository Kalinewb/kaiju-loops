// What "Reading the project" shows: where the reading of a project's code stands (GET and POST /api/projects/:id/read).
import type { CheckSpec, ProjectStage } from './runner-api.ts';
import type { WordCode } from './words.ts';

/** The most one reading may take. The page names it, in minutes. */
export const READ_MAX_SECONDS = 300;

/** What a model found in the code, once the server has checked it. */
export interface ProjectFound {
  tools: string; how_to_test: string; release: string; activity: string;
  checks: CheckSpec[]; stage: ProjectStage; sensitive_areas: string[];
  /** The one command that installs the project's packages; absent when none was found. */
  install?: string;
  /** Why the stage fits, in one plain line; absent in a reading from before it was asked for. */
  stage_why?: string;
  /** The id of the built-in team suggested; comes with `stage_why`. */
  preset?: string;
}

export interface ProjectRead {
  state: 'none' | 'waiting' | 'reading' | 'done' | 'failed';
  /** Present only while the state is 'done'. */
  found: ProjectFound | null;
  /** Why the reading has not been picked up yet; present only while the state is 'waiting'. */
  wait?: { code: WordCode; tech: string; plain: string };
  failure: { code: WordCode; tech: string; plain: string } | null;
  /** What every reading of this project has cost together. */
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}
