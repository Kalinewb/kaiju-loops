// Sample data, the work: tasks on the sample projects, so that the board, a card's detail and Needs you show every state.
// Each history is replayed through the engine's own applyEvent with a made-up clock, so attempts, what counts against a
// task, both wordings, phases and questions are what the engine itself writes. Nothing runs these tasks.
// A project with a task that waits for a red main line also gets that red run, recorded through the engine (batch.ts)
// after its histories, so that the engine writes the red line and the repair task.
// Every row belongs to a sample project, so removeSampleData (sample-projects.ts) takes it all away.
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FlowEvent, PhaseSpec } from '../../shared/flow.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import { transaction } from '../db.ts';
import { applyEvent, eventRow, getTask, hasStartedTask, setPhase } from './apply.ts';
import { chooseAssignee } from './assign.ts';
import { applyBatchResult, startBatch } from './batch.ts';
import { engineContext, Outbox } from './context.ts';
import { readSampleMarker } from './sample-projects.ts';
import { WAITING_PM } from './waiting.ts';

const MIN = 60_000;
const DAY_MIN = 24 * 60;
/** Minutes between two steps of one history, and how long it waited for its turn before the first. */
const STEP_MIN = 3;
const QUEUED_MIN = 12;
/** Minutes before now that the run which found a main line red ended. */
const RED_MIN = 20;

type Step = 'claim' | 'built' | 'testing' | 'passed' | 'reviewed' | 'merged' | 'tests_fail' | 'rules_broken' | 'review_blocked'
  | 'conflict' | 'env_failed' | 'lost' | 'limit' | 'question' | 'stop' | 'start' | 'red' | 'green';
/** What an open task waits for, when its history does not already say it. */
type Wait = 'tests' | 'review' | 'slot' | 'overlap' | 'deps' | 'red';

interface Sample {
  title: string;
  files: string[];
  kind?: 'feature' | 'fix' | 'test' | 'docs' | 'chore' | 'repair';
  source?: 'owner' | 'pm' | 'tester' | 'batch';
  size?: 'S' | 'M' | 'L';
  risk?: 'low' | 'medium' | 'high';
  priority?: 'critical' | 'high' | 'medium' | 'low';
  /** How bad the problem is, which is not the same as how soon it is done. */
  severity?: 'critical' | 'high' | 'medium' | 'low';
  pinned?: boolean;
  /** A task with no history that is still being shaped, or was dropped. Otherwise it starts ready. */
  stage?: 'triage' | 'dropped';
  story?: Step[];
  /** Minutes before now of its last step, or of its making when it has no history. */
  ago: number;
  wait?: Wait;
  /** The title of the task in the same project that a 'deps' or 'overlap' wait is about. */
  on?: string;
  /** The title of the dropped task in the same project that this one is a part of, after the product manager's split. */
  partOf?: string;
  /** What the engineer asked, for a history that ends in a question. */
  asked?: string;
}

const BUILT: Step[] = ['claim', 'built', 'testing'];
const CHECKED: Step[] = [...BUILT, 'passed'];
const SHIPPED: Step[] = [...CHECKED, 'reviewed', 'merged'];
/** A prototype is not reviewed. */
const SHIPPED_PROTOTYPE: Step[] = [...CHECKED, 'merged'];

/** Merged today and on five earlier days; `ago` for today, then a day more for each. */
const merged = (day: number): number => day * DAY_MIN + 4 + day;

