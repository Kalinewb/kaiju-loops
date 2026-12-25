// The line under "Who is in this loop" (docs/design/screens.md, "Agent assigning"): who is at work now. It only reads what
// is stored; the engineers' figures are Now's own, so the two never differ. While the Build loop runs and planning from the
// goals is held, the last line says why.
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import { goalsHeld } from '../engine/goals-job.ts';
import { boardTasks, figures, say } from './now.ts';

/** The role jobs that take a place, in the order they are listed. 'start' and 'plain' jobs are left out. */
const ROLE_CODES = [['look', 'load_look'], ['lead', 'load_lead'], ['pm', 'load_shaping'], ['split', 'load_split'], ['goals', 'load_goals']] as const;

/**
 * The role and the person a stored payload names, and whether it lists the goals it is about and there are none (a goals job
 * that plans from the plan alone). Empty when it cannot be read.
 */
function namedIn(payload: string): { role?: string; personId?: string; noGoals?: boolean } {
  try {
    const p = JSON.parse(payload) as { role_name?: unknown; person_id?: unknown; goals?: unknown } | null;
    return {
      role: typeof p?.role_name === 'string' ? p.role_name : undefined, personId: typeof p?.person_id === 'string' ? p.person_id : undefined,
      noGoals: Array.isArray(p?.goals) && p.goals.length === 0,
    };
  } catch { return {}; }
}

export function teamLoad(db: DatabaseSync, projectId: string, now: number): Words[] {
  // `now` as the start of the day: finished work of earlier is of no use here.
  const tasks = boardTasks(db, now, projectId);
  const { atWork, engineers, idle } = figures(db, tasks, now, projectId);
  const load: Words[] = atWork || engineers ? [say('load_engineers', { n: atWork, max: engineers })] : [];

  const jobs = (db.prepare("SELECT payload FROM jobs WHERE project_id=? AND kind='role' AND state='leased' ORDER BY created_at, rowid")
    .all(projectId) as { payload: string }[]).map((j) => namedIn(j.payload));
  const name = db.prepare('SELECT name FROM people WHERE id=?');
  let roles = 0;
  for (const [role, code] of ROLE_CODES) {
    for (const job of jobs.filter((j) => j.role === role)) {
      const person = job.personId ? name.get(job.personId) as { name: string } | undefined : undefined;
      load.push(say(code, { who: person?.name, ...(role === 'goals' && job.noGoals ? { from: 'plan' } : {}) }));
      roles++;
    }
  }

  const waiting = tasks.filter((t) => t.stage === 'review' && t.cause_code === 'waiting_review' && !t.assignee_owner).length;
  if (waiting) load.push(say('load_review', { n: waiting }));
  if (!atWork && !roles) load.push(idle);
  // Planning from the goals is new work, so only a running Build loop waits for it.
  const building = db.prepare("SELECT 1 FROM loops WHERE project_id=? AND job='build' AND state='running'").get(projectId);
  const held = building ? goalsHeld(db, projectId, now) : null;
  if (held) load.push(say(held.code, held.params));
  return load;
}
