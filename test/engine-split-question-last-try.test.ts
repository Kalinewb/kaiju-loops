// The question for a task that could not be split says in plain words how the last counted try ended, since the owner is
// asked what to try next. A stored job result that is not an object counts as none, so it never stops a split job.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { BuildPayload, ClaimedJob, FinishRequest, JobResult, RolePayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { inTransaction } from '../server/engine/apply.ts';
import type { JobRow } from '../server/engine/jobs.ts';
import { finishSplit, splitMachineFailedInRow } from '../server/engine/split.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const NEXT_STEP = 'Tell them what to try next, or drop the task.';
const SENTENCES = {
  checks_failed: 'In the last try the change was built, but the tests did not pass.',
  build_failed: 'The last try produced no usable change.',
  review_blocked: 'In the last try the reviewer found problems that had to be fixed first.',
  guard_blocked: 'The last try broke one of the project\'s rules for changes: it removed existing tests or parts of them.',
  conflict: 'The change from the last try could not be added to the main line.',
};
const DECLINE = { outcome: 'ok', answer: { can_split: false, reason: 'One file.', children: [] } };
const ENV_FAILED = { outcome: 'env_failed', detail: 'the disk is full', files_changed: [] };
const DAMAGED = ['null', '"a text"', '[{"settled":true,"outcome":"env_failed"}]', '7'];

/** A running loop with a product manager and one ready task, N-1, with three tries. */
function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { maxAttempts: 3, engineersMax: 3 });
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  const claim = (): ClaimedJob => { const job = claimWork(ctx, m.machine_id, SLOTS); assert.ok(job, 'a job was handed out'); return job; };
  const finish = (job: ClaimedJob, result: unknown) => { c.tick(); finishWork(ctx, m.machine_id, job.id, { result } as FinishRequest); };
  const build = (result: unknown = BUILD_OK) => { const job = claim(); assert.equal((job.payload as BuildPayload).kind, 'build'); finish(job, result); };
  const checks = () => { build(); finish(claim(), { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'expected 3, got 4 in src/a.ts' } }); };
  const review = () => {
    build(); finish(claim(), { outcome: 'passed' });
    finish(claim(), { outcome: 'ok', verdict: { pass: false, blocking: 1, findings: [{ severity: 'blocking', text: 'The level is never refreshed.' }], summary: '' } });
  };
  const guard = () => { build(); finish(claim(), { outcome: 'blocked', blocks: [{ rule: 'test_deleted', path: 'test/a.test.ts', tech: 'test/a.test.ts was deleted' }] }); };
  const conflict = () => {
    build(); finish(claim(), { outcome: 'passed' });
    finish(claim(), { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } });
    finish(claim(), { outcome: 'conflict', files: ['src/theirs.txt'], base: 'origin/main', detail: 'd' });
    c.tick(10 * 60_000);
  };
  const noChange = () => build({ outcome: 'no_change', files_changed: [] });
  const splitJob = () => { const job = claim(); assert.equal((job.payload as RolePayload).role_name, 'split'); return job; };
  const question = () => {
    const q = all<{ body_code: string; body_plain: string }>(s.db, 'SELECT * FROM questions');
    assert.equal(q.length, 1);
    assert.equal(q[0].body_code, 'question_cannot_split');
    return q[0].body_plain;
  };
  return { db: s.db, c, ctx, claim, finish, checks, review, guard, conflict, noChange, splitJob, question };
}
type World = ReturnType<typeof world>;

/** The plain text holds this sentence once, none of the others, and nothing raw. */
function says(plain: string, sentence: string) {
  assert.equal(plain.split(sentence).length, 2, plain);
  for (const other of Object.values(SENTENCES)) if (other !== sentence) assert.ok(!plain.includes(other), plain);
  assert.ok(plain.endsWith(NEXT_STEP), plain);
  assert.doesNotMatch(plain, /goes back|npm|expected 3|got 4|src\/|test\/|origin|theirs|refreshed|deleted|disk is full/);
}

