// The message after Start, Stop or Pause on a loop, on Loops and on a project's page.
import type { LoopEntry } from '../../../shared/loops.ts';

/** Reasons the usual sentence would be untrue for: nothing works, or finishes, however the press went. */
const OWN_REASON = new Set(['loop_sample_still', 'loop_machine_away', 'loop_stopping_away']);

/** `usual`, unless the reply gives such a reason: then the loop's name and the plain reason. */
export const loopSaid = (name: string, reply: Pick<LoopEntry, 'reason'> | undefined, usual: string) =>
  reply && OWN_REASON.has(reply.reason.code) ? `${name}: ${reply.reason.plain}` : usual;
