// Reading the project (docs/ARCHITECTURE.md section 6): where the reading of its code stands, and the owner's press that
// asks a computer to read it. A reading is one role job (server/engine/read-job.ts); nothing else is made or filled in, so
// it has no undo line: taking back the draft project takes its readings too (server/routes/projects.ts). Using the
// sensitive files it found is the owner's own press, with one undo line (server/engine/found-areas.ts).
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { WordCode } from '../../shared/words.ts';
import { transaction } from '../db.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { useFoundAreas } from '../engine/found-areas.ts';
import { makeReadJob, projectRead } from '../engine/read-job.ts';
import type { ReadJobMade } from '../engine/read-job.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/** The reasons asking for a reading is refused. A project that is not there is `refusal_project_gone`. */
export const PROJECT_READ_REFUSAL_CODES = [
  'read_project_ready', 'read_needs_repo', 'read_running', 'read_no_machine', 'read_no_provider',
] as const satisfies readonly WordCode[];

const NOT_MADE: Record<Extract<ReadJobMade, { ok: false }>['why'], (typeof PROJECT_READ_REFUSAL_CODES)[number]> = {
  running: 'read_running', machine: 'read_no_machine', provider: 'read_no_provider',
};

function find(db: DatabaseSync, id: string): { setup_state: string; repo_url: string | null } {
  const p = db.prepare('SELECT setup_state, repo_url FROM projects WHERE id=?').get(id) as { setup_state: string; repo_url: string | null } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p;
}

export function projectReadRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/read', (c) => {
    const id = c.req.param('id');
    find(db, id);
    return c.json(projectRead(db, id));
  });

  // Takes no body.
  app.post('/api/projects/:id/read', (c) => {
    const id = c.req.param('id');
    const view = inTransaction(ctx, (ob) => {
      const p = find(db, id);
      if (p.setup_state !== 'setting_up') throw refusal(409, 'read_project_ready');
      if (!p.repo_url?.trim()) throw refusal(400, 'read_needs_repo');
      const made = makeReadJob(ctx, ob, id);
      if (!made.ok) throw refusal(409, NOT_MADE[made.why]);
      return projectRead(db, id);
    });
    return c.json(view);
  });

  // Takes no body: the paths come from the stored reading, never from the request.
  app.post('/api/projects/:id/read/areas', (c) => {
    const id = c.req.param('id');
    const done = transaction(db, () => {
      find(db, id);
      const paths = projectRead(db, id).found?.sensitive_areas ?? [];
      if (!paths.length) throw refusal(409, 'read_no_areas');
      return useFoundAreas(db, id, paths, { actor: c.get('actor'), via: c.get('via') });
    });
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done);
  });
}
