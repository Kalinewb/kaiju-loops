// The runner started as a program (as its service starts it) keeps running while the server has no work for it, and a
// stop ends it cleanly. Before this test the process ended about a second after starting when no job came: every timer
// it waited on was unref()d, so the service restarted it every five seconds and it never took work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

test('the runner program stays up with no work, and SIGTERM ends it with exit code 0', async () => {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? '');
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/runner/hello') res.end(JSON.stringify({ discard: [], engineer_slots: 1, test_slots: 1 }));
      else if (req.url === '/api/runner/claim') res.end(JSON.stringify({ job: null }));
      else res.end('{}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const home = mkdtempSync(join(tmpdir(), 'vm-runner-alive-'));
  writeFileSync(join(home, 'token'), 'vmr_test_token_for_a_local_fake_server', { mode: 0o600 });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, ['runner/index.ts', '--server', url, '--home', home, '--name', 'test'], {
    env: { ...process.env, VIBMNGR_POLL_MS: '50', VIBMNGR_ADAPTER: 'fake', VIBMNGR_JOIN_CODE: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const ended = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  try {
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(child.exitCode, null, `the runner ended by itself while idle; its output:\n${out}`);
    const claims = asked.filter((u) => u === '/api/runner/claim').length;
    assert.ok(claims >= 3, `it kept asking for work (asked: ${asked.join(', ')})`);
    child.kill('SIGTERM');
    assert.equal(await ended, 0, out);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
