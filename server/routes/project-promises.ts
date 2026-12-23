// Checking the promises (docs/PRODUCT.md "From idea to a working app", step 4): where the list stands, the owner's press that
// asks a computer to write it, and adding, changing or removing a line of it. Writing is one role job
// (server/engine/promises-job.ts) and starts nothing else, so it has no undo line: taking back the draft project takes it
// too (server/routes/projects.ts). Each change of a line has one undo line, whose row is that line alone.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { PromiseLine } from '../../shared/promise-list.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext, Outbox } from '../engine/context.ts';
import { MAX_LINES, MAX_LINE_TEXT, finishedList, linesOf, makePromisesJob, nextPlace, projectPromises, sameText, writeLine } from '../engine/promises-job.ts';
import type { PromisesJobMade, StoredLine } from '../engine/promises-job.ts';
import { refuseUndoAfterSetup } from '../engine/setup-undo.ts';
import { hasExactly } from '../engine/roles/start.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/**
 * The reasons asking for the list, or changing a line of it, is refused. A project that is not there is
 * `refusal_project_gone`. The two `promises_undo_` ones refuse an Undo that would break a rule of the list.
 */
export const PROJECT_PROMISES_REFUSAL_CODES = [
  'promises_project_ready', 'promises_no_mock', 'promises_undecided', 'promises_running', 'promises_no_machine', 'promises_no_provider',
  'promises_not_done', 'promises_no_line', 'promises_text_empty', 'promises_text_long', 'promises_text_lines', 'promises_text_repeated',
  'promises_many', 'promises_many_left_out', 'promises_bad_request', 'promises_undo_repeated', 'promises_undo_full',
] as const satisfies readonly WordCode[];

const NOT_MADE: Record<Extract<PromisesJobMade, { ok: false }>['why'], (typeof PROJECT_PROMISES_REFUSAL_CODES)[number]> = {
  mock: 'promises_no_mock', undecided: 'promises_undecided', running: 'promises_running', machine: 'promises_no_machine', provider: 'promises_no_provider',
};

const badRequest = () => refusal(400, 'promises_bad_request');

