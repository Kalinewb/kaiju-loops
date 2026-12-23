// Choosing a look (docs/PRODUCT.md "From idea to a working app", step 2): where the example screens stand, the owner's
// press that asks a computer to draw three, and the choice. A drawing is one role job (server/engine/looks-job.ts) and
// starts nothing else, so it has no undo line: taking back the draft project takes it too (server/routes/projects.ts).
// The choice has one undo line.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { MAX_LOOK_NOTE } from '../../shared/looks.ts';
import type { Looks } from '../../shared/looks.ts';
import type { LooksOpinion } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { currentLooksJob, makeLooksJob, projectLooks, readChoice, writeChoice } from '../engine/looks-job.ts';
import type { LooksJobMade } from '../engine/looks-job.ts';
import { LOOKS } from '../engine/roles/looks.ts';
import { hasExactly, isObj } from '../engine/roles/start.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { refuseUndoAfterSetup } from '../engine/setup-undo.ts';

/** The reasons asking for screens, or choosing one, is refused. A project that is not there is `refusal_project_gone`. */
export const PROJECT_LOOKS_REFUSAL_CODES = [
  'looks_project_ready', 'looks_no_summary', 'looks_running', 'looks_no_machine', 'looks_no_provider', 'looks_not_done',
  'looks_bad_request', 'looks_note_long',
] as const satisfies readonly WordCode[];

const NOT_MADE: Record<Extract<LooksJobMade, { ok: false }>['why'], (typeof PROJECT_LOOKS_REFUSAL_CODES)[number]> = {
  summary: 'looks_no_summary', running: 'looks_running', machine: 'looks_no_machine', provider: 'looks_no_provider',
};

/** The owner's words about the screens, which they name by place: 0 is the first. */
interface Said { liked: number[]; disliked: number[]; note: string }

const isPlace = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < LOOKS;
const isPlaces = (v: unknown): v is number[] => Array.isArray(v) && v.every(isPlace) && new Set(v).size === v.length;
const badRequest = () => refusal(400, 'looks_bad_request');

/** The body as `{}` (null here) or `{ opinion }`; anything else is refused. */
function readSaid(body: Record<string, unknown>): Said | null {
  if (!Object.keys(body).length) return null;
  const said = body.opinion;
  if (!hasExactly(body, ['opinion']) || !isObj(said) || !hasExactly(said, ['liked', 'disliked', 'note'])) throw badRequest();
  const { liked, disliked, note } = said;
  if (!isPlaces(liked) || !isPlaces(disliked) || typeof note !== 'string' || liked.some((i) => disliked.includes(i))) throw badRequest();
  const written = note.trim();
  if (written.length > MAX_LOOK_NOTE) throw refusal(400, 'looks_note_long', { max: MAX_LOOK_NOTE });
  return { liked, disliked, note: written };
}

/** Only screens that are there can be talked about. */
function opinionOn(looks: Looks, said: Said): LooksOpinion {
  if (looks.state !== 'done') throw refusal(409, 'looks_not_done');
  const named = (places: number[]) => places.map((i) => ({ name: looks.looks[i].name, line: looks.looks[i].line }));
  return { liked: named(said.liked), disliked: named(said.disliked), note: said.note };
}

function setupState(db: DatabaseSync, id: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** Screens are drawn and chosen only while the project is being set up. */
function stillSettingUp(db: DatabaseSync, id: string): void {
  if (setupState(db, id) !== 'setting_up') throw refusal(409, 'looks_project_ready');
}

// The row is a looks job; its Undo puts back the choice kept in it, and is refused when the job is gone.
registerUndoable('start_look', {
  topic: 'loops',
  read: readChoice,
  write(db, jobId, row) {
    refuseUndoAfterSetup(db, jobId, 'looks_project_ready');
    writeChoice(db, jobId, row!.chosen as number | null);
  },
});

/** Keeps the owner's choice, with one undo line. Choosing what is chosen already writes none. Call in a transaction. */
function choose(db: DatabaseSync, projectId: string, look: number | null, by: { actor: string; via: string }) {
  const view = projectLooks(db, projectId);
  if (view.state !== 'done') throw refusal(409, 'looks_not_done');
  if (view.chosen === look) return { changeId: null, note: words('look_same') };
  const { id } = currentLooksJob(db, projectId)!;
  writeChoice(db, id, look);
  const changeId = record(db, { ...by, table: 'start_look', rowId: id, before: { chosen: view.chosen }, after: { chosen: look } });
  return { changeId, note: look === null ? words('look_cleared') : words('look_chosen', { name: view.looks[look].name }) };
}

export function projectLooksRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/looks', (c) => {
    const id = c.req.param('id');
    setupState(db, id);
    return c.json(projectLooks(db, id));
  });

  app.post('/api/projects/:id/looks', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id); // it may have been finished or removed while the body was on its way
      const said = readSaid(body);
      const made = makeLooksJob(ctx, ob, id, said && opinionOn(projectLooks(db, id), said));
      if (!made.ok) throw refusal(409, NOT_MADE[made.why]);
      return projectLooks(db, id);
    });
    return c.json(view);
  });

  app.post('/api/projects/:id/looks/choose', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const done = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id);
      const { look } = body;
      if (!hasExactly(body, ['look']) || !(look === null || isPlace(look))) throw badRequest();
      const chosen = choose(db, id, look, { actor: c.get('actor'), via: c.get('via') });
      if (chosen.changeId) ob.add('loops');
      return chosen;
    });
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
