// The start talk routes (docs/PRODUCT.md "Starting a project" and "Dry run"): read where the talk stands, and send the
// idea, the answers to the open questions, or ask a failed round again. A round is one question job (server/engine/
// start-job.ts) and nothing else is made, so there is no undo line here: taking back the draft project takes the talk too
// (server/routes/projects.ts).
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { WordCode } from '../../shared/words.ts';
import { inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { MAX_ANSWER, MAX_IDEA } from '../engine/roles/start.ts';
import { makeStartJob, startTalk } from '../engine/start-job.ts';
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

type Sent = { idea: string } | { answers: string[] } | { again: true };

/** The body as exactly one of the three messages; anything else is refused. */
function read(body: Record<string, unknown>): Sent {
  const keys = Object.keys(body);
  const { idea, answers, again } = body;
  if (keys.length === 1) {
    if (typeof idea === 'string') return { idea };
    if (Array.isArray(answers) && answers.every((a) => typeof a === 'string')) return { answers: answers as string[] };
    if (again === true) return { again };
  }
  throw refusal(400, 'start_talk_bad_request');
}

/** What the next round is asked, given where the talk stands. Spaces around what was typed are left out. */
function nextRound(sent: Sent, talk: StartTalk): StartTalkInput {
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
  if (talk.state !== 'questions') throw refusal(409, 'start_talk_no_question');
  if (sent.answers.length !== talk.questions.length) throw refusal(400, 'start_talk_answer_count');
  const answered = talk.questions.map((question, i) => {
    const answer = sent.answers[i].trim();
    if (!answer) throw refusal(400, 'start_talk_answer_empty');
    if (answer.length > MAX_ANSWER) throw refusal(400, 'start_talk_answer_long', { max: MAX_ANSWER });
    return { question, answer };
  });
  return { idea: talk.idea, answered: [...talk.answered, ...answered] };
}

function setupState(db: DatabaseSync, id: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(id) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** Only a project that is still being set up can be talked about. */
function stillSettingUp(db: DatabaseSync, id: string): void {
  if (setupState(db, id) !== 'setting_up') throw refusal(409, 'start_talk_project_ready');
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
    stillSettingUp(db, id);
    const body = await jsonObject(c);
    const view = inTransaction(ctx, (ob) => {
      stillSettingUp(db, id); // it may have been finished or removed while the body was on its way
      const made = makeStartJob(ctx, ob, id, nextRound(read(body), startTalk(db, id)));
      if (!made.ok) throw refusal(409, made.missing === 'machine' ? 'start_talk_no_machine' : 'start_talk_no_provider');
      return startTalk(db, id);
    });
    return c.json(view);
  });
}
