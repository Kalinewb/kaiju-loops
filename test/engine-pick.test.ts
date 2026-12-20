import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTasks, filesOverlap, globsOverlap, pickNext } from '../shared/pick.ts';
import type { PickTask } from '../shared/pick.ts';

const task = (id: string, over: Partial<PickTask> = {}): PickTask => ({
  id, title: `Task ${id}`, kind: 'feature', priority: 'medium', severity: null, queuePin: 0, goalRank: null, files: [`src/${id}.ts`], solo: false, since: 1000, ...over,
});
const order = (list: PickTask[]) => [...list].sort(compareTasks).map((t) => t.id);

test('repair tasks go first, then Critical, then goal rank, then priority, then the pin, then the oldest', () => {
  assert.deepEqual(order([task('a', { priority: 'critical' }), task('b', { kind: 'repair', priority: 'low' })]), ['b', 'a']);
  assert.deepEqual(order([task('a', { priority: 'high', goalRank: 1 }), task('b', { priority: 'critical' })]), ['b', 'a'], 'Critical beats a goal');
  assert.deepEqual(order([task('a', { severity: 'critical', priority: 'low' }), task('b', { priority: 'high' })]), ['a', 'b'], 'a critical severity counts as Critical');
  assert.deepEqual(order([task('a', { priority: 'high' }), task('b', { priority: 'low', goalRank: 2 }), task('c', { priority: 'medium', goalRank: 1 })]), ['c', 'b', 'a'], 'goal rank 1 first, no goal last');
  assert.deepEqual(order([task('a', { priority: 'low' }), task('b', { priority: 'high' }), task('c', { priority: 'medium' })]), ['b', 'c', 'a']);
  assert.deepEqual(order([task('a', { queuePin: 0 }), task('b', { queuePin: 5 }), task('c', { queuePin: 2 })]), ['b', 'c', 'a'], 'a higher pin goes first');
  assert.deepEqual(order([task('a', { since: 3000 }), task('b', { since: 1000 }), task('c', { since: 2000 })]), ['b', 'c', 'a'], 'then first come, first served');
  assert.deepEqual(order([task('b'), task('a')]), ['a', 'b'], 'and the id settles the rest, so the order never flips');
});

test('which globs may name the same file', () => {
  const cases: [string, string, boolean][] = [
    ['src/a.ts', 'src/a.ts', true],
    ['src/a.ts', 'src/b.ts', false],
    ['src/**', 'src/a.ts', true],
    ['src/a/**', 'src/b/**', false],
    ['src/a/**', 'src/a/b/c.ts', true],
    ['src', 'src/a.ts', true],
    ['src/a', 'src/ab.ts', false],
    ['**/*.ts', 'src/a.ts', true],
    ['*.md', 'src/a.ts', true], // a leading wildcard could match anything: cautious
    ['docs/*.md', 'src/*.ts', false],
    ['./src/a.ts', 'src/a.ts', true],
  ];
  for (const [a, b, want] of cases) { assert.equal(globsOverlap(a, b), want, `${a} vs ${b}`); assert.equal(globsOverlap(b, a), want, `${b} vs ${a}`); }
});

test('tasks overlap by files; unknown files count as one unit; a solo task runs alone', () => {
  assert.equal(filesOverlap(task('a', { files: ['src/x.ts'] }), task('b', { files: ['src/y.ts'] })), false);
  assert.equal(filesOverlap(task('a', { files: ['src/x.ts'] }), task('b', { files: ['src/**'] })), true);
  assert.equal(filesOverlap(task('a', { files: [] }), task('b', { files: [] })), true, 'two tasks with no known files overlap');
  assert.equal(filesOverlap(task('a', { files: [] }), task('b', { files: ['src/y.ts'] })), false, 'unknown files do not block known ones');
  assert.equal(filesOverlap(task('a', { solo: true, files: ['x'] }), task('b', { files: ['y'] })), true);
  assert.equal(filesOverlap(task('a', { files: ['x'] }), task('b', { solo: true, files: ['y'] })), true);
});

test('pickNext takes the best task that overlaps nothing running, and names what each skipped task waits for', () => {
  const running = [task('r', { files: ['src/db.ts'] })];
  const ready = [task('a', { priority: 'critical', files: ['src/db.ts'] }), task('b', { priority: 'high', files: ['web/app.tsx'] }), task('c', { priority: 'low', files: ['docs/x.md'] })];
  const got = pickNext(ready, running);
  assert.equal(got.task?.id, 'b');
  assert.equal(got.skipped.length, 1);
  assert.equal(got.skipped[0].task.id, 'a');
  assert.equal(got.skipped[0].other.id, 'r');
  assert.equal(got.skipped[0].on, 'src/db.ts');
});

test('pickNext finds nothing when everything overlaps, and ignores a task that is itself running', () => {
  const r = task('r', { files: ['src/**'] });
  assert.equal(pickNext([task('a', { files: ['src/a.ts'] })], [r]).task, null);
  assert.equal(pickNext([], [r]).task, null);
  assert.equal(pickNext([task('r', { files: ['src/**'] })], [r]).task?.id, 'r');
});