const SAMPLES: Record<string, Sample[]> = {
  'sample-northwind-shop': [
    { title: 'Show a gift note box at checkout', files: ['src/checkout/gift-note.ts'], stage: 'triage', ago: 50, source: 'owner' },
    { title: 'Stop the basket from emptying after sign-out', files: ['src/basket/store.ts'], kind: 'fix', severity: 'critical', priority: 'critical', story: ['claim', 'stop', 'start'], ago: 16, wait: 'slot', source: 'tester' },
    { title: 'Let a shopper pay without making an account', files: ['src/checkout/form.ts', 'src/checkout/guest.ts'], size: 'M', priority: 'high', ago: 180, wait: 'overlap', on: 'Ask only for an email at checkout' },
    { title: 'Load smaller product pictures on a phone', files: ['src/product/images.ts'], story: ['claim', 'limit'], ago: 5 },
    { title: 'Remember the delivery address for next time', files: ['src/account/address.ts'], priority: 'low', ago: 300, wait: 'deps', on: 'Let a shopper pay without making an account' },
    { title: 'Ask only for an email at checkout', files: ['src/checkout/form.ts', 'src/checkout/email.ts'], priority: 'high', story: ['claim'], ago: 12 },
    { title: 'Show the delivery cost before the last step', files: ['src/checkout/delivery.ts'], story: BUILT, ago: 7 },
    { title: 'Open product pages without waiting for reviews', files: ['src/product/page.ts'], size: 'M', story: CHECKED, ago: 9 },
    { title: 'Keep the basket when the page is reloaded', files: ['src/basket/keep.ts'], story: CHECKED, ago: 6, wait: 'review' },
    { title: 'Add a clear message when a card is refused', files: ['src/checkout/card-message.ts'], story: [...CHECKED, 'reviewed'], ago: 2 },
    { title: 'Make the pay button easier to reach on a phone', files: ['src/checkout/pay-button.ts'], story: SHIPPED, ago: merged(0) },
    { title: 'Show the total with tax in the basket', files: ['src/basket/total.ts'], story: [...BUILT, 'tests_fail', ...SHIPPED], ago: merged(1) },
    { title: 'Send an order receipt by email', files: ['src/orders/receipt.ts'], size: 'M', story: [...CHECKED, 'review_blocked', ...SHIPPED], ago: merged(2) },
    { title: 'Fix the wrong price shown on sale items', files: ['src/product/price.ts'], kind: 'fix', severity: 'high', priority: 'high', story: [...BUILT, 'rules_broken', ...SHIPPED], ago: merged(3), source: 'tester' },
    { title: 'Sort search results by price', files: ['src/search/sort.ts'], story: [...SHIPPED.slice(0, -1), 'conflict', ...SHIPPED], ago: merged(4) },
    { title: 'Show which sizes are sold out', files: ['src/product/sizes.ts'], story: SHIPPED, ago: merged(5) },
    { title: 'Choose how refunds are paid back', files: ['src/orders/refund.ts'], story: ['claim', 'question'], ago: 40, asked: 'Should refunds go back to the card, or become shop credit?' },
    { title: 'Show product photos as a gallery', files: ['src/product/gallery.ts'], size: 'M', story: ['claim', 'stop'], ago: 70, source: 'owner' },
    { title: 'Add a spinning wheel of discounts', files: ['src/home/wheel.ts'], priority: 'low', stage: 'dropped', ago: 34 },
    { title: 'Pick the discounts', files: ['src/home/discounts.ts'], priority: 'low', ago: 34, partOf: 'Add a spinning wheel of discounts' },
    { title: 'Show the discounts on the home page', files: ['src/home/discount-list.ts'], priority: 'low', ago: 34, partOf: 'Add a spinning wheel of discounts' },
    { title: 'Show the opening hours on the contact page', files: ['src/contact/hours.ts'], ago: RED_MIN, wait: 'red' },
  ],
  'sample-ledger-api': [
    { title: 'Export one month of payments as a file', files: ['src/reports/export.ts'], stage: 'triage', ago: 25, source: 'owner' },
    { title: 'Refuse a payment that arrives twice', files: ['src/payments/receive.ts'], kind: 'fix', severity: 'critical', priority: 'critical', ago: 120, source: 'tester' },
    { title: 'Say why a card was turned down', files: ['src/payments/reasons.ts'], priority: 'high', ago: 240 },
    { title: 'Round amounts the same way everywhere', files: ['src/money/round.ts'], ago: 260, wait: 'deps', on: 'Refuse a payment that arrives twice' },
    { title: 'Tidy the words in the error list', files: ['docs/errors.md'], kind: 'docs', priority: 'low', pinned: true, ago: 400 },
    { title: 'Record who changed a payment and when', files: ['src/payments/history.ts'], priority: 'high', story: [...BUILT, 'tests_fail', ...BUILT, 'tests_fail', 'claim'], ago: 14 },
    { title: "Check the totals of each day's payments", files: ['src/reports/totals.ts'], kind: 'test', story: ['claim', 'built'], ago: 8, wait: 'tests' },
    { title: 'Keep the reason with every refused payment', files: ['src/payments/refused.ts'], story: CHECKED, ago: 7, wait: 'review' },
    { title: 'Answer faster when many payments arrive', files: ['src/payments/queue.ts'], story: [...CHECKED, 'reviewed'], ago: 3 },
    { title: 'Stop a refund from being paid twice', files: ['src/payments/refund.ts'], kind: 'fix', severity: 'critical', priority: 'high', story: ['claim', 'env_failed', ...SHIPPED], ago: merged(0), source: 'tester' },
    { title: 'Store the time zone with each payment', files: ['src/payments/time.ts'], story: ['claim', 'lost', ...SHIPPED], ago: merged(1) },
    { title: 'Reject an amount below zero', files: ['src/money/amount.ts'], kind: 'fix', severity: 'high', story: [...BUILT, 'red', 'green', ...SHIPPED], ago: merged(2) },
    { title: 'Explain an expired card in plain words', files: ['src/payments/expired.ts'], story: ['claim', 'limit', ...SHIPPED], ago: merged(3) },
    { title: 'Save every payment message that arrives', files: ['src/payments/messages.ts'], story: SHIPPED, ago: merged(4) },
    { title: 'Add a health check for the payment service', files: ['src/service/health.ts'], kind: 'chore', story: SHIPPED, ago: merged(5) },
    { title: 'Choose how long old records are kept', files: ['src/reports/keep.ts'], story: ['claim', 'question'], ago: 90, asked: 'How many years should payment records be kept?' },
    { title: 'Move reports to a new page', files: ['src/reports/page.ts'], story: ['claim', 'stop'], ago: 200, source: 'owner' },
    { title: 'Change who may see payment records', files: ['src/reports/access.ts'], risk: 'high', priority: 'high', story: [...CHECKED, 'reviewed'], ago: 35 },
    { title: 'Add a second way to sign in', files: ['src/signin/second.ts'], stage: 'dropped', ago: 3 * DAY_MIN },
  ],
  'sample-pocket-notes': [
    { title: 'Save a note as you type', files: ['src/notes/save.ts'], story: SHIPPED_PROTOTYPE, ago: merged(0) },
    { title: 'Find a note by a word in it', files: ['src/notes/find.ts'], story: [...BUILT, 'tests_fail', ...SHIPPED_PROTOTYPE], ago: merged(1) },
    { title: 'Keep notes after the app is closed', files: ['src/notes/keep.ts'], story: SHIPPED_PROTOTYPE, ago: merged(2) },
    { title: 'Show the newest note first', files: ['src/notes/order.ts'], story: SHIPPED_PROTOTYPE, ago: merged(3) },
    { title: 'Write a note with no connection', files: ['src/offline/write.ts'], size: 'M', story: SHIPPED_PROTOTYPE, ago: merged(4) },
    { title: 'Delete a note and get it back', files: ['src/notes/remove.ts'], story: SHIPPED_PROTOTYPE, ago: merged(5) },
    { title: 'Share a note with a friend', files: ['src/share/link.ts'], priority: 'low', stage: 'dropped', ago: DAY_MIN },
    { title: 'Add colours to notes', files: ['src/notes/colour.ts'], priority: 'low', stage: 'dropped', ago: 4 * DAY_MIN },
  ],
};

