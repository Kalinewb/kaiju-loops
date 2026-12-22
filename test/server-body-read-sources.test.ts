// A server route must not read a request body outside the two helpers (`jsonObject`, `optionalBody`), because only they
// ask again whether the caller is still allowed once the body has arrived ("revoked while sending").
// test/server-body-recheck-coverage.test.ts only sees routes that call those helpers; this file closes the other gaps:
//  1. every direct read (c.req.json / text / parseBody / formData / arrayBuffer / blob) in any .ts file under server/
//     must sit in a file on the ALLOWED table, each with its reason;
//  2. every write route in server/http/guard.ts that calls a helper must have its path named in
//     test/server-token-post-race.test.ts (the held-back-body cases), or be on GUARD_EXEMPT with its reason;
//  3. the scan must find something (at least one allowed read, at least three guard routes), so a change in how routes
//     are written fails loudly instead of passing on an empty list.
// Comments and strings: the scan does NOT skip them. A line that only mentions `c.req.json()` in a comment is reported
// too; that is deliberate (cheap, and it keeps the words out of the server code unless they are really needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

interface Source { file: string; text: string }

/** Files that may read a body directly, each with why. */
const ALLOWED: Record<string, string> = {
  'server/http/errors.ts': 'the two helpers themselves: jsonObject and optionalBody read the body, then ask whether the caller is still allowed',
  'server/routes/runner.ts': "the runner's log piece is a raw upload; it is re-checked since V-121",
};

/** Guard routes that read a body and are not in the race test, each with why. Matched as "METHOD /path". */
const GUARD_EXEMPT: Record<string, string> = {
  'POST /api/auth/login': 'nobody is logged in yet, so there is no caller to revoke',
};

const READ = /\bc\.req\.(json|text|parseBody|formData|arrayBuffer|blob)\s*\(/g;
const REGISTRATION = /app\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    return e.isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const serverSources = (): Source[] => walk('server').map((file) => ({ file, text: readFileSync(file, 'utf8') }));

/** Every direct body read: where, and of which kind. */
function directReads(sources: Source[]): { file: string; kind: string; line: number }[] {
  const out: { file: string; kind: string; line: number }[] = [];
  for (const { file, text } of sources) {
    for (const m of text.matchAll(READ)) out.push({ file, kind: m[1], line: text.slice(0, m.index).split('\n').length });
  }
  return out;
}

/** The reads that are not on the allowed table. */
const unallowedReads = (sources: Source[]) => directReads(sources).filter((r) => !(r.file in ALLOWED));

/** Write routes in a guard source whose handler (text up to the next registration) calls a body helper, as "METHOD /path". */
function guardBodyRoutes(text: string): string[] {
  const all = [...text.matchAll(REGISTRATION)];
  const found: string[] = [];
  all.forEach((m, i) => {
    if (m[1] === 'get') return;
    const handler = text.slice(m.index!, all[i + 1]?.index ?? text.length);
    if (/\b(jsonObject|optionalBody)\(/.test(handler)) found.push(`${m[1].toUpperCase()} ${m[2]}`);
  });
  return found;
}

/** The guard body routes neither named in the race test's text nor exempt. */
const unprovedGuardRoutes = (guardText: string, raceText: string) =>
  guardBodyRoutes(guardText).filter((r) => !(r in GUARD_EXEMPT) && !raceText.includes(`'${r.split(' ')[1]}'`));

test('no server file reads a request body directly unless it is on the allowed table', () => {
  const bad = unallowedReads(serverSources());
  assert.deepEqual(bad, [], `these read a body without the revoked-while-sending check: ${JSON.stringify(bad)}. Use jsonObject or optionalBody.`);
});

test('a direct read in a file that is not allowed is reported, in every one of the six kinds', () => {
  for (const kind of ['json', 'text', 'parseBody', 'formData', 'arrayBuffer', 'blob']) {
    const fake = [{ file: 'server/routes/fake.ts', text: `const b = await c.req.${kind}();\n` }];
    assert.deepEqual(unallowedReads(fake), [{ file: 'server/routes/fake.ts', kind, line: 1 }]);
  }
  // Chosen behaviour: a mention in a comment is reported too (see the header).
  assert.equal(unallowedReads([{ file: 'server/routes/fake.ts', text: '// do not call c.req.json() here\n' }]).length, 1);
  // The allowed files are not reported.
  assert.deepEqual(unallowedReads([{ file: 'server/http/errors.ts', text: 'await c.req.json();' }]), []);
});

test('every guard route that reads a body is proved in the race test or exempt with a reason', () => {
  const unproved = unprovedGuardRoutes(readFileSync('server/http/guard.ts', 'utf8'), readFileSync('test/server-token-post-race.test.ts', 'utf8'));
  assert.deepEqual(unproved, [], 'add a held-back-body case to test/server-token-post-race.test.ts for each of these');
});

test('a guard route with no held-back-body case is reported', () => {
  const guard = `app.post('/api/tokens', async (c) => { await jsonObject(c); });\napp.put('/api/new-thing', async (c) => { await optionalBody(c); });\napp.get('/api/x', (c) => c.json({}));`;
  const race = `held(s, '/api/tokens', headers, {});`;
  assert.deepEqual(unprovedGuardRoutes(guard, race), ['PUT /api/new-thing']);
  assert.deepEqual(unprovedGuardRoutes(`app.post('/api/auth/login', async (c) => { await jsonObject(c); });`, race), []);
});

test('the scan is not empty: it found an allowed read and at least three guard routes', () => {
  const reads = directReads(serverSources());
  assert.ok(reads.some((r) => r.file in ALLOWED), 'no allowed read found: the way routes read bodies has changed, update this scan');
  for (const file of Object.keys(ALLOWED)) assert.ok(reads.some((r) => r.file === file), `${file} is on the allowed table but reads no body`);
  const routes = guardBodyRoutes(readFileSync('server/http/guard.ts', 'utf8'));
  assert.ok(routes.length >= 3, `only ${routes.length} guard routes found: the way routes are registered has changed, update this scan`);
});
