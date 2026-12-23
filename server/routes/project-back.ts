// Going back while a project is set up: when drawing the example screens, making the mock or writing the promises again
// waits or has failed, the owner returns to the finished one from before, which is still stored (server/engine/looks-job.ts,
// mock-job.ts and promises-job.ts). Nothing is lost and they can ask again at any time, so there is no undo line.
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { WordCode } from '../../shared/words.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { goBackToLooks, projectLooks } from '../engine/looks-job.ts';
import type { WentBack } from '../engine/looks-job.ts';
import { goBackToMock, projectMock } from '../engine/mock-job.ts';
import { goBackToPromises, projectPromises } from '../engine/promises-job.ts';
import { stillSettingUp } from '../engine/setup-state.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/** One step of setting up: how it goes back, what it shows then, and the codes of its own that refuse going back. */
interface Step {
  goBack(db: DatabaseSync, projectId: string): WentBack;
  view(db: DatabaseSync, projectId: string): object;
  ready: WordCode;
  running: WordCode;
}

export function projectBackRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  // Takes no body.
  const back = (step: Step) => (c: Context<Env>) => {
    const id = c.req.param('id')!;
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id, step.ready);
      const went = step.goBack(db, id);
      if (went !== 'back') throw refusal(409, went === 'running' ? step.running : 'setup_nothing_before');
      ob.add('loops');
      return step.view(db, id);
    });
    return c.json(view);
  };

  app.post('/api/projects/:id/looks/back', back({ goBack: goBackToLooks, view: projectLooks, ready: 'looks_project_ready', running: 'looks_running' }));
  app.post('/api/projects/:id/mock/back', back({ goBack: goBackToMock, view: projectMock, ready: 'mock_project_ready', running: 'mock_running' }));
  app.post('/api/projects/:id/promises/back', back({ goBack: goBackToPromises, view: projectPromises, ready: 'promises_project_ready', running: 'promises_running' }));
}
