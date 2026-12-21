// Two reasons used to be written as bare sentences: a split that could not be written, and a provider that could not
// be checked. Both are word codes now, with a technical and a plain wording (AGENTS.md rule 2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { words } from '../shared/words.ts';
import { Runner, configFromArgs } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { tempDir } from './helpers/git.ts';

test('split_failed and provider_check_failed are known codes with both wordings', () => {
  for (const code of ['split_failed', 'provider_check_failed']) {
    const w = words(code, { detail: 'disk is full' });
    assert.equal(w.code, code);
    assert.ok(w.tech.trim() !== '', `${code} tech`);
    assert.ok(w.plain.trim() !== '', `${code} plain`);
    assert.notEqual(w.tech, w.plain);
    assert.ok(!w.plain.includes('disk is full'), 'the plain text never repeats the error');
    assert.ok(w.tech.includes('disk is full'), 'the technical text keeps the detail');
  }
  assert.notEqual(words('split_failed').plain, words('no_such_code_at_all').plain, 'a real wording, not the fallback for an unknown code');
});

test('a runner whose provider check rejects reports the plain wording and keeps the error as tech', async (t) => {
  const home = tempDir('vibmngr-literals-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const adapter: ProviderAdapter = { ...fakeAdapter, async check() { throw new Error('socket hang up'); } };
  const hellos: any[] = [];
  const net: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/hello')) hellos.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ discard: [], machine: { id: 'm', name: 'x' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const config = {
    ...configFromArgs([], { VIBMNGR_SERVER: 'http://127.0.0.1:1' }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind,
    name: 'Test laptop', fetch: net, adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const runner = new Runner(config);
  await runner.connect();
  await runner.stop();
  assert.equal(hellos.length, 1);
  const p = hellos[0].providers[0];
  assert.equal(p.ok, false);
  assert.equal(p.plain, words('provider_check_failed').plain);
  assert.equal(p.tech, 'socket hang up');
});

test('the runner source does not hold the sentence again', () => {
  const src = readFileSync(new URL('../runner/index.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('could not be checked'), 'use words(\'provider_check_failed\').plain');
});
