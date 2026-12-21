import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProjectChecks, affectedChecks, selectChecks, layersToRun, type ProjectChecks } from '../shared/check-layers.ts';

const c = (cmd: string, expect = 'exit0') => ({ cmd, expect });
const empty: ProjectChecks = { static: [], affects: [], full: [] };

test('readProjectChecks: text that is not an object gives three empty lists', () => {
  for (const text of ['not json', '', '[]', 'null', '7', '"x"']) assert.deepEqual(readProjectChecks(text), empty, text);
});

test('readProjectChecks: static and full take plain text or {cmd, expect}', () => {
  const r = readProjectChecks(JSON.stringify({
    static: ['npm run lint', { cmd: 'tsc' }, { cmd: 'x', expect: 'out:ok' }, 5, null, {}, { cmd: '' }, ''],
    full: ['npm test', [1], { cmd: 3 }],
  }));
  assert.deepEqual(r.static, [c('npm run lint'), c('tsc'), c('x', 'out:ok')]);
  assert.deepEqual(r.full, [c('npm test')]);
  assert.deepEqual(r.affects, []);
});

test('readProjectChecks: affects needs a text path and a cmd; other items and non-lists are left out', () => {
  const r = readProjectChecks(JSON.stringify({
    static: 'nope', full: {},
    affects: [
      { paths: ['runner/*'], cmd: 'a' },
      { paths: ['x', 4], cmd: 'b', expect: 'out:y' },
      { paths: [], cmd: 'c' }, { paths: [3], cmd: 'c' }, { cmd: 'c' }, { paths: ['p'] }, { paths: ['p'], cmd: '' },
      { paths: 'p', cmd: 'c' }, 'str', null,
    ],
  }));
  assert.deepEqual(r.affects, [{ paths: ['runner/*'], check: c('a') }, { paths: ['x'], check: c('b', 'out:y') }]);
  assert.deepEqual(r.static, []);
  assert.deepEqual(r.full, []);
  assert.deepEqual(readProjectChecks(JSON.stringify({ affects: 'x' })).affects, []);
});

test('affectedChecks: * crosses folders, order follows the rules, each command once', () => {
  const rules = [
    { paths: ['web/*'], check: c('web') },
    { paths: ['runner/*', 'shared/x.ts'], check: c('run') },
    { paths: ['runner/jobs.ts'], check: c('run') },
    { paths: ['runner/*'], check: c('run', 'out:z') },
  ];
  assert.deepEqual(affectedChecks(rules, ['runner/jobs.ts']), [c('run'), c('run', 'out:z')]);
  assert.deepEqual(affectedChecks(rules, ['runner/a/b/c.ts', 'web/app.tsx']), [c('web'), c('run'), c('run', 'out:z')]);
  assert.deepEqual(affectedChecks(rules, ['docs/a.md']), []);
  assert.deepEqual(affectedChecks(rules, []), []);
});

test('selectChecks keeps what the stage asks for', () => {
  const p: ProjectChecks = { static: [c('s')], affects: [{ paths: ['a'], check: c('af') }], full: [c('f')] };
  assert.deepEqual(selectChecks('own', p), { static: p.static, affects: [], full: [] });
  assert.deepEqual(selectChecks('own_and_affected', p), { static: p.static, affects: p.affects, full: [] });
  assert.deepEqual(selectChecks('full', p), { static: p.static, affects: [], full: p.full });
});

test('layersToRun: order static, own, affected, full; empty layers left out; repeats dropped', () => {
  const sel: ProjectChecks = { static: [c('s')], affects: [{ paths: ['a/*'], check: c('af') }, { paths: ['a/*'], check: c('own1') }], full: [c('s'), c('f')] };
  assert.deepEqual(layersToRun(sel, [c('own1'), c('s')], ['a/b.ts']), [
    { layer: 'static', checks: [c('s')] },
    { layer: 'own', checks: [c('own1')] },
    { layer: 'affected', checks: [c('af')] },
    { layer: 'full', checks: [c('f')] },
  ]);
  assert.deepEqual(layersToRun(sel, [], ['zzz']), [
    { layer: 'static', checks: [c('s')] },
    { layer: 'full', checks: [c('f')] },
  ]);
  assert.deepEqual(layersToRun(empty, [], ['a']), []);
  assert.deepEqual(layersToRun(empty, [c('x')], []), [{ layer: 'own', checks: [c('x')] }]);
});
