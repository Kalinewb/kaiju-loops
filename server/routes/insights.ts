// GET /api/insights (docs/ARCHITECTURE.md section 6): the figures of the Insights charts for any project and time range.
// Reads only: nothing is written and nothing is sent on the stream. The figures come from server/insights.ts.
import type { Hono } from 'hono';
import type { InsightsAnswer } from '../../shared/insights.ts';
import { SETUP } from '../../shared/setup-schema.ts';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../insights.ts';
import type { InsightsRange } from '../insights.ts';
import type { EngineContext } from '../engine/context.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';

const WEEK = 7 * 86_400_000;

/** Each job a person can have, with its plain label, from the person form's "Start from" choices. */
function jobNames(): Record<string, string> {
  const field = SETUP.person.fields.find((f) => f.key === 'template');
  return Object.fromEntries((field?.options ?? []).map((o) => [String(o.value), o.label]));
}

export function insightsRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/insights', (c) => {
    const { db } = ctx;
    const until = ctx.now();
    const rawSince = c.req.query('since');
    let since = until - WEEK;
    if (rawSince !== undefined) {
      since = /^-?\d+$/.test(rawSince) ? Number(rawSince) : NaN;
      if (!Number.isSafeInteger(since) || since > until) throw refusal(400, 'insights_bad_since');
    }

    const rawProject = c.req.query('project');
    const range: InsightsRange = { since, until };
    if (rawProject !== undefined && rawProject !== '' && rawProject !== 'all') {
      const row = (db.prepare('SELECT id FROM projects WHERE id = ?1').get(rawProject)
        ?? db.prepare('SELECT id FROM projects WHERE key = ?1').get(rawProject)) as { id: string } | undefined;
      if (!row) throw refusal(404, 'insights_project_gone');
      range.projectId = row.id;
    }

    const timeZone = c.req.query('tz') || 'UTC';
    try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { throw refusal(400, 'insights_bad_zone'); }
    const asleep = c.req.query('asleep') === '1';

    const answer: InsightsAnswer = {
      since, until, asleep,
      data: {
        merged: mergedPerProject(db, range),
        share: attemptsMergedShare(db, range),
        cost: costPerMergedTask(db, range),
        unmerged: spendOnUnmergedWork(db, range),
        time: timeByPhase(db, range, { asleep }),
        perDay: mergedPerDay(db, range, { timeZone }),
        failures: failureReasons(db, range),
        spend: spendByTemplate(db, range),
      },
      jobNames: jobNames(),
    };
    return c.json(answer);
  });
}