function setupState(db: DatabaseSync, id: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** The list is written and changed only while the project is being set up. */
function stillSettingUp(db: DatabaseSync, id: string): void {
  if (setupState(db, id) !== 'setting_up') throw refusal(409, 'promises_project_ready');
}

/** A sentence the owner typed, without the spaces around it. It is kept and sent as data, never read as markup. */
function typed(text: string): string {
  const line = text.trim();
  if (!line) throw refusal(400, 'promises_text_empty');
  if (/[\p{Cc}\u2028\u2029]/u.test(line)) throw refusal(400, 'promises_text_lines');
  if (line.length > MAX_LINE_TEXT) throw refusal(400, 'promises_text_long', { max: MAX_LINE_TEXT });
  return line;
}

const repeats = (lines: StoredLine[], text: string, but: string) => lines.some((l) => l.id !== but && sameText(l.text, text));
const full = (lines: StoredLine[], kind: PromiseLine['kind']) => lines.filter((l) => l.kind === kind).length >= MAX_LINES[kind];

/** An undo line's row is one line of one list: `<job id>:<line id>`. Neither holds a ":". */
const rowParts = (rowId: string) => rowId.split(':') as [string, string];

/** The line with its place, as an undo line records it; `line` is null while the list does not hold it. */
const rowOf = (line: StoredLine | undefined): Row => {
  if (!line) return { line: null };
  const { id: _id, ...rest } = line;
  return { line: rest };
};

// Undo puts back that one line, and is refused when the list is gone or a newer one was asked for, or when the line would
// repeat another or no longer fits.
registerUndoable('start_promise', {
  topic: 'loops',
  read(db, rowId) {
    const [jobId, lineId] = rowParts(rowId);
    const lines = linesOf(db, jobId);
    return lines && rowOf(lines.find((l) => l.id === lineId));
  },
  write(db, rowId, row) {
    const [jobId, lineId] = rowParts(rowId);
    refuseUndoAfterSetup(db, jobId, 'promises_project_ready');
    const line = row!.line as Omit<StoredLine, 'id'> | null;
    if (line) {
      const lines = linesOf(db, jobId)!;
      if (repeats(lines, line.text, lineId)) throw refusal(409, 'promises_undo_repeated');
      if (!lines.some((l) => l.id === lineId) && full(lines, line.kind)) throw refusal(409, 'promises_undo_full');
    }
    writeLine(db, jobId, lineId, line);
  },
});

type By = { actor: string; via: string };
interface Changed { changeId: string | null; note: ReturnType<typeof words> }

function listOf(db: DatabaseSync, projectId: string) {
  const list = finishedList(db, projectId);
  if (!list) throw refusal(409, 'promises_not_done');
  return list;
}

function lineOf(db: DatabaseSync, projectId: string, lineId: string) {
  const { jobId, lines } = listOf(db, projectId);
  const line = lines.find((l) => l.id === lineId);
  if (!line) throw refusal(404, 'promises_no_line');
  return { jobId, lines, line };
}

/** Writes one line, or takes it out, with its undo line. Call in a transaction. */
function put(db: DatabaseSync, by: By, jobId: string, lineId: string, before: StoredLine | undefined, after: StoredLine | null): string {
  const row = rowOf(after ?? undefined);
  writeLine(db, jobId, lineId, row.line as Omit<StoredLine, 'id'> | null);
  return record(db, { ...by, table: 'start_promise', rowId: `${jobId}:${lineId}`, before: rowOf(before), after: row });
}

export function projectPromisesRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/promises', (c) => {
    const id = c.req.param('id');
    setupState(db, id);
    return c.json(projectPromises(db, id));
  });

  app.post('/api/projects/:id/promises', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id); // it may have been finished or removed while the body was on its way
      if (!hasExactly(body, [])) throw badRequest();
      const made = makePromisesJob(ctx, ob, id);
      if (!made.ok) throw refusal(409, NOT_MADE[made.why]);
      return projectPromises(db, id);
    });
    return c.json(view);
  });

  /** One change of a line, judged inside its transaction. The screens are told only when something changed. */
  const change = (work: () => Changed) => (ob: Outbox): Changed => {
    const done = work();
    if (done.changeId) ob.add('loops');
    return done;
  };

  app.post('/api/projects/:id/promises/lines', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const done = inTransaction(ctx, change(() => {
      stillSettingUp(db, id);
      const { text } = body;
      const kind = body.kind as PromiseLine['kind'];
      if (!hasExactly(body, ['kind', 'text']) || (kind !== 'promise' && kind !== 'not_included') || typeof text !== 'string') throw badRequest();
      const sentence = typed(text);
      const { jobId, lines } = listOf(db, id);
      if (repeats(lines, sentence, '')) throw refusal(409, 'promises_text_repeated');
      if (full(lines, kind)) throw refusal(409, kind === 'promise' ? 'promises_many' : 'promises_many_left_out', { max: MAX_LINES[kind] });
      const line: StoredLine = { id: randomUUID(), kind, text: sentence, by: 'owner', place: nextPlace(db, jobId) };
      const changeId = put(db, { actor: c.get('actor'), via: c.get('via') }, jobId, line.id, undefined, line);
      return { changeId, note: words('promises_line_added') };
    }));
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });

  app.patch('/api/projects/:id/promises/lines/:line', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const done = inTransaction(ctx, change(() => {
      stillSettingUp(db, id);
      const { text } = body;
      if (!hasExactly(body, ['text']) || typeof text !== 'string') throw badRequest();
      const sentence = typed(text);
      const { jobId, lines, line } = lineOf(db, id, c.req.param('line'));
      if (line.text === sentence) return { changeId: null, note: words('promises_line_same') };
      if (repeats(lines, sentence, line.id)) throw refusal(409, 'promises_text_repeated');
      const changeId = put(db, { actor: c.get('actor'), via: c.get('via') }, jobId, line.id, line, { ...line, text: sentence, by: 'owner' });
      return { changeId, note: words('promises_line_changed') };
    }));
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });

  // Takes no body.
  app.delete('/api/projects/:id/promises/lines/:line', (c) => {
    const id = c.req.param('id');
    const done = inTransaction(ctx, change(() => {
      stillSettingUp(db, id);
      const { jobId, line } = lineOf(db, id, c.req.param('line'));
      const changeId = put(db, { actor: c.get('actor'), via: c.get('via') }, jobId, line.id, line, null);
      return { changeId, note: words('promises_line_removed') };
    }));
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
