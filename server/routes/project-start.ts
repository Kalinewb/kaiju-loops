// The start talk routes (docs/PRODUCT.md "Starting a project" and "Dry run"): read where the talk stands, and send the
// idea, the answers to the open questions or a change of an earlier answer, ask a failed round again, or take back a round
// that still waits. A round is one question job (server/engine/start-job.ts) and nothing else is made, so a round has no
// undo line: taking back the draft project takes the talk too (server/routes/projects.ts). Using the summary fills in the
// project and makes its first steps goals, with one undo line. A first step an earlier use made and the new summary no
// longer has is taken off Plan in the same line, as long as nobody has touched it. A step whose goal an earlier use made and
// the owner has finished or dropped since is not added again, and neither is one whose goal is still open and renamed: that
// goal stands for the step, under the owner's title, unless the new title is itself a step of the summary.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Hono } from 'hono';
import { DECIDE_FOR_ME } from '../../shared/start-talk.ts';
import type { Answered, SentAnswer } from '../../shared/start-talk.ts';
import { DRAFT_NAME } from '../../shared/setup-schema.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record, registerUndoable, standingLines } from '../changes.ts';
import type { Row } from '../changes.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { MAX_ANSWER, MAX_IDEA, hasExactly, isObj } from '../engine/roles/start.ts';
import { setupState, stillSettingUp } from '../engine/setup-state.ts';
import { makeStartJob, START_JOBS, startTalk } from '../engine/start-job.ts';
import { readGoal, writeGoal } from './plan.ts';
import type { StartTalk, StartTalkInput } from '../engine/start-job.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

/** The reasons a message of the start talk is refused. A project that is not there is `refusal_project_gone`. */
export const PROJECT_START_REFUSAL_CODES = [
  'start_talk_project_ready', 'start_talk_running', 'start_talk_no_question', 'start_talk_no_retry', 'start_talk_bad_request',
  'start_talk_idea_empty', 'start_talk_idea_long', 'start_talk_answer_count', 'start_talk_answer_empty', 'start_talk_answer_long',
  'start_talk_no_machine', 'start_talk_no_provider',
] as const satisfies readonly WordCode[];

/** The reasons using the summary is refused, besides a project that is gone or already set up. */
export const START_USE_REFUSAL_CODES = ['start_talk_no_summary'] as const satisfies readonly WordCode[];

type Change = { question: string; answer: SentAnswer };
type Sent = { idea: string } | { answers: SentAnswer[] } | { change: Change } | { again: true } | { stop: true };

/** Typed text, or exactly `{ decide: true }`. */
function isAnswer(a: unknown): a is SentAnswer {
  if (typeof a === 'string') return true;
  return typeof a === 'object' && a !== null && Object.keys(a).length === 1 && (a as { decide?: unknown }).decide === true;
}

/** An answered question by its exact text, and its new answer; nothing else. */
function isChange(c: unknown): c is Change {
  return isObj(c) && hasExactly(c, ['question', 'answer']) && typeof c.question === 'string' && isAnswer(c.answer);
}

/** The body as exactly one of the five messages; anything else is refused. */
function read(body: Record<string, unknown>): Sent {
  const keys = Object.keys(body);
  const { idea, answers, change, again, stop } = body;
  if (keys.length === 1) {
    if (typeof idea === 'string') return { idea };
    if (Array.isArray(answers) && answers.every(isAnswer)) return { answers };
    if (isChange(change)) return { change };
    if (again === true) return { again };
    if (stop === true) return { stop };
  }
  throw refusal(400, 'start_talk_bad_request');
}

/** One answer as it is stored. Spaces around what was typed are left out. */
function readAnswer(question: string, given: SentAnswer): Answered {
  if (typeof given !== 'string') return { question, answer: DECIDE_FOR_ME, decide: true };
  const answer = given.trim();
  if (!answer) throw refusal(400, 'start_talk_answer_empty');
  if (answer.length > MAX_ANSWER) throw refusal(400, 'start_talk_answer_long', { max: MAX_ANSWER });
  return { question, answer };
}

