// A lease that runs out means the machine stopped answering (asleep, offline, crashed). The job and its attempt end as
// `lost`, which does not count against the task, and the task waits as "asleep" with the cause in both wordings.
// A machine with no job holds no lease, so the sweep also shows as asleep any ready or running machine that has sent no
// heartbeat for a whole lease. Its next heartbeat makes it ready again. Sample machines have no one to send one.
// A job whose lease_until is 0 was ended by putting a safety copy back (server/copy-back.ts; nothing else writes 0): it
// ends as lost too, but no computer stopped answering, so none is shown as asleep for it and the history says what happened.
// A lost start talk, read, looks, mock or promises job also tells the open screens to read it again ('loops'), so they show that it failed. A
// lost plain-words job leaves its text as it was, marked 'fallback' (plain-job.ts).
// While the server is off no computer can be heard. So when the sweeper starts, every lease with less than one lease length
// left, one that has already run out included, gets one lease length from the start for its computer to report, say hello
// or send a heartbeat, and no computer is marked asleep for being quiet in that time. A longer lease keeps its own time. A
// lease_until of 0 gets no such time. When that time cannot be written (the database is held, say), the server goes on: each
// turn of the timer tries again and nothing is swept until it has worked, and the time is counted from the moment it did,
// because until then heartbeats may have failed for the same reason.
// A server on a computer that sleeps is not started again when the computer wakes: its timer only fires late, and no computer
// could be heard in between either. So a turn that comes more than three intervals after the one before does what the start
// does, before it sweeps: the same time for the leases, and no computer marked asleep for being quiet in it. A lease_until
// of 0 and a Finish-by date that has come are still ended in that very turn.
// The sweep also ends a fast loop whose Finish-by date has come (finish-by.ts), so the date holds when no computer asks for
// work. It does so after the lost jobs, so a task whose computer went away is back in 'ready' and does not keep its loop
// 'stopping'. claimWork makes the same move, so that no work starts in the seconds before the next sweep.
import type { EngineContext } from './context.ts';
import { applyEvent, inTransaction } from './apply.ts';
import { endLostBatches } from './batch-job.ts';
import { finishDueLoops } from './finish-by.ts';
import { expireJobs } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { finishPlainJob } from './plain-job.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';

/**
 * Marks every job whose lease ran out before `at` as lost and sends its task back to ready, and every machine that has
 * been quiet for a lease as asleep, and ends the loops whose Finish-by date has come by then. Returns the lost jobs. Callable with a fixed
 * clock from tests.
 */
export function expireLeases(ctx: EngineContext, at: number = ctx.now()): JobRow[] {
  return sweep(ctx, at, true);
}

/** `markQuiet` is false while computers may still be quiet only because the server was away. */
function sweep(ctx: EngineContext, at: number, markQuiet: boolean): JobRow[] {
  return inTransaction(ctx, (ob) => {
    const { db } = ctx;
    const lost = expireJobs(db, at);
    for (const job of lost) {
      const role = job.kind === 'role' ? (JSON.parse(job.payload) as { role_name?: string }).role_name : undefined;
      if (role === 'start' || role === 'read' || role === 'looks' || role === 'mock' || role === 'promises') ob.add('loops');
      else if (role === 'plain') finishPlainJob(ctx, ob, job, { error: 'lease lost' });
      const restored = job.lease_until === 0;
      const machine = !restored && job.machine_id ? db.prepare('SELECT id, name, last_seen_at FROM machines WHERE id=?').get(job.machine_id) as { id: string; name: string; last_seen_at: number | null } | undefined : undefined;
      if (machine) {
        db.prepare("UPDATE machines SET state='asleep' WHERE id=? AND state <> 'offline'").run(machine.id);
        ob.add('machines');
      }
      if (job.task_id && job.attempt_id) {
        const lastHeard = machine?.last_seen_at ?? job.lease_until;
        applyEvent(ctx, ob, job.task_id, restored ? { type: 'lease_lost', lease: job.id, restored } : {
          type: 'lease_lost', machine: machine?.id, machineName: machine?.name, since: lastHeard === null ? undefined : timeOfDay(lastHeard), lease: job.id,
        }, job.attempt_id);
      }
    }
    // A whole-suite run whose job was lost has no one to report it: end it as not run so the main line is tested again.
    if (lost.some((j) => j.kind === 'batch')) endLostBatches(ctx, ob);
    const quiet = markQuiet && db.prepare("UPDATE machines SET state='asleep' WHERE state IN ('ready','running') AND last_seen_at < ? AND id NOT LIKE 'sample-%'")
      .run(at - ctx.leaseMs).changes;
    if (quiet) ob.add('machines');
    if (finishDueLoops(db, at).length) ob.add('loops');
    return lost;
  });
}

/**
 * Runs the sweep now and then on a timer, giving the jobs and computers of before the start, or of before a sleep of the
 * server's own computer, their time to be heard (see the top of this file). Nothing it does at the start or later throws:
 * a failure is logged, the timer starts whatever happened, and no sweep runs before that time has been written, which is
 * done once after the start and once after each late turn. The timer never keeps the server running. Returns a function
 * that stops it.
 */
export function startLeaseSweeper(ctx: EngineContext, everyMs = 15_000): () => void {
  let heardBy: number | undefined; // set once the leases of before the start, or of before a sleep, have their time
  let lastTurn: number | undefined; // also a turn that failed: the server was awake then
  const run = () => {
    try {
      const at = ctx.now();
      if (lastTurn !== undefined && at - lastTurn > 3 * everyMs) heardBy = undefined;
      lastTurn = at;
      if (heardBy === undefined) {
        const until = at + ctx.leaseMs;
        ctx.db.prepare("UPDATE jobs SET lease_until=? WHERE state='leased' AND lease_until > 0 AND lease_until < ?").run(until, until);
        heardBy = until;
      }
      sweep(ctx, at, at > heardBy);
    } catch (e) {
      console.error(e);
    }
  };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
