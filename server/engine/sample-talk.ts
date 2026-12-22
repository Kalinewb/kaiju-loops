// Sample data, the rows people read: lines for the Team moves feed, cards for Needs you, ideas for the Plan, feedback and
// lessons. It comes after the sample work (sample-board.ts) and names its tasks. Every row belongs to a sample project,
// or for feedback to a task of one, so removeSampleData (sample-projects.ts) takes it all away.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { QuestionChoice, QuestionKind } from '../../shared/questions.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordParams } from '../../shared/words.ts';
import { transaction } from '../db.ts';
import { readSampleMarker } from './sample-projects.ts';
import { systemEvent } from './system-event.ts';

const MIN = 60_000;
const FIRST_LESSON = 'sample-lesson-feedback';

/** The two projects no machine works on: the ones with something for the owner to read and answer. */
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';

interface Task { id: string; title: string; person: string | null }
interface Project {
  id: string;
  name: string;
  task: (stage: string, nth?: number) => Task;
  /** The titles of the tasks a task was split into. */
  parts: (taskId: string) => string[];
}

/** One line of the Team moves feed. `stage` picks the task it is about; without one it is about the whole project. */
interface Move {
  project: string;
  kind: 'assigned' | 'priority' | 'merged' | 'reverted' | 'escalated' | 'split' | 'question' | 'red' | 'green';
  /** Minutes before now. */
  ago: number;
  code: string;
  stage?: string;
  nth?: number;
  params: (task: Task | undefined, project: Project, now: number) => WordParams;
}

const MOVES: Move[] = [
  { project: SHOP, kind: 'assigned', ago: 1, code: 'assign_free', stage: 'building', params: (t) => ({ person: t!.person ?? 'An engineer' }) },
  { project: LEDGER, kind: 'priority', ago: 4, code: 'priority_pinned', stage: 'ready', nth: 3, params: () => ({}) },
  { project: SHOP, kind: 'merged', ago: 6, code: 'merged', stage: 'merged', params: () => ({ n: 1 }) },
  { project: LEDGER, kind: 'question', ago: 11, code: 'needs_you', stage: 'held', params: () => ({ n: 1 }) },
  { project: LEDGER, kind: 'escalated', ago: 14, code: 'assign_escalated', stage: 'building', params: (t) => ({ person: t!.person ?? 'An engineer', from: 'standard', to: 'strong', after: 2 }) },
  { project: SHOP, kind: 'split', ago: 34, code: 'split_done', stage: 'dropped', params: (t, p) => {
    const titles = p.parts(t!.id);
    return { parts: titles.length, titles: titles.map((title) => `"${title}"`).join(', ') };
  } },
  { project: LEDGER, kind: 'red', ago: 58, code: 'red_main_maintained', params: (_t, p, now) => ({ project: p.name, since: timeOfDay(now - 58 * MIN), failing: 1 }) },
  { project: LEDGER, kind: 'reverted', ago: 49, code: 'reverted', stage: 'ready', params: () => ({ detail: 'sample history: the change that broke the tests was reverted' }) },
  { project: LEDGER, kind: 'green', ago: 41, code: 'green_main', params: (_t, p, now) => ({ project: p.name, since: timeOfDay(now - 58 * MIN) }) },
];

interface Ask {
  project: string;
  kind: QuestionKind;
  ago: number;
  code: string;
  tech: string;
  plain: string;
  blocks: string;
  choices: QuestionChoice[];
  /** The label that was chosen, for a question already closed. Without it the question is open. */
  closed?: { state: 'answered' | 'dismissed'; answer: string | null };
}

const decision = (all: string): QuestionChoice[] => [
  { label: all, action: 'all', primary: true }, { label: 'Choose', action: 'choose' }, { label: 'Not now', action: 'dismiss' },
];
const UNREACHABLE: QuestionChoice[] = [
  { label: 'Try again', action: 'retry', primary: true }, { label: 'Change address', action: 'change_address' }, { label: 'Dismiss', action: 'dismiss' },
];

const QUESTIONS: Ask[] = [
  { project: SHOP, kind: 'question', ago: 45, code: 'sample_pages_missing', tech: 'sample decision: three planned pages have no task',
    plain: 'Three pages the shop needs have no task yet: returns, delivery times and contact. Should the team make all three?',
    blocks: 'The three pages wait for your answer.', choices: decision('Make all three') },
  { project: SHOP, kind: 'out_of_reach', ago: 30, code: 'sample_unreachable', tech: 'sample: GET https://shop.example.com/health: connection refused',
    plain: 'The test copy of the shop could not be reached, so its last check was skipped.',
    blocks: 'The check of the test copy waits for your answer.', choices: UNREACHABLE },
  { project: LEDGER, kind: 'question', ago: 75, code: 'sample_reports_missing', tech: 'sample decision: three reports have no task',
    plain: 'Three reports have no task yet: refunds, refused payments and daily totals. Should the team make all three?',
    blocks: 'The three reports wait for your answer.', choices: decision('Make all three') },
  { project: LEDGER, kind: 'out_of_reach', ago: 20, code: 'sample_unreachable', tech: 'sample: GET https://payments.example.com/health: timed out',
    plain: 'The practice payment service did not answer, so the last test against it was skipped.',
    blocks: 'The tests against the payment service wait for your answer.', choices: UNREACHABLE },
  { project: SHOP, kind: 'question', ago: 600, code: 'sample_picture_size', tech: 'sample decision: size of product pictures',
    plain: 'Should product pictures be made smaller for phones?', blocks: 'The work on product pictures waited for this.',
    choices: [{ label: 'Yes, smaller', action: 'yes', primary: true }, { label: 'Keep them', action: 'no' }],
    closed: { state: 'answered', answer: 'Yes, smaller' } },
  { project: LEDGER, kind: 'out_of_reach', ago: 900, code: 'sample_unreachable', tech: 'sample: GET https://rates.example.com: name not resolved',
    plain: 'The exchange rate service could not be reached, so the rates were not updated.', blocks: 'The rate update waited for this.',
    choices: UNREACHABLE, closed: { state: 'dismissed', answer: null } },
];