interface Project { id: string; key: string; name: string }
interface Made { id: string; sample: Sample; end: number }

const sha = (text: string) => createHash('sha1').update(text).digest('hex');

/** Puts in one task as it was before its history began, with its priority reason and who has it. */
function insertTask(db: DatabaseSync, project: Project, s: Sample, goal: { id: string; title: string } | undefined, seq: number, now: number): Made {
  const id = `${project.key}-${seq}`;
  const end = now - s.ago * MIN;
  const made = s.story ? end - ((s.story.length - 1) * STEP_MIN + QUEUED_MIN) * MIN : end;
  const priority = s.priority ?? 'medium';
  const why = priority === 'critical' ? words('priority_critical') : s.pinned ? words('priority_pinned')
    : words('priority_goal', { goal: goal?.id, goalTitle: goal?.title });
  const stage = s.stage ?? 'ready';
  const checks = stage === 'triage' ? [] : [{ cmd: 'npm test', expect: 'exit0' }];
  db.prepare(`INSERT INTO tasks (id, project_id, seq, title, kind, source, goal_id, stage, stage_since, size, severity, priority,
      priority_reason_code, priority_reason_tech, priority_reason_plain, priority_reason_plain_by, queue_pin, risk, checks, files, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'template',?,?,?,?,?,?)`)
    .run(id, project.id, seq, s.title, s.kind ?? 'feature', s.source ?? 'pm', goal?.id ?? null, stage, made, s.size ?? 'S', s.severity ?? null, priority,
      why.code, why.tech, why.plain, s.pinned ? 1 : 0, s.risk ?? (s.size === 'M' ? 'medium' : 'low'), JSON.stringify(checks), JSON.stringify(s.files), made, made);
  giveAssignee(db, id);
  return { id, sample: s, end };
}

