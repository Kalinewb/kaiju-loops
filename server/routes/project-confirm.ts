// Confirming the plan (docs/PRODUCT.md "From idea to a working app", step 5): the screens of the mock, the parts the owner
// kept and the promises become plan items, with one undo line (server/engine/plan-items.ts). It is still the dry run: no
// job, loop, task or repository is made. What was added is remembered in the newest promises job as `confirmed`; all the
// promises jobs of the project are read for it, so writing the list again forgets nothing. An item is there while the plan
// item it became exists, whatever that says now: Undo takes it out, and a reworded or dropped one is not added twice.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { ConfirmState } from '../../shared/confirm.ts';
import type { AskedBy, PlanItemKind } from '../../shared/plan.ts';
import type { PromiseState } from '../../shared/promise-list.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { currentMockJob, projectMock } from '../engine/mock-job.ts';
import { addPlanItems } from '../engine/plan-items.ts';
import { finishedList, projectPromises, PROMISES_JOBS } from '../engine/promises-job.ts';
import { hasExactly } from '../engine/roles/start.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/**
 * The reasons confirming is refused, besides a plan that would be too full (`plan_items_full`) and a project that is not
 * there (`refusal_project_gone`).
 */
export const PROJECT_CONFIRM_REFUSAL_CODES = [
  'confirm_project_ready', 'confirm_no_promises', 'confirm_outdated', 'confirm_bad_request',
] as const satisfies readonly WordCode[];

/** One thing the plan should hold. */
interface Planned { kind: PlanItemKind; text: string; asked_by: AskedBy }

/** The same kind and text is the same item; spaces and capitals make no difference, as within the list of promises. */
const keyOf = ({ kind, text }: { kind: string; text: string }) => `${kind}\n${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;

/**
 * The added parts the owner has kept. A mock made again draws the parts kept before without listing them as added
 * (server/engine/roles/mock.ts), so those come from what its job was told to keep. A part removed since is left out.
 */
function keptParts(db: DatabaseSync, projectId: string): string[] {
  const job = currentMockJob(db, projectId);
  const kept = new Set(job ? (JSON.parse(job.payload) as { kept: string[] }).kept : []);
  for (const added of projectMock(db, projectId).added) {
    if (added.kept === true) kept.add(added.text);
    if (added.kept === false) kept.delete(added.text);
  }
  return [...kept];
}

/** What the plan should hold, in its order, each once. */
function planned(db: DatabaseSync, projectId: string, promises: PromiseState): Planned[] {
  const all: Planned[] = [
    ...projectMock(db, projectId).screens.map((s): Planned => ({ kind: 'part', text: s.title, asked_by: 'owner' })),
    ...keptParts(db, projectId).map((text): Planned => ({ kind: 'part', text, asked_by: 'ai' })),
    ...(['promise', 'not_included'] as const).flatMap((kind) =>
      promises.lines.filter((l) => l.kind === kind).map((l): Planned => ({ kind, text: l.text, asked_by: l.by }))),
  ];
  const once = new Map<string, Planned>();
  for (const item of all) {
    const text = item.text.replace(/\s+/g, ' ').trim(); // as the plan stores it
    if (!once.has(keyOf(item))) once.set(keyOf(item), { ...item, text });
  }
  return [...once.values()];
}

/** The keys of what an earlier confirmation added and the plan still holds, in any state and with any text. */
function inPlan(db: DatabaseSync, projectId: string): Set<string> {
  const rows = db.prepare(`SELECT json_extract(c.value,'$.kind') AS kind, json_extract(c.value,'$.text') AS text
    FROM (SELECT payload FROM jobs WHERE project_id=? AND ${PROMISES_JOBS}) AS j, json_each(j.payload,'$.confirmed') AS c
    WHERE json_extract(c.value,'$.id') IN (SELECT id FROM plan_items WHERE project_id=?)`).all(projectId, projectId) as { kind: string; text: string }[];
  return new Set(rows.map(keyOf));
}

/** Keeps what was added with the list it was confirmed from. Call in a transaction. */
function remember(db: DatabaseSync, jobId: string, added: { kind: PlanItemKind; text: string; id: string }[]): void {
  const { had } = db.prepare("SELECT json_extract(payload,'$.confirmed') AS had FROM jobs WHERE id=?").get(jobId) as { had: string | null };
  const all = [...(had ? JSON.parse(had) as unknown[] : []), ...added];
  db.prepare("UPDATE jobs SET payload=json_set(payload,'$.confirmed',json(?)) WHERE id=?").run(JSON.stringify(all), jobId);
}

function setupState(db: DatabaseSync, id: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** The plan is confirmed only while the project is being set up. */
function stillSettingUp(db: DatabaseSync, id: string): void {
  if (setupState(db, id) !== 'setting_up') throw refusal(409, 'confirm_project_ready');
}

function confirmState(db: DatabaseSync, id: string): ConfirmState {
  const settingUp = setupState(db, id) === 'setting_up';
  const usage = words('confirm_usage_unknown');
  const promises = projectPromises(db, id);
  if (promises.state !== 'done' || promises.outdated) return { can_confirm: false, state: 'not_ready', items: [], missing: 0, usage };
  const there = inPlan(db, id);
  const items = planned(db, id, promises).map((item) => ({ ...item, there: there.has(keyOf(item)) }));
  const missing = items.filter((i) => !i.there).length;
  return { can_confirm: settingUp && missing > 0, state: missing ? 'ready' : 'confirmed', items, missing, usage };
}

export function projectConfirmRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/confirm', (c) => c.json(confirmState(db, c.req.param('id'))));

  app.post('/api/projects/:id/confirm', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const done = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id); // it may have been finished or removed while the body was on its way
      if (!hasExactly(body, [])) throw refusal(400, 'confirm_bad_request');
      const { state, outdated } = projectPromises(db, id);
      if (state !== 'done') throw refusal(409, 'confirm_no_promises');
      if (outdated) throw refusal(409, 'confirm_outdated');
      const missing = confirmState(db, id).items.filter((i) => !i.there);
      if (!missing.length) return { changeId: null, note: words('confirm_nothing') };
      // The screens are told once the whole change is in, not by the adding in the middle of it.
      const { ids, changeId } = addPlanItems({ db, now: ctx.now, publish: () => {} }, id,
        missing.map((i) => ({ kind: i.kind, text: i.text, askedBy: i.asked_by, slice: i.kind === 'part' ? 1 : null })),
        { actor: c.get('actor'), via: c.get('via') });
      remember(db, finishedList(db, id)!.jobId, missing.map(({ kind, text }, n) => ({ kind, text, id: ids[n]! })));
      ob.add('plan');
      ob.add('loops');
      return { changeId, note: words('confirm_added', { n: missing.length }) };
    });
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
