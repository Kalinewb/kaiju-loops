// Trying the mock (docs/PRODUCT.md "From idea to a working app", step 3): where the mock stands, the owner's press that asks
// a computer to make it, and keeping or removing each thing it added that was not asked for. A mock is one role job
// (server/engine/mock-job.ts) and starts nothing else, so making it has no undo line: taking back the draft project takes it
// too (server/routes/projects.ts). What was chosen in earlier mocks of the same round can be changed on the newest one; the
// mock on screen stays as it is, and the next one follows. Each choice has one undo line.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import {
  currentMockJob, makeMockJob, projectMock, readEarlierChoice, readPartChoice, writeEarlierChoice, writePartChoice,
} from '../engine/mock-job.ts';
import type { MockJobMade } from '../engine/mock-job.ts';
import { refuseUndoAfterSetup, setupState, stillSettingUp } from '../engine/setup-state.ts';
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

/** What a choice is made on: a part this mock added, or the entry `earlier` of what was chosen in earlier mocks. */
type Target = { part: string } | { earlier: number };

/** An undo line's row is `<job id>:<part>` or `<job id>:earlier:<n>`. Neither a job id nor a part id holds a ":". */
const rowOf = (jobId: string, target: Target) => `${jobId}:${'part' in target ? target.part : `earlier:${target.earlier}`}`;

function parseRow(rowId: string): { jobId: string; target: Target } {
  const [jobId, name, n] = rowId.split(':') as [string, string, string?];
  return { jobId, target: n === undefined ? { part: name } : { earlier: Number(n) } };
}

const readChoice = (db: DatabaseSync, jobId: string, target: Target) =>
  'part' in target ? readPartChoice(db, jobId, target.part) : readEarlierChoice(db, jobId, target.earlier);

function writeChoice(db: DatabaseSync, jobId: string, target: Target, kept: boolean | null): void {
  if ('part' in target) writePartChoice(db, jobId, target.part, kept);
  else writeEarlierChoice(db, jobId, target.earlier, kept);
}

// Undo puts back the choice on that one thing, and is refused when the mock is gone or a newer one was made.
registerUndoable('start_mock', {
  topic: 'loops',
  read(db, rowId) {
    const { jobId, target } = parseRow(rowId);
    return readChoice(db, jobId, target);
  },
  write(db, rowId, row) {
    const { jobId, target } = parseRow(rowId);
    refuseUndoAfterSetup(db, jobId, 'mock_project_ready');
    writeChoice(db, jobId, target, row!.kept as boolean | null);
  },
});

/** Keeps the owner's choice on one thing, with one undo line. The same choice again writes none. Call in a transaction. */
function choose(db: DatabaseSync, projectId: string, target: Target, kept: boolean | null, by: { actor: string; via: string }) {
  const view = projectMock(db, projectId);
  if (view.state !== 'done') throw refusal(409, 'mock_not_done');
  const found = 'part' in target ? view.added.find((a) => a.part === target.part) : view.earlier?.find((e) => e.n === target.earlier);
  if (!found) throw refusal(404, 'mock_no_part');
  if (found.kept === kept) return { changeId: null, note: words('mock_part_same') };
  const { id } = currentMockJob(db, projectId)!;
  writeChoice(db, id, target, kept);
  const rowId = rowOf(id, target);
  const changeId = record(db, { ...by, table: 'start_mock', rowId, before: { kept: found.kept }, after: { kept } });
  const part = rowId.slice(id.length + 1);
  return { changeId, note: words(kept === null ? 'mock_part_cleared' : kept ? 'mock_part_kept' : 'mock_part_removed', { part }) };
}

/** The thing a body names, or null when it is neither { part, kept } nor { earlier, kept }. */
function targetOf(body: Record<string, unknown>): Target | null {
  const { part, earlier } = body;
  if (hasExactly(body, ['part', 'kept']) && typeof part === 'string') return { part };
  if (hasExactly(body, ['earlier', 'kept']) && typeof earlier === 'number') return { earlier };
  return null;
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
    stillSettingUp(db, id, 'mock_project_ready');
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id, 'mock_project_ready'); // it may have been finished or removed while the body was on its way
      if (!hasExactly(body, [])) throw badRequest();
      const made = makeMockJob(ctx, ob, id);
      if (!made.ok) throw refusal(409, NOT_MADE[made.why]);
      return projectMock(db, id);
    });
    return c.json(view);
  });

  app.post('/api/projects/:id/mock/parts', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id, 'mock_project_ready');
    const body = await jsonObject(c);
    const done = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id, 'mock_project_ready');
      const target = targetOf(body);
      const { kept } = body;
      if (!target || !(kept === null || typeof kept === 'boolean')) throw badRequest();
      const chosen = choose(db, id, target, kept, { actor: c.get('actor'), via: c.get('via') });
      if (chosen.changeId) ob.add('loops');
      return chosen;
    });
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