/** What the next round is asked, given where the talk stands. */
function nextRound(sent: Exclude<Sent, { stop: true }>, talk: StartTalk): StartTalkInput {
  if (talk.state === 'waiting' || talk.state === 'thinking') throw refusal(409, 'start_talk_running');
  if ('again' in sent) {
    if (talk.state !== 'failed') throw refusal(409, 'start_talk_no_retry');
    return { idea: talk.idea, answered: talk.answered };
  }
  if ('idea' in sent) {
    const idea = sent.idea.trim();
    if (!idea) throw refusal(400, 'start_talk_idea_empty');
    if (idea.length > MAX_IDEA) throw refusal(400, 'start_talk_idea_long', { max: MAX_IDEA });
    return { idea, answered: [] };
  }
  if ('change' in sent) {
    const { question, answer } = sent.change;
    if (!talk.answered.some((a) => a.question === question)) throw refusal(409, 'start_talk_not_answered');
    const changed = readAnswer(question, answer);
    return { idea: talk.idea, answered: talk.answered.map((a) => (a.question === question ? changed : a)) };
  }
  if (talk.state !== 'questions') throw refusal(409, 'start_talk_no_question');
  if (sent.answers.length !== talk.questions.length) throw refusal(400, 'start_talk_answer_count');
  const answered = talk.questions.map((question, i) => readAnswer(question, sent.answers[i]!));
  return { idea: talk.idea, answered: [...talk.answered, ...answered] };
}

/** Takes back the newest round while no computer has taken it. It never ran, so its job just goes. Call in a transaction. */
function takeBack(db: DatabaseSync, projectId: string): void {
  const gone = db.prepare(`DELETE FROM jobs WHERE state='queued'
    AND id = (SELECT id FROM jobs WHERE project_id=? AND ${START_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1)`).run(projectId);
  if (!gone.changes) throw refusal(409, 'start_talk_not_waiting');
}

// ---------- using the summary, and its Undo ----------

/** What one use changes: the project's name and stage, and each goal it made or took off (null while that goal is not there). */
type Used = Row & { name: string; stage: string; goals: Record<string, Row | null> };

/** Reads the same goals as the recorded row holds. A goal renamed since then makes Undo refuse. */
function readUse(db: DatabaseSync, projectId: string, recorded?: Row | null): Used | null {
  const p = db.prepare('SELECT name, stage FROM projects WHERE id=?').get(projectId) as { name: string; stage: string } | undefined;
  if (!p) return null;
  const ids = Object.keys((recorded as Used).goals);
  return { name: p.name, stage: p.stage, goals: Object.fromEntries(ids.map((id) => [id, readGoal(db, id)])) };
}

/** The goals are written in the recorded order, so bringing them back keeps the order of the summary. */
function writeUse(db: DatabaseSync, projectId: string, row: Row | null): void {
  const { name, stage, goals } = row as Used;
  for (const [id, goal] of Object.entries(goals)) writeGoal(db, id, goal);
  db.prepare('UPDATE projects SET name=?, stage=? WHERE id=?').run(name, stage, projectId);
}

registerUndoable('start_use', { topic: 'loops', read: readUse, write: writeUse });

/**
 * Each goal a standing use made or took off, as the newest standing line that holds it left it (null while it was not
 * there), so a goal the owner opened again after a use took it off stays. A goal's place in the list is not part of its row.
 */
function leftByUses(db: DatabaseSync, projectId: string): Record<string, Row | null> {
  const left: Record<string, Row | null> = {};
  for (const line of standingLines(db, 'start_use', projectId)) {
    for (const [id, goal] of Object.entries((JSON.parse(line.after!) as Used).goals)) left[id] ??= goal;
  }
  return left;
}

/**
 * The goals an earlier use made that are no longer among the steps and that nobody has touched: still open, not renamed,
 * without recorded progress and with no task. */
function outdatedGoals(db: DatabaseSync, left: Record<string, Row | null>, steps: Set<string>): Record<string, Row> {
  const served = db.prepare('SELECT 1 FROM tasks WHERE goal_id=?');
  const out: Record<string, Row> = {};
  for (const [id, goal] of Object.entries(left)) {
    if (!goal || goal.state !== 'open' || steps.has(goal.title as string)) continue;
    if (isDeepStrictEqual(readGoal(db, id), goal) && !served.get(id)) out[id] = goal;
  }
  return out;
}

/**
 * The goals a use left open that are there now: each with the title the use gave and the goal as it reads today. A goal
 * that a use took off Plan, or that is gone, is not among them.
 */
function leftOpen(db: DatabaseSync, left: Record<string, Row | null>): { title: string; now: Row }[] {
  return Object.entries(left).flatMap(([id, goal]) => {
    const now = goal?.state === 'open' ? readGoal(db, id) : null;
    return now ? [{ title: goal!.title as string, now }] : [];
  });
}

