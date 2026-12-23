// Trying the mock (docs/PRODUCT.md "From idea to a working app", step 3): where the mock stands, the owner's press that asks
// a computer to make it, and keeping or removing each thing it added that was not asked for. A mock is one role job
// (server/engine/mock-job.ts) and starts nothing else, so making it has no undo line: taking back the draft project takes it
// too (server/routes/projects.ts). Each choice has one undo line.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { currentMockJob, makeMockJob, projectMock, readPartChoice, writePartChoice } from '../engine/mock-job.ts';
import type { MockJobMade } from '../engine/mock-job.ts';
import { refuseUndoAfterSetup } from '../engine/setup-undo.ts';
import { hasExactly } from '../engine/roles/start.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/** The reasons asking for a mock, or choosing on a part of it, is refused. A project that is not there is `refusal_project_gone`. */
export const PROJECT_MOCK_REFUSAL_CODES = [
  'mock_project_ready', 'mock_no_look', 'mock_running', 'mock_no_machine', 'mock_no_provider', 'mock_not_done',
  'mock_no_part', 'mock_bad_request',
] as const satisfies readonly WordCode[];

const NOT_MADE: Record<Extract<MockJobMade, { ok: false }>['why'], (typeof PROJECT_MOCK_REFUSAL_CODES)[number]> = {
  look: 'mock_no_look', running: 'mock_running', machine: 'mock_no_machine', provider: 'mock_no_provider',
};

const badRequest = () => refusal(400, 'mock_bad_request');

function setupState(db: DatabaseSync, id: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** A mock is made and chosen on only while the project is being set up. */
function stillSettingUp(db: DatabaseSync, id: string): void {
  if (setupState(db, id) !== 'setting_up') throw refusal(409, 'mock_project_ready');
}

/** An undo line's row is one part of one mock job: `<job id>:<part>`. Neither holds a ":". */
const rowParts = (rowId: string) => rowId.split(':') as [string, string];

// Undo puts back the choice on that part, and is refused when the mock is gone or a newer one was made.
registerUndoable('start_mock', {
  topic: 'loops',
  read: (db, rowId) => readPartChoice(db, ...rowParts(rowId)),
  write(db, rowId, row) {
    refuseUndoAfterSetup(db, rowParts(rowId)[0], 'mock_project_ready');
    writePartChoice(db, ...rowParts(rowId), row!.kept as boolean | null);
  },
});

/** Keeps the owner's choice on one part, with one undo line. The same choice again writes none. Call in a transaction. */
function choose(db: DatabaseSync, projectId: string, part: string, kept: boolean | null, by: { actor: string; via: string }) {
  const view = projectMock(db, projectId);
  if (view.state !== 'done') throw refusal(409, 'mock_not_done');
  const added = view.added.find((a) => a.part === part);
  if (!added) throw refusal(404, 'mock_no_part');
  if (added.kept === kept) return { changeId: null, note: words('mock_part_same') };
  const { id } = currentMockJob(db, projectId)!;
  writePartChoice(db, id, part, kept);
  const changeId = record(db, { ...by, table: 'start_mock', rowId: `${id}:${part}`, before: { kept: added.kept }, after: { kept } });
  return { changeId, note: words(kept === null ? 'mock_part_cleared' : kept ? 'mock_part_kept' : 'mock_part_removed', { part }) };
}

export function projectMockRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/mock', (c) => {
    const id = c.req.param('id');
    setupState(db, id);
    return c.json(projectMock(db, id));
  });

  app.post('/api/projects/:id/mock', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id); // it may have been finished or removed while the body was on its way
      if (!hasExactly(body, [])) throw badRequest();
      const made = makeMockJob(ctx, ob, id);
      if (!made.ok) throw refusal(409, NOT_MADE[made.why]);
      return projectMock(db, id);
    });
    return c.json(view);
  });

  app.post('/api/projects/:id/mock/parts', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const done = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id);
      const { part, kept } = body;
      if (!hasExactly(body, ['part', 'kept']) || typeof part !== 'string' || !(kept === null || typeof kept === 'boolean')) throw badRequest();
      const chosen = choose(db, id, part, kept, { actor: c.get('actor'), via: c.get('via') });
      if (chosen.changeId) ob.add('loops');
      return chosen;
    });
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
