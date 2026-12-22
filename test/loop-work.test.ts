// Which loop takes a piece of work (shared/loop-work.ts): every kind of task against every state of a Build and a
// maintenance loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loopFor, projectLoop } from '../shared/loop-work.ts';
import type { WorkLoop } from '../shared/loop-work.ts';
import type { LoopState } from '../shared/loops.ts';

const STATES: LoopState[] = ['running', 'stopping', 'stopped', 'setting_up'];
const MAINTENANCE = ['fix', 'repair', 'test', 'audit', 'docs', 'chore'];
const loop = (id: string, job: WorkLoop['job'], state: LoopState, sort = 0): WorkLoop => ({ id, job, state, sort });

test('a feature is taken by the running Build loop and nobody else; other kinds by the maintenance loop first', () => {
  for (const build of STATES) {
    for (const maintain of STATES) {
      const loops = [loop('b', 'build', build), loop('m', 'maintain', maintain)];
      const what = `Build ${build}, maintenance ${maintain}`;
      assert.equal(loopFor('feature', loops)?.id ?? null, build === 'running' ? 'b' : null, what);
      for (const kind of MAINTENANCE) {
        const want = maintain === 'running' ? 'm' : build === 'running' ? 'b' : null;
        assert.equal(loopFor(kind, loops)?.id ?? null, want, `${kind}: ${what}`);
      }
      assert.equal(projectLoop(loops)?.id ?? null, build === 'running' ? 'b' : maintain === 'running' ? 'm' : null, what);
    }
  }
});

test('a project with only one of the two loops, or none', () => {
  for (const kind of ['feature', ...MAINTENANCE]) {
    assert.equal(loopFor(kind, []), null, kind);
    assert.equal(loopFor(kind, [loop('b', 'build', 'running')])?.id, 'b', kind);
    assert.equal(loopFor(kind, [loop('m', 'maintain', 'running')])?.id ?? null, kind === 'feature' ? null : 'm', kind);
  }
});

test('a check loop takes nothing', () => {
  for (const kind of ['feature', ...MAINTENANCE]) assert.equal(loopFor(kind, [loop('c', 'check', 'running')]), null, kind);
  assert.equal(projectLoop([loop('c', 'check', 'running')]), null);
});

test('of several running maintenance loops the lowest sort takes the work, then the lowest id', () => {
  const loops = [loop('z', 'maintain', 'running', 1), loop('y', 'maintain', 'running', 2), loop('x', 'maintain', 'stopped', 0)];
  assert.equal(loopFor('fix', loops)?.id, 'z');
  assert.equal(loopFor('fix', [...loops, loop('a', 'maintain', 'running', 1)])?.id, 'a');
  assert.equal(loopFor('fix', [...loops].reverse())?.id, 'z', 'the order the loops come in says nothing');
});
