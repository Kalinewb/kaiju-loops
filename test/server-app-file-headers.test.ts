// The files that tell an installed app a new version is out must be checked with the server on every load.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers/server.ts';

const FILES = [
  { path: '/sw.js', body: "self.addEventListener('fetch', () => {});" },
  { path: '/manifest.webmanifest', body: '{"name":"VibMngr"}' },
];

for (const { path, body } of FILES) {
  test(`${path} is served with no-cache, so a new deploy replaces the installed app's copy`, async (t) => {
    const webDir = mkdtempSync(join(tmpdir(), 'vibmngr-web-'));
    t.after(() => rmSync(webDir, { recursive: true, force: true }));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>VibMngr</title>');
    for (const file of FILES) writeFileSync(join(webDir, file.path), file.body);
    const s = setup({ app: { webDir } }); t.after(s.close);
    const res = await s.app.request(path);
    assert.equal(res.status, 200);
    // A missing file would be answered with the app's page, which is also 200 and no-cache.
    assert.equal(await res.text(), body);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
  });
}