/** Gives a task the person the engine would choose, with the reason why. */
function giveAssignee(db: DatabaseSync, id: string): void {
  const chosen = chooseAssignee(db, getTask(db, id)!);
  if (chosen) {
    const reason = words(chosen.reason.code, chosen.reason.params);
    db.prepare("UPDATE tasks SET assignee_person_id=?, assign_reason_code=?, assign_reason_tech=?, assign_reason_plain=?, assign_reason_plain_by='template' WHERE id=?")
      .run(chosen.person.id, reason.code, reason.tech, reason.plain, id);
  }
}

/**
 * Records a run that found the project's main line red and fills in the repair task the engine makes for it, like the
 * other sample tasks. Its history leaves it in its tests: no more engineers are building than the sample machine takes.
 */
function turnRed(db: DatabaseSync, project: Project, machine: { id: string; name: string }, now: number): Made {
  const ended = now - RED_MIN * MIN;
  const batch = startBatch(db, project.id, sha(`${project.id}-main`), ended - STEP_MIN * MIN)!;
  const { repairTaskId: id } = applyBatchResult(db, batch, { result: 'red', failures: [{ cmd: 'npm test', exit: 1 }] }, ended);
  if (!id) throw new Error(`sample red run of ${project.id}: no repair task was made`);
  const sample: Sample = { title: getTask(db, id)!.title, files: ['src/checkout/total.ts'], kind: 'repair', source: 'batch', size: 'S', risk: 'low', story: BUILT, ago: 2 };
  db.prepare('UPDATE tasks SET size=?, risk=?, files=? WHERE id=?').run(sample.size!, sample.risk!, JSON.stringify(sample.files), id);
  giveAssignee(db, id);
  const repair = { id, sample, end: now - sample.ago * MIN };
  // Playing it also removes the undo line the engine wrote when it made the task.
  play(db, project, repair, machine, now);
  return repair;
}