const ENDINGS: [keyof typeof SENTENCES, string, (w: World) => void][] = [
  ['checks_failed', 'failed its tests', (w) => w.checks()],
  ['review_blocked', 'was blocked by the reviewer', (w) => w.review()],
  ['guard_blocked', 'was refused by a change rule', (w) => w.guard()],
  ['conflict', 'clashed at the merge', (w) => w.conflict()],
  ['build_failed', 'made no change', (w) => w.noChange()],
];
for (const [code, name, last] of ENDINGS) {
  test(`a declined split says that the last try ${name}`, (t) => {
    const w = world(t);
    // The two earlier tries end another way, so only the last one can give the sentence.
    const earlier = code === 'checks_failed' ? w.review : w.checks;
    earlier(); earlier(); last(w);
    w.finish(w.splitJob(), DECLINE);
    says(w.question(), SENTENCES[code]);
  });
}

test('a last try that was not counted is passed over', (t) => {
  const w = world(t);
  w.checks(); w.checks(); w.review();
  w.db.prepare('UPDATE attempts SET counted=0 WHERE n=3').run();
  w.finish(w.splitJob(), DECLINE);
  says(w.question(), SENTENCES.checks_failed);
});

test('a split that could not be written says how the last try ended too', (t) => {
  const w = world(t);
  w.checks(); w.checks(); w.review();
  const job = w.splitJob();
  w.db.exec("CREATE TRIGGER no_parts BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  const part = (title: string, file: string) => ({ title, body: 'Do it.', files: [file], checks: [{ cmd: 'test -f built.txt', expect: 'exit0' }] });
  w.finish(job, { outcome: 'ok', answer: { can_split: true, reason: 'Two areas.', children: [part('One', 'server/*'), part('Two', 'web/*')] } });
  const plain = w.question();
  assert.ok(plain.includes(words('split_failed').plain), plain);
  says(plain, SENTENCES.review_blocked);
});

test('an unknown code, constructor and no code leave the text as it is without one', () => {
  const without = `The engineers tried 3 times and did not get it working, and splitting it into smaller parts did not work either. ${NEXT_STEP}`;
  for (const last_code of [undefined, '', 'env_failed', 'constructor', 'toString', '__proto__']) {
    assert.equal(words('question_cannot_split', { n: 3, last_code }).plain, without, String(last_code));
  }
});

for (const stored of DAMAGED) {
  test(`a split job whose stored result is ${stored} is finished, and the owner is asked once`, (t) => {
    const w = world(t);
    w.checks(); w.checks(); w.checks();
    const { id } = w.splitJob();
    w.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(stored, id);
    const job = one<JobRow>(w.db, 'SELECT * FROM jobs WHERE id=?', id);
    for (let i = 0; i < 2; i++) inTransaction(w.ctx, (ob) => finishSplit(w.ctx, ob, job, { result: { outcome: 'ok', answer: DECLINE.answer } }));
    says(w.question(), SENTENCES.checks_failed);
    assert.equal(JSON.parse(one<{ result: string }>(w.db, 'SELECT result FROM jobs WHERE id=?', id).result).settled, true);
  });

  test(`an earlier split job whose stored result is ${stored} does not stop the counting of failures`, (t) => {
    const w = world(t);
    w.checks(); w.checks(); w.checks();
    const first = w.splitJob();
    w.finish(first, ENV_FAILED);
    w.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(stored, first.id);
    assert.equal(splitMachineFailedInRow(w.db, 'N-1'), 0);
    for (let n = 1; n <= 3; n++) {
      w.c.tick(10 * 60_000);
      w.finish(w.splitJob(), ENV_FAILED);
      assert.equal(splitMachineFailedInRow(w.db, 'N-1'), n);
    }
    assert.deepEqual(all<{ body_code: string }>(w.db, 'SELECT body_code FROM questions').map((q) => q.body_code), ['split_machine_stopped']);
  });
}
