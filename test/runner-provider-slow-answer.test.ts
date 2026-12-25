// A run may take its whole time budget: Node's fetch, which gives up after 5 silent minutes, is not asked. Against a
// small fake server on this machine. No outside network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';
import { patientFetch } from '../runner/adapters/patient-fetch.ts';
import type { RoleResult, RoleRun } from '../runner/adapters/types.ts';

const KEY = 'test-key-not-real';

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: any; closed: Promise<void> }
type Answer = (res: ServerResponse, seen: Seen) => void;

async function fake(t: TestContext, answer: Answer) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const closed = new Promise<void>((done) => req.socket.once('close', () => done()));
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const seen: Seen = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined, closed };
      requests.push(seen);
      answer(res, seen);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const close = () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  t.after(async () => { if (server.listening) await close(); });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { host, requests, close, env: { OPENAI_BASE_URL: `http://${host}/v1`, OPENAI_API_KEY: KEY } as Record<string, string> };
}

const completionText = (content: string) =>
  JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
const completion = (content: string): Answer => (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(completionText(content));
};
const silent: Answer = () => {};
const halfSent: Answer = (res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write('{"choices":');
};

async function run(env: Record<string, string>, more: Partial<RoleRun> = {}) {
  const log: string[] = [];
  const result = await createOpenAiCompatAdapter({ models: [] }).run({
    runId: 'run-1', cwd: '/nowhere', system: 'You review changes.', prompt: 'Review this.', model: 'fake-strong', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false },
    budget: { maxSeconds: 30 }, env, signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: () => { throw new Error('this adapter must never start a process'); },
    ...more,
  });
  return { result, log: log.join('') };
}

function assertNoKey(out: { result: RoleResult; log: string }) {
  assert.ok(!JSON.stringify(out.result).includes(KEY), `the key is in the result: ${JSON.stringify(out.result)}`);
  assert.ok(!out.log.includes(KEY), `the key is in the log: ${out.log}`);
}

test('Node\'s own limit on a silent server does not end a run', async (t) => {
  const server = await fake(t, completion('Looks fine.'));
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }); };
  const out = await run(server.env);
  assert.equal(out.result.state, 'ok', out.result.text);
  assert.equal(out.result.text, 'Looks fine.');
});

test('headers that come late, and a body in pieces cut inside a character, are read whole', async (t) => {
  const answer = 'Fine — 5 € 😀 ü.';
  const late = await fake(t, (res, seen) => { setTimeout(() => completion(answer)(res, seen), 150); });
  assert.equal((await run(late.env)).result.text, answer);

  const bytes = Buffer.from(completionText(answer));
  const cut = bytes.indexOf(Buffer.from('😀')) + 2;
  const pieces = await fake(t, (res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(bytes.subarray(0, cut));
    setTimeout(() => res.end(bytes.subarray(cut)), 150);
  });
  const out = await run(pieces.env);
  assert.equal(out.result.state, 'ok', out.result.text);
  assert.equal(out.result.text, answer);
  assert.equal(out.result.usage.tokensIn, 120);
});

test('the time budget ends a silent server and a half-sent answer, and closes the connection', async (t) => {
  for (const answer of [silent, halfSent]) {
    const server = await fake(t, answer);
    const out = await run(server.env, { budget: { maxSeconds: 0.3 } });
    assert.equal(out.result.state, 'timeout', out.result.text);
    assert.match(out.result.text, /within 0\.3 seconds/);
    await server.requests[0].closed;
    assertNoKey(out);
  }
});

test('the stop signal ends a silent server and a half-sent answer, and closes the connection', async (t) => {
  for (const answer of [silent, halfSent]) {
    const stop = new AbortController();
    const server = await fake(t, (res, seen) => {
      answer(res, seen);
      setTimeout(() => stop.abort(), 100);
    });
    const out = await run(server.env, { signal: stop.signal });
    assert.equal(out.result.state, 'aborted', out.result.text);
    await server.requests[0].closed;
    assertNoKey(out);
  }
});