/** Plays one task's history through the engine, one step every few minutes, ending `ago` minutes before now. */
function play(db: DatabaseSync, project: Project, task: Made, machine: { id: string; name: string }, now: number): void {
  const { id, sample, end } = task;
  const story = sample.story!;
  let at = 0;
  const ctx = engineContext({ db, dataDir: '', now: () => at });
  const made = getTask(db, id)!;
  setPhase(db, made, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, made.stage_since);

  const event = (step: Exclude<Step, 'claim' | 'red' | 'green'>): FlowEvent => {
    const n = (db.prepare('SELECT max(n) AS n FROM attempts WHERE task_id=?').get(id) as { n: number }).n;
    const commit = sha(`${id}-${n}`);
    switch (step) {
      case 'built': return { type: 'build_done', result: { outcome: 'ok', head_sha: commit, base_sha: sha(id), files_changed: sample.files } };
      case 'testing': return { type: 'checks_started' };
      case 'passed': return { type: 'checks_done', result: { outcome: 'passed' } };
      case 'tests_fail': return { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } } };
      case 'rules_broken': return { type: 'checks_done', result: { outcome: 'blocked', blocks: [{ rule: 'test_lines_removed', path: 'test/price.test.ts', tech: 'existing test lines were removed' }] } };
      case 'reviewed': return { type: 'review_done', result: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'The change does what the task asks.' } } };
      case 'review_blocked': return { type: 'review_done', result: { outcome: 'ok', verdict: { pass: false, blocking: 1, summary: 'The receipt is sent before the payment is confirmed.',
        findings: [{ severity: 'blocking', text: 'The receipt is sent before the payment is confirmed.' }] } } };
      case 'merged': return { type: 'merge_done', result: { outcome: 'merged', sha: commit } };
      case 'conflict': return { type: 'merge_done', result: { outcome: 'conflict', files: sample.files, base: 'main' } };
      case 'env_failed': return { type: 'build_done', result: { outcome: 'env_failed', files_changed: [], detail: 'no space left on the disk' } };
      case 'limit': return { type: 'build_done', result: { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: at + 45 * MIN, tech: 'usage limit reached' } } };
      case 'question': return { type: 'build_done', result: { outcome: 'needs_you', files_changed: [], question: sample.asked } };
      case 'lost': return { type: 'lease_lost', machine: machine.id, machineName: machine.name, since: timeOfDay(at - 2 * MIN) };
      case 'stop': return { type: 'owner_stop' };
      case 'start': return { type: 'owner_start' };
    }
  };

  story.forEach((step, i) => {
    at = end - (story.length - 1 - i) * STEP_MIN * MIN;
    const row = getTask(db, id)!;
    if (step === 'red') {
      // The engine holds back a red main line's tasks but ends no attempt this way by itself, so it is written here.
      const w = words('requeued_red');
      db.prepare("UPDATE attempts SET ended_at=?, outcome='requeued_red', counted=0, fail_code=?, fail_tech=?, fail_plain=?, fail_plain_by='template' WHERE task_id=? AND ended_at IS NULL")
        .run(at, w.code, w.tech, w.plain, id);
      db.prepare("UPDATE tasks SET stage='ready', stage_since=?, updated_at=? WHERE id=?").run(at, at, id);
      setPhase(db, row, { phase: 'waiting_red', cause: { code: 'waiting_red', params: { project: project.name, since: timeOfDay(at - 5 * MIN) } } }, at);
      eventRow(db, { at, projectId: project.id, taskId: id, actorKind: 'system', actorId: null, kind: 'red', text: { code: 'red_wait_started', params: { project: project.name } }, data: {} });
    } else if (step === 'green') {
      setPhase(db, row, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, at);
      eventRow(db, { at, projectId: project.id, taskId: id, actorKind: 'system', actorId: null, kind: 'green', text: { code: 'red_wait_ended', params: { project: project.name } }, data: {} });
    } else {
      let next: FlowEvent;
      if (step === 'claim') {
        const chosen = chooseAssignee(db, row);
        const { n } = db.prepare('SELECT coalesce(max(n), 0) + 1 AS n FROM attempts WHERE task_id=?').get(id) as { n: number };
        next = { type: 'claim', attemptId: randomUUID(), n, machineId: machine.id, personId: chosen?.person.id ?? null, personName: chosen?.person.name,
          tier: chosen?.ruleTier ?? chosen?.person.model_tier ?? 'standard', reason: chosen?.reason };
      } else next = event(step);
      // A history that does not fit the engine's rules is a mistake here: nothing is written.
      if (!applyEvent(ctx, new Outbox(), id, next)) throw new Error(`sample history of ${id}: ${step} does not fit`);
    }
    // No machine may be handed work of a made-up task, and there is nothing to undo about a history.
    db.prepare('DELETE FROM jobs WHERE task_id=?').run(id);
    db.prepare("DELETE FROM changes WHERE table_name='tasks' AND row_id=?").run(id);
  });
}

/** The wait of an open task whose history does not already say it. */
function waitOf(db: DatabaseSync, project: Project, task: Made, all: Made[]): PhaseSpec | null {
  const { sample } = task;
  const other = all.find((t) => t.sample.title === sample.on);
  const spec = (phase: PhaseSpec['phase'], params: Record<string, string | number>): PhaseSpec => ({ phase, cause: { code: phase, params } });
  switch (sample.wait) {
    case 'tests': return spec('waiting_tests', { ahead: 1, minutes: 6 });
    // Ahead of it: the reviews running or waiting that were started before it.
    case 'review': return spec('waiting_review', { ahead: (db.prepare("SELECT count(*) AS n FROM tasks WHERE stage='review' AND stage_since < (SELECT stage_since FROM tasks WHERE id=?)").get(task.id) as { n: number }).n });
    case 'slot': {
      const { max } = db.prepare('SELECT engineers_max AS max FROM loops WHERE project_id=?').get(project.id) as { max: number };
      return spec('waiting_slot', { busy: max, max });
    }
    case 'overlap': return spec('waiting_overlap', { other: other!.id, otherTitle: other!.sample.title, files: sample.files.filter((f) => other!.sample.files.includes(f)).join(', ') });
    case 'deps': {
      db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(task.id, other!.id);
      return spec('waiting_deps', { deps: other!.id, count: 1 });
    }
    case 'red': {
      const { since } = db.prepare('SELECT red_since AS since FROM projects WHERE id=?').get(project.id) as { since: number };
      return spec('waiting_red', { project: project.name, since: timeOfDay(since) });
    }
    default: return null;
  }
}

