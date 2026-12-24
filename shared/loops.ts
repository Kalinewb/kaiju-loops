// What the loop addresses answer, with each loop's state and why in both wordings: GET /api/loops has one entry per
// project (its Build loop), GET /api/projects/:project/loops one per loop of a project. Pure types.
import type { Words } from './api.ts';
import type { LoopJob } from './loop-work.ts';
import type { Runs } from './presets.ts';

export type LoopState = 'running' | 'stopping' | 'stopped' | 'setting_up';

export interface LoopEntry {
  project_id: string;
  name: string;
  stage: 'prototype' | 'development' | 'maintained';
  setup_state: 'setting_up' | 'ready';
  /** As stored. A project whose setup is finished and whose loop is still 'setting_up' is ready to start. */
  state: LoopState;
  engineers_max: number;
  /** The name of the machine the project runs on; null when none is chosen. */
  machine: string | null;
  /** The name of the preset the loop started from; null when none. */
  preset?: string | null;
  /** The goal's name as the Loop page offers it, e.g. 'Stay steady'. */
  goal?: string;
  reason: Words & { code: string };
  /** Present only while a running loop is still adding engineers (shared/ramp.ts): why the count is what it is, and when it grows. */
  ramp?: Words & { code: 'ramp_growing' };
  /** Present only for a project that is set up and never started, when the setup was finished before its idea or answers were asked. */
  start_note?: Words & { code: string };
}
export interface LoopsAnswer { loops: LoopEntry[] }

/** When a loop wakes: the same moments a person can have. */
export type LoopWakes = Runs;

export interface LoopPerson { id: string; name: string; template: string; count: number; working: boolean }

/** How much a loop may take. `reserve_pct` is the part of the usage kept for it; the Build loop has none. */
export interface LoopLimits { goal: string; week_share: number; engineers_max: number; reserve_pct: number }

export interface ProjectLoopEntry {
  id: string;
  project_id: string;
  name: string;
  job: LoopJob;
  wakes: LoopWakes;
  /** The number of merges or minutes between wakes; null for every other moment. */
  wakes_arg: number | null;
  state: LoopState;
  limits: LoopLimits;
  people: LoopPerson[];
  /**
   * True while somebody in a loop that looks around only when asked still has to look for the last ask. Every answer of the
   * server has it.
   */
  asked?: boolean;
  reason: Words & { code: string };
}
/** A project's loops, the Build loop first. */
export interface ProjectLoopsAnswer { loops: ProjectLoopEntry[] }
