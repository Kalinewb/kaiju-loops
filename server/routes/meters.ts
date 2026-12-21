// GET /api/meters: the "Week 66%" and "5-hour 42%" meters of the top bar. Reads only: nothing is written or sent on the stream.
// Each provider's newest sample of a window counts; the highest figure among providers is answered. A sample whose window
// has ended (resets_at known and not after now) is old and left out. No figure is invented: no usable sample answers null.
import type { Hono } from 'hono';
import type { Meter, MetersAnswer } from '../../shared/meters.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';

export function meterRoutes(app: Hono<Env>, ctx: EngineContext) {
  const newest = (window: 'week' | 'five_hour', now: number): Meter | null => {
    const rows = ctx.db.prepare(`SELECT s.used_pct, s.resets_at FROM limit_samples s WHERE s."window" = ?1
      AND s.rowid = (SELECT x.rowid FROM limit_samples x WHERE x.provider_id = s.provider_id AND x."window" = ?1
        ORDER BY x.at DESC, x.rowid DESC LIMIT 1)`).all(window) as { used_pct: number; resets_at: number | null }[];
    let best: Meter | null = null;
    for (const r of rows) {
      if (r.resets_at !== null && r.resets_at <= now) continue;
      if (best === null || r.used_pct > best.usedPct) best = { usedPct: r.used_pct, resetsAt: r.resets_at };
    }
    return best;
  };

  app.get('/api/meters', (c) => {
    const now = ctx.now();
    const answer: MetersAnswer = { week: newest('week', now), fiveHour: newest('five_hour', now) };
    return c.json(answer);
  });
}
