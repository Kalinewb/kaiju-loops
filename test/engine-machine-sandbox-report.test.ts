// A machine says in its hello whether it can keep the AI inside the project folder, and the machines answer says so in
// words when it cannot. The runners here are real ones; only their sandbox options stand in for the machine.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { Runner } from '../runner/index.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { sandboxKey } from '../server/engine/machines.ts';
import { parseHello } from '../shared/runner-api.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { tempDir } from './helpers/git.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const REFUSES = 'This computer cannot keep the AI inside the project folder, so nothing is built or tested here. Ask whoever looks after it to set that up.';
const OPEN = 'On this computer nothing keeps the AI inside the project folder. Only the AI\'s own permissions limit it.';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const published: string[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { published.push(m.topic); return publish(m); };

  const machine = () => {
    const m = joinMachine(s.db);
    const hello = async (body: Record<string, unknown> = {}) => {
      const r = await s.withToken(m.token, 'POST', '/api/runner/hello', { version: '1', os: 'linux', cores: 4, mem_mb: 8000, providers: [], in_flight: [], ...body });
      assert.equal(r.status, 200);
    };
    return { ...m, hello };
  };
  const entry = async (id: string) => {
    const r = await s.call('GET', '/api/machines');
    assert.equal(r.status, 200);
    return (r.json.machines as MachineEntry[]).find((m) => m.id === id)!;
  };
  /** A real runner, joined as `m`, says hello through the app. */
  const connect = async (token: string, sandbox: SandboxOptions) => {
    const root = tempDir('vibmngr-sandbox-report-');
    const tokenFile = join(root, 'token');
    writeFileSync(tokenFile, token);
    const runner = new Runner({
      server: 'http://server.test', home: join(root, 'runner'), tokenFile, adapter: 'fake', engineerSlots: 1, testSlots: 0,
      pollMs: 10, heartbeatMs: 3_600_000, name: 'test', adapters: registryOf([fakeAdapter]), sandbox,
      // From an address on the home network, where a machine's token may come over http.
      fetch: async (url, init) => s.app.request(new URL(String(url)).pathname, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5' } }),
    });
    t.after(async () => { await runner.stop(); rmSync(root, { recursive: true, force: true }); });
    await runner.connect();
  };
  const stored = (id: string) => one<{ value: string } | undefined>(s.db, 'SELECT value FROM settings WHERE key=?', sandboxKey(id));
  return { s, published, machine, entry, connect, stored };
}

const CASES: [string, SandboxOptions, string, string | undefined, RegExp | undefined][] = [
  ['a working sandbox', { platform: 'linux', available: () => true }, 'on', undefined, undefined],
  ['Linux without a sandbox', { platform: 'linux', available: () => false }, 'refuses', REFUSES, /bubblewrap \(bwrap\) is not available\).*are refused/],
  ['Linux without one, allowed to go on', { platform: 'linux', available: () => false, allowUnsandboxed: true }, 'open', OPEN, /bubblewrap \(bwrap\) is not available/],
  ['macOS', { platform: 'darwin' }, 'open', OPEN, /no sandbox on darwin.*start directly/],
];

for (const [name, sandbox, state, plain, tech] of CASES) {
  test(`a runner on ${name} reports ${state}, and the machines answer says it in words`, async (t) => {
    const w = await world(t);
    const m = w.machine();
    await w.connect(m.token, sandbox);
    assert.equal(JSON.parse(w.stored(m.machine_id)!.value).state, state);
    const { limits } = await w.entry(m.machine_id);
    assert.equal(limits?.plain, plain);
    assert.equal(limits?.code, plain && `machine_sandbox_${state}`);
    if (tech) assert.match(limits!.tech, tech);
    const answer = JSON.stringify((await w.s.call('GET', '/api/machines')).json);
    for (const folder of [homedir(), w.s.dir, 'vibmngr-sandbox-report-']) assert.equal(answer.includes(folder), false, folder);
  });
}

test('a machine that never said hello, and an older runner, have no limits', async (t) => {
  const w = await world(t);
  const quiet = w.machine();
  const older = w.machine();
  await older.hello();
  assert.equal((await w.entry(quiet.machine_id)).limits, undefined);
  assert.equal((await w.entry(older.machine_id)).limits, undefined);
  assert.equal(w.stored(older.machine_id), undefined);
});

test('a later report replaces the words and tells open screens once; the same one again tells nobody', async (t) => {
  const w = await world(t);
  const m = w.machine();
  const report = (state: string) => m.hello({ sandbox: { state, tech: `state ${state}` } });
  const told = async (send: () => Promise<void>) => { w.published.length = 0; await send(); return w.published; };
  await report('refuses');
  assert.deepEqual(await told(() => report('refuses')), []);
  assert.deepEqual(await told(() => report('open')), ['machines']);
  assert.equal((await w.entry(m.machine_id)).limits?.plain, OPEN);
  assert.deepEqual(await told(() => report('open')), []);
  // A hello without a report: nothing is known any more.
  assert.deepEqual(await told(() => m.hello()), ['machines']);
  assert.equal(w.stored(m.machine_id), undefined);
  assert.equal((await w.entry(m.machine_id)).limits, undefined);
});

test('a bad report is as if it was not sent, and a damaged stored value is left out', async (t) => {
  const w = await world(t);
  const m = w.machine();
  for (const sandbox of [{ state: 'closed', tech: 'x' }, { state: 3, tech: 'x' }, { state: 'open', tech: 7 }, { state: 'open', tech: 'x'.repeat(501) }, 12, 'open', null]) {
    await m.hello({ sandbox: { state: 'open', tech: 'x' } });
    await m.hello({ sandbox });
    assert.equal(w.stored(m.machine_id), undefined, JSON.stringify(sandbox));
    assert.equal((await w.entry(m.machine_id)).limits, undefined);
  }
  const longest = parseHello({ sandbox: { state: 'open', tech: 'x'.repeat(500) } });
  assert.ok(longest.ok);
  assert.equal(longest.value.sandbox?.tech.length, 500);
  await m.hello({ sandbox: { state: 'open', tech: 'x' } });
  for (const value of ['not json', 'null', '7', '{"state":"closed","tech":"x"}', '{"state":"open"}']) {
    w.s.db.prepare('UPDATE settings SET value=? WHERE key=?').run(value, sandboxKey(m.machine_id));
    assert.equal((await w.entry(m.machine_id)).limits, undefined, value);
  }
});

test('a sample machine shows nothing', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO machines (id, name, state) VALUES ('sample-1','Sample','ready')").run();
  w.s.db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(sandboxKey('sample-1'), JSON.stringify({ state: 'refuses', tech: 'x' }));
  assert.equal((await w.entry('sample-1')).limits, undefined);
});