/**
 * The titles of goals that the owner has renamed and kept open. A goal stands for one step only, so one whose new title is
 * itself a step does not count for its old one.
 */
function renamedSteps(open: ReturnType<typeof leftOpen>, steps: Set<string>): Set<string> {
  return new Set(open.filter(({ title, now }) => now.state === 'open' && now.title !== title && !steps.has(now.title as string)).map((g) => g.title));
}

/** The titles of goals the owner has finished or dropped since. The title a use gave counts, also for a renamed goal. */
function closedSteps(open: ReturnType<typeof leftOpen>): Set<string> {
  return new Set(open.filter(({ now }) => now.state !== 'open').map((g) => g.title));
}

/** Fills the project in from the talk's summary. Call in a transaction. Makes no task, idea or job. */
function useSummary(db: DatabaseSync, projectId: string, by: { actor: string; via: string }, now: number) {
  stillSettingUp(db, projectId, 'start_talk_project_ready');
  const { state, summary } = startTalk(db, projectId);
  if (state !== 'summary' || !summary) throw refusal(409, 'start_talk_no_summary');
  const old = db.prepare('SELECT name, stage FROM projects WHERE id=?').get(projectId) as { name: string; stage: string };
  const name = old.name === DRAFT_NAME ? summary.name : old.name;
  const has = db.prepare("SELECT 1 FROM goals WHERE project_id=? AND state='open' AND title=?");
  const steps = new Set(summary.first_steps.map((step) => step.replace(/\s+/g, ' ')));
  const left = leftByUses(db, projectId);
  const open = leftOpen(db, left);
  const renamed = renamedSteps(open, steps);
  const done = closedSteps(open);
  let closed = 0;
  const made: Record<string, Row> = {};
  for (const title of steps) {
    if (has.get(projectId, title) || renamed.has(title)) continue; // it has an open goal, so it is not a closed step
    if (done.has(title)) {
      closed++;
      continue;
    }
    const id = randomUUID();
    writeGoal(db, id, {
      project_id: projectId, title, state: 'open', progress_code: null, progress_tech: null, progress_plain: null, progress_plain_by: null, created_at: now,
    });
    made[id] = readGoal(db, id)!;
  }
  const ids = Object.keys(made);
  const outdated = outdatedGoals(db, left, steps);
  const dropped: Record<string, Row> = {};
  for (const [id, goal] of Object.entries(outdated)) {
    writeGoal(db, id, { ...goal, state: 'dropped' });
    dropped[id] = readGoal(db, id)!;
  }
  const off = Object.keys(dropped).length;
  if (!ids.length && !off && name === old.name && summary.stage === old.stage) return { changeId: null, note: words('start_talk_used_same') };
  db.prepare('UPDATE projects SET name=?, stage=? WHERE id=?').run(name, summary.stage, projectId);
  const before: Used = { ...old, goals: { ...Object.fromEntries(ids.map((id) => [id, null])), ...outdated } };
  const after: Used = { name, stage: summary.stage, goals: { ...made, ...dropped } };
  const changeId = record(db, { ...by, table: 'start_use', rowId: projectId, before, after });
  return { changeId, note: words('start_talk_used', {
    goals: steps.size - closed, added: ids.length, kept: name !== summary.name, dropped: off || undefined, closed: closed || undefined,
  }) };
}

export function projectStartRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id/start-talk', (c) => {
    const id = c.req.param('id');
    setupState(db, id);
    return c.json(startTalk(db, id));
  });

  app.post('/api/projects/:id/start-talk', async (c) => {
    const id = c.req.param('id');
    stillSettingUp(db, id, 'start_talk_project_ready');
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id, 'start_talk_project_ready'); // it may have been finished or removed while the body was on its way
      const sent = read(body);
      if ('stop' in sent) {
        takeBack(db, id);
        ob.add('loops');
        return startTalk(db, id);
      }
      const made = makeStartJob(ctx, ob, id, nextRound(sent, startTalk(db, id)), 'change' in sent);
      if (!made.ok) throw refusal(409, made.missing === 'machine' ? 'start_talk_no_machine' : 'start_talk_no_provider');
      return startTalk(db, id);
    });
    return c.json(view);
  });

  // Takes no body.
  app.post('/api/projects/:id/start-talk/use', (c) => {
    const id = c.req.param('id');
    const done = inTransaction(ctx, () => useSummary(db, id, { actor: c.get('actor'), via: c.get('via') }, ctx.now()));
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      ctx.publish({ topic: 'plan' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done);
  });
}
