// GET /api/sample says whether the sample data is there. POST fills it and DELETE takes all of it away again; only the
// owner (or a full token) may do either. Neither writes an undo line: the way back from a fill is DELETE, and the way
// back from a removal is POST.
import type { Context, Hono } from 'hono';
import type { StreamMessage } from '../../shared/api.ts';
import { tokenMay } from '../auth.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { fillSampleData, removeSampleData, sampleCounts, sampleIsPresent } from '../engine/sample.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/** What a fill or a removal changes on the open screens. */
const TOPICS: StreamMessage['topic'][] = ['tasks', 'loops', 'plan', 'questions', 'events', 'machines'];

/**
 * Refuses a token that may not call the owner-only routes. server/auth.ts names those by path and these are not among
 * them, so the rule is asked about one that is.
 */
function requireOwner(c: Context<Env>): void {
  if (c.get('agent') && !tokenMay(c.get('scope'), c.req.method, '/api/settings')) throw refusal(403, 'sample_owner_only');
}

export function sampleRoutes(app: Hono<Env>, ctx: EngineContext) {
  const changed = () => { for (const topic of TOPICS) ctx.publish({ topic }); };

  app.get('/api/sample', (c) => c.json({ present: sampleIsPresent(ctx.db), projects: sampleCounts(ctx.db).projects }));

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