interface Idea { project: string; state: 'new' | 'shaping' | 'shaped' | 'dropped'; text: string; ago: number; stage?: string }

const IDEAS: Idea[] = [
  { project: SHOP, state: 'new', ago: 35, text: 'Let shoppers save a list of things to buy later' },
  { project: SHOP, state: 'shaping', ago: 55, stage: 'triage', text: 'Show a gift note box at checkout' },
  { project: SHOP, state: 'shaped', ago: 2000, stage: 'merged', text: 'Make the pay button easier to reach on a phone' },
  { project: SHOP, state: 'dropped', ago: 3000, text: 'Play music while the shopper browses' },
  { project: LEDGER, state: 'new', ago: 70, text: 'Send a weekly summary of refused payments' },
  { project: LEDGER, state: 'shaping', ago: 30, stage: 'triage', text: 'Export one month of payments as a file' },
  { project: LEDGER, state: 'shaped', ago: 2500, stage: 'merged', text: 'Stop a refund from being paid twice' },
  { project: LEDGER, state: 'dropped', ago: 4000, text: 'Show payments on a map' },
];

/** Reads a sample project and finds its tasks by stage. */
function readProject(db: DatabaseSync, id: string): Project {
  const { name } = db.prepare('SELECT name FROM projects WHERE id=?').get(id) as { name: string };
  const tasks = db.prepare('SELECT t.id, t.title, p.name AS person FROM tasks t LEFT JOIN people p ON p.id=t.assignee_person_id WHERE t.project_id=? AND t.stage=? ORDER BY t.seq');
  return {
    id, name,
    task(stage, nth = 0) {
      const found = tasks.all(id, stage) as unknown as Task[];
      if (!found.length) throw new Error(`sample talk: ${id} has no ${stage} task`);
      return found[Math.min(nth, found.length - 1)];
    },
    parts: (taskId) => (db.prepare('SELECT title FROM tasks WHERE parent_id=? ORDER BY seq').all(taskId) as { title: string }[]).map((t) => t.title),
  };
}

/**
 * Adds what people read about the sample projects, all or nothing, with every time counted back from `now`. Adds nothing
 * without the sample projects and their tasks, or when it was already added.
 */
export function addSampleTalk(db: DatabaseSync, now: number): { added: boolean } {
  return transaction(db, () => {
    const marker = readSampleMarker(db);
    const hasTasks = db.prepare('SELECT 1 FROM tasks WHERE project_id=?');
    if (!marker || ![SHOP, LEDGER].every((id) => marker.projects.includes(id) && hasTasks.get(id))) return { added: false };
    if (db.prepare('SELECT 1 FROM lessons WHERE id=?').get(FIRST_LESSON)) return { added: false };
    const projects = new Map([SHOP, LEDGER].map((id) => [id, readProject(db, id)]));

    for (const m of MOVES) {
      const project = projects.get(m.project)!;
      const task = m.stage ? project.task(m.stage, m.nth) : undefined;
      systemEvent(db, { at: now - m.ago * MIN, projectId: project.id, taskId: task?.id ?? null, kind: m.kind, text: words(m.code, m.params(task, project, now)), data: {} });
    }

    const ask = db.prepare(`INSERT INTO questions (id, project_id, kind, blocks_text, body_code, body_tech, body_plain, body_plain_by, choices, state, answer, answered_at, created_at)
      VALUES (?,?,?,?,?,?,?,'template',?,?,?,?,?)`);
    for (const q of QUESTIONS) {
      ask.run(randomUUID(), q.project, q.kind, q.blocks, q.code, q.tech, q.plain, JSON.stringify(q.choices),
        q.closed?.state ?? 'open', q.closed?.answer ?? null, q.closed ? now - (q.ago - 5) * MIN : null, now - q.ago * MIN);
    }

    const idea = db.prepare('INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES (?,?,?,?,?,?)');
    IDEAS.forEach((i, n) => {
      const task = i.stage ? projects.get(i.project)!.task(i.stage) : undefined;
      idea.run(`sample-idea-${n + 1}`, i.project, i.text, i.state, JSON.stringify(task ? [task.id] : []), now - i.ago * MIN);
    });

    // Good feedback became a lesson at once. Bad feedback has no outcome yet: the product manager picks it up.
    const praised = projects.get(SHOP)!.task('merged');
    const disliked = projects.get(LEDGER)!.task('merged');
    const feedback = db.prepare('INSERT INTO feedback (id, polarity, about, task_id, text, outcome, outcome_ref, created_at) VALUES (?,?,?,?,?,?,?,?)');
    feedback.run('sample-feedback-good', 'good', 'task', praised.id, 'The new button is easy to hit with one thumb.', 'lesson', FIRST_LESSON, now - 25 * MIN);
    feedback.run('sample-feedback-bad', 'bad', 'task', disliked.id, 'The message about a double refund is hard to understand.', null, null, now - 15 * MIN);
    const lesson = db.prepare('INSERT INTO lessons (id, project_id, text, source, source_ref) VALUES (?,?,?,?,?)');
    lesson.run(FIRST_LESSON, SHOP, 'Make buttons easy to hit with one thumb on a phone.', 'feedback', 'sample-feedback-good');
    lesson.run('sample-lesson-learned', LEDGER, 'Test every amount with zero and with a value below zero.', 'learned', disliked.id);
    return { added: true };
  });
}
