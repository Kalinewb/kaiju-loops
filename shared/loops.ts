// What GET /api/loops answers: one entry per project, with the loop's state and why, in both wordings. Pure types.
import type { Words } from './api.ts';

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
}
export interface LoopsAnswer { loops: LoopEntry[] }