/** Names the task each part of a split came from, as applySplit (split.ts) does. */
function setParents(db: DatabaseSync, all: Made[]): void {
  for (const task of all) {
    if (!task.sample.partOf) continue;
    const parent = all.find((t) => t.sample.title === task.sample.partOf)!;
    db.prepare('UPDATE tasks SET parent_id=?, source_ref=? WHERE id=?').run(parent.id, parent.id, task.id);
  }
}

/** Gives the open tasks their wait, after every task of the project is there. */
function setWaits(db: DatabaseSync, project: Project, all: Made[]): void {
  for (const task of all) {
    const { sample, end } = task;
    const row = getTask(db, task.id)!;
    if (sample.story) {
      const spec = waitOf(db, project, task, all);
      if (!spec) continue;
      // A task that was stopped and started again has no open attempt.
      const attempt = db.prepare('SELECT id FROM attempts WHERE task_id=? AND ended_at IS NULL').get(task.id) as { id: string } | undefined;
      setPhase(db, row, spec, end + MIN, attempt?.id);
    } else if (sample.stage === 'triage') setPhase(db, row, WAITING_PM, end);
    else if (sample.stage === undefined) setPhase(db, row, waitOf(db, project, task, all) ?? { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, end);
  }
}

/** A loop with started work is not stopped: it is stopping, and finishes that work. */
function markStopping(db: DatabaseSync, projectId: string): void {
  if (!hasStartedTask(db, projectId)) return;
  const w = words('loop_stopping');
  db.prepare("UPDATE loops SET state='stopping', state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE project_id=? AND state='stopped'")
    .run(w.code, w.tech, w.plain, projectId);
}

/**
 * Adds the sample work to the sample projects, all or nothing, with every time counted back from `now`. Adds nothing when
 * there are no sample projects, or when one of them already has a task.
 */
export function addSampleBoard(db: DatabaseSync, now: number): { added: boolean; tasks: number; attempts: number } {
  return transaction(db, () => {
    const marker = readSampleMarker(db);
    const nothing = { added: false, tasks: 0, attempts: 0 };
    if (!marker) return nothing;
    if (marker.projects.some((id) => db.prepare('SELECT 1 FROM tasks WHERE project_id=?').get(id))) return nothing;
    const machine = db.prepare('SELECT id, name FROM machines WHERE id=?').get(marker.machines[0] ?? null) as { id: string; name: string } | undefined;
    if (!machine) return nothing;
    // The replay counts a use for every lesson a build would be told, the owner's own too. None was really used.
    const lessons = db.prepare('SELECT id, used FROM lessons').all() as { id: string; used: number }[];
    let tasks = 0;
    let attempts = 0;
    for (const projectId of marker.projects) {
      const project = db.prepare('SELECT id, key, name FROM projects WHERE id=?').get(projectId) as Project | undefined;
      if (!project) continue;
      const goals = db.prepare('SELECT id, title FROM goals WHERE project_id=? ORDER BY rank').all(project.id) as { id: string; title: string }[];
      const all = (SAMPLES[project.id] ?? []).map((s, i) => insertTask(db, project, s, goals[i % goals.length], i + 1, now));
      setParents(db, all);
      for (const task of all) if (task.sample.story) play(db, project, task, machine, now);
      // Only now: with the line already red, a history's failed tests would count as the main line's own failure.
      if (all.some((t) => t.sample.wait === 'red')) all.push(turnRed(db, project, machine, now));
      setWaits(db, project, all);
      markStopping(db, project.id);
      tasks += all.length;
      attempts += (db.prepare('SELECT count(*) AS n FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=?').get(project.id) as { n: number }).n;
    }
    for (const l of lessons) db.prepare('UPDATE lessons SET used=? WHERE id=?').run(l.used, l.id);
    return { added: tasks > 0, tasks, attempts };
  });
}
