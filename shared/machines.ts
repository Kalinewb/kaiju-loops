// What GET /api/machines and POST /api/machines/join-code answer. Pure types. Never a token, a hash or a stored code.
import type { Words } from './api.ts';

export type MachineState = 'ready' | 'running' | 'asleep' | 'offline';

export interface MachineEntry {
  id: string;
  name: string;
  state: MachineState;
  /** The state in both wordings, with its code (machine_<state>). */
  status: Words & { code: string };
  /** The machine's size in plain words, "8 cores, 16 GB"; null when it has not said. */
  detail: string | null;
  /** The names of the projects pinned to this machine, in order. */
  runs: string[];
  lastSeenAt: number | null;
}
export interface MachinesAnswer { machines: MachineEntry[] }

/** The one-time line that adds a machine. The code is shown only here; the server keeps its hash. */
export interface JoinCodeAnswer {
  code: string;
  expiresAt: number;
  /** The line to paste on the new computer. */
  command: string;
  /** What to do with it, in plain words. */
  note: string;
}
