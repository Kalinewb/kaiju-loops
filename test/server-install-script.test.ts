import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { setup } from './helpers/server.ts';
import { installScriptRoute } from '../server/routes/install-script.ts';

const SCRIPT = new URL('../install/runner-install.sh', import.meta.url);

test('the script is served with no login and no token, byte for byte', async (t) => {
  const s = setup(); t.after(s.close);
  const res = await s.raw('/install-runner.sh');
  assert.equal(res.status, 200);
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(readFileSync(SCRIPT)));
  assert.ok(body.toString('utf8').startsWith('#!'));
  assert.match(body.toString('utf8'), /--join/);
  assert.equal(res.headers.get('content-type'), 'text/x-shellscript; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});

test('HEAD answers 200 with no body', async (t) => {
  const s = setup(); t.after(s.close);
  const res = await s.raw('/install-runner.sh', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/x-shellscript; charset=utf-8');
  assert.equal((await res.text()), '');
});

test('the web app\'s catch-all page does not take the address', async (t) => {
  const web = mkdtempSync(join(tmpdir(), 'vibmngr-web-'));
  t.after(() => rmSync(web, { recursive: true, force: true }));
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>page</title>');
  const s = setup({ app: { webDir: web } }); t.after(s.close);
  const res = await s.raw('/install-runner.sh');
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(readFileSync(SCRIPT)));
  assert.match((await s.raw('/somewhere')).headers.get('content-type') ?? '', /text\/html/);
});

test('a missing script answers 404 with one plain sentence and no path', async () => {
  const file = join(tmpdir(), 'vibmngr-no-such-folder', 'secret-name-install.sh');
  const app = new Hono();
  installScriptRoute(app as any, { file });
  const res = await app.request('/install-runner.sh');
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.match(text, /install script is not on this server/i);
  assert.match(text, /ask whoever set up VibMngr/i);
  assert.ok(!text.includes('secret-name') && !text.includes(tmpdir()) && !/\bat .*:\d+/.test(text));
});

test('the script is read on each request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'x.sh');
  const app = new Hono();
  installScriptRoute(app as any, { file });
  writeFileSync(file, '#!/bin/sh\necho one\n');
  assert.match(await (await app.request('/install-runner.sh')).text(), /one/);
  writeFileSync(file, '#!/bin/sh\necho two\n');
  assert.match(await (await app.request('/install-runner.sh')).text(), /two/);
});

test('nothing else is opened: the API still needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.read(await s.raw('/api/machines'))).status, 401);
});
