import test from 'node:test';
import assert from 'node:assert/strict';
import { isSafeAddress } from '../server/routes/machines.ts';
import { setup } from './helpers/server.ts';

const rows = (s: ReturnType<typeof setup>) => (s.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'join-code:%'").get() as { n: number }).n;
const post = (s: ReturnType<typeof setup>, headers: Record<string, string>) => s.call('POST', '/api/machines/join-code', undefined, headers);

const HOSTILE = ['evil.example; rm -rf ~', 'a.com$(id)', 'a.com`id`', "a.com'x", 'a.com"x', 'a.com/x', 'a.com|sh', 'a.com&b', 'a b', 'a.com:123456'];

function refused(s: ReturnType<typeof setup>, r: { status: number; json: any }, before: number) {
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'machine_join_address_refused');
  assert.match(r.json.error, /could not be used/);
  assert.match(r.json.error, /nothing was changed/);
  assert.doesNotMatch(r.json.error, /x-forwarded|header|Host/);
  assert.equal(rows(s), before, 'no join code is stored');
}

test('a hostile x-forwarded-host gets 400, plain words and no stored code', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const before = rows(s);
  for (const h of HOSTILE) refused(s, await post(s, { host: 'vibmngr.lan', 'x-forwarded-host': h }), before);
  assert.equal(rows(s), before);
});

test('a hostile Host header with no x-forwarded-host gets 400 and no stored code', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const before = rows(s);
  for (const h of HOSTILE) refused(s, await post(s, { host: h }), before);
});

test('a newline in an address is refused by the check; the test client cannot send one in a header', () => {
  for (const v of ['a.com\nb.com', 'a.com\rb.com', 'a.com\r\nb.com', '\na.com', 'a.com\n', '\r\na.com', 'a.com\r\n']) {
    assert.equal(isSafeAddress(v), false, JSON.stringify(v));
    // Headers refuses an inner newline; it trims a leading or trailing one, so those never reach the route either.
    if (v.trim() === v) assert.throws(() => new Headers({ host: v }), TypeError, `Headers refuses ${JSON.stringify(v)}`);
    else assert.equal(new Headers({ host: v }).get('host'), v.trim());
  }
  for (const v of ['vibmngr.lan:8080', 'loops.example.com', '192.168.1.5:3210', '[fd00::1]:3210']) assert.equal(isSafeAddress(v), true, v);
});

test('a hostile first host is refused even when a later one is fine; a good first host wins over a hostile later one', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const before = rows(s);
  refused(s, await post(s, { 'x-forwarded-host': 'a.com$(id), good.example' }), before);
  const ok = await post(s, { 'x-forwarded-host': 'good.example, evil;x' });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.command, `curl -fsSL http://good.example/install-runner.sh | VIBMNGR_JOIN_CODE=${ok.json.code} VIBMNGR_SERVER=http://good.example bash`);
});

test('good addresses still give the same command', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  for (const [h, proto] of [['vibmngr.lan:8080', 'http'], ['loops.example.com', 'https'], ['192.168.1.5:3210', 'http'], ['[fd00::1]:3210', 'http']]) {
    const r = await post(s, { 'x-forwarded-host': h, 'x-forwarded-proto': proto });
    assert.equal(r.status, 201, h);
    assert.equal(r.json.command, `curl -fsSL ${proto}://${h}/install-runner.sh | VIBMNGR_JOIN_CODE=${r.json.code} VIBMNGR_SERVER=${proto}://${h} bash`);
    const viaHost = await post(s, { host: h, 'x-forwarded-proto': proto });
    assert.equal(viaHost.json.command, `curl -fsSL ${proto}://${h}/install-runner.sh | VIBMNGR_JOIN_CODE=${viaHost.json.code} VIBMNGR_SERVER=${proto}://${h} bash`);
  }
});