test('a connection the server drops is env_failed', async (t) => {
  for (const answer of [(res: ServerResponse) => res.destroy(), (res: ServerResponse) => { res.write('{"choices":'); setTimeout(() => res.destroy(), 50); }]) {
    const server = await fake(t, answer);
    const out = await run(server.env);
    assert.equal(out.result.state, 'env_failed', out.result.text);
    assert.match(out.result.text, /Could not reach 127\.0\.0\.1:\d+ \(ECONNRESET\)/);
  }
});

test('nobody listening is env_failed with ECONNREFUSED', async (t) => {
  const server = await fake(t, silent);
  await server.close();
  const out = await run(server.env);
  assert.equal(out.result.state, 'env_failed');
  assert.match(out.result.text, /Could not reach 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
  await assert.rejects(patientFetch(server.env.OPENAI_BASE_URL), (error: Error & { code?: string; cause?: unknown }) => {
    assert.equal(error.code, 'ECONNREFUSED');
    assert.ok(!error.message.includes('127.0.0.1') && error.cause === undefined, error.message);
    return true;
  });
});

test('an address with a sign-in is env_failed and nothing is sent', async (t) => {
  const server = await fake(t, completion('Hello.'));
  for (const signIn of [`user:${KEY}`, KEY, `:${KEY}`]) {
    const out = await run({ OPENAI_BASE_URL: `http://${signIn}@${server.host}/v1` });
    assert.equal(out.result.state, 'env_failed');
    assert.match(out.result.text, /Could not reach 127\.0\.0\.1:\d+ /);
    assertNoKey(out);
  }
  assert.equal(server.requests.length, 0);
});

test('a key that cannot be sent in a header, and one in the server\'s error text, stay out of the result and the log', async (t) => {
  const server = await fake(t, (res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Incorrect API key: ${KEY}` } }));
  });
  const unsendable = await run({ ...server.env, OPENAI_API_KEY: `${KEY}\nsecond-line` });
  assert.equal(unsendable.result.state, 'env_failed');
  assert.match(unsendable.result.text, /ERR_INVALID_CHAR/);
  assert.ok(!unsendable.result.text.includes('second-line') && !unsendable.log.includes('second-line'));
  assertNoKey(unsendable);
  assert.equal(server.requests.length, 0);

  const refused = await run(server.env);
  assert.equal(refused.result.state, 'env_failed');
  assert.match(refused.result.text, /Incorrect API key: \[key\]/);
  assertNoKey(refused);
});

test('a redirect is env_failed: it is not followed and the new address is not repeated', async (t) => {
  const other = await fake(t, completion('From elsewhere.'));
  for (const status of [301, 302, 307, 308]) {
    const server = await fake(t, (res) => {
      res.writeHead(status, { location: `http://${other.host}/v1/chat/completions` });
      res.end();
    });
    const out = await run(server.env);
    assert.equal(out.result.state, 'env_failed', out.result.text);
    assert.match(out.result.text, new RegExp(`address has moved \\(HTTP ${status} from ${server.host}\\)`));
    assert.ok(!out.result.text.includes(other.host) && !out.log.includes(other.host), out.result.text);
    assertNoKey(out);
  }
  assert.equal(other.requests.length, 0);
});

test('the server gets the same request as before, and is asked for an unpacked answer', async (t) => {
  const server = await fake(t, completion('Looks fine.'));
  await run(server.env);
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/chat/completions');
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.headers['accept-encoding'], 'identity');
  assert.equal(Number(request.headers['content-length']), Buffer.byteLength(JSON.stringify(request.body)));
  assert.deepEqual(request.body, {
    model: 'fake-strong',
    messages: [{ role: 'system', content: 'You review changes.' }, { role: 'user', content: 'Review this.' }],
  });
});
