// GET /api/sample says whether the sample data is there and which projects it is. POST fills it and DELETE takes all of it away again; only the
// owner (or a full token) may do either. Neither writes an undo line: the way back from a fill is DELETE, and the way
// back from a removal is POST.
import type { Context, Hono } from 'hono';
import type { SampleAnswer } from '../../shared/sample.ts';
import { tokenMay } from '../auth.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { SAMPLE_TOPICS } from '../engine/sample-live.ts';
import { readSampleMarker } from '../engine/sample-projects.ts';
import { fillSampleData, removeSampleData, sampleCounts } from '../engine/sample.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/**
 * Refuses a token that may not call the owner-only routes. server/auth.ts names those by path and these are not among
 * them, so the rule is asked about one that is.
 */
function requireOwner(c: Context<Env>): void {
  if (c.get('agent') && !tokenMay(c.get('scope'), c.req.method, '/api/settings')) throw refusal(403, 'sample_owner_only');
}

export function sampleRoutes(app: Hono<Env>, ctx: EngineContext) {
  const changed = () => { for (const topic of SAMPLE_TOPICS) ctx.publish({ topic }); };

  app.get('/api/sample', (c) => {
    const marker = readSampleMarker(ctx.db);
    const answer: SampleAnswer = { present: marker !== null, projects: sampleCounts(ctx.db).projects };
    if (marker) {
      const named = ctx.db.prepare('SELECT id, name FROM projects WHERE id=?');
      answer.list = marker.projects.flatMap((id) => {
        const row = named.get(id) as { id: string; name: string } | undefined;
        return row ? [{ id: row.id, name: row.name }] : [];
      });
    }
    return c.json(answer);
  });

  app.post('/api/sample', (c) => {
    requireOwner(c);
    const { added, ...answer } = fillSampleData(ctx.db, ctx.now());
    if (!added) throw refusal(409, 'sample_present');
    changed();
    return c.json(answer, 201);
  });

  // With no sample data there is nothing to do: the answer counts zero and no screen is told anything.
  app.delete('/api/sample', (c) => {
    requireOwner(c);
    const { counts, removed } = transaction(ctx.db, () => ({ counts: sampleCounts(ctx.db), removed: removeSampleData(ctx.db) }));
    if (removed) changed();
    return c.json(counts);
  });
}
