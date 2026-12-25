// The OpenAI-compatible adapter against a small fake server on this machine. No outside network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';
import type { ModelInfo, RoleResult, RoleRun } from '../runner/adapters/types.ts';

const KEY = 'test-key-not-real';
const MODELS: ModelInfo[] = [
  { id: 'fake-small', tier: 'small', label: 'Small' },
  { id: 'fake-strong', tier: 'strong', label: 'Strong' },
];
const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'], additionalProperties: false };

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: any }
type Answer = (res: ServerResponse, seen: Seen) => void;

/** A fake provider: it records every request and answers as the test says. */
async function fake(t: TestContext, answer: Answer) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const seen: Seen = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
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

const send = (status: number, body: unknown, headers: Record<string, string> = {}): Answer => (res) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const completion = (content: unknown, more: object = {}): Answer =>
  send(200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', ...more }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
const silence: Answer = () => {};

async function runWith(env: Record<string, string>, more: Partial<RoleRun> = {}, send_?: typeof fetch) {
  const log: string[] = [];
  const adapter = createOpenAiCompatAdapter({ models: MODELS, fetch: send_ });
  const result = await adapter.run({
    runId: 'run-1', cwd: '/nowhere', system: 'You review changes.', prompt: 'Review this.', model: 'fake-strong', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false },
    budget: { maxSeconds: 30 }, env, signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: () => { throw new Error('this adapter must never start a process'); },
    ...more,
  });
  return { result, log: log.join('') };
}

/** Nothing that leaves the adapter may hold the key. */
function assertNoKey(out: { result: RoleResult; log: string }) {
  assert.ok(!JSON.stringify(out.result).includes(KEY), `the key is in the result: ${JSON.stringify(out.result)}`);
  assert.ok(!out.log.includes(KEY), `the key is in the log: ${out.log}`);
}

test('it says what it is: reading only, with the models the owner configured', () => {
  const adapter = createOpenAiCompatAdapter({ models: MODELS });
  assert.equal(adapter.kind, 'openai-compat');
  assert.deepEqual(adapter.capabilities, { edits: false, shell: false, structured: true, reportsCost: false, reportsLimits: false });
  assert.deepEqual(adapter.models(), MODELS);
});

test('a plain text answer: one request, the text and the tokens used', async (t) => {
  const server = await fake(t, completion('Looks fine.'));
  const out = await runWith(server.env);
  assert.equal(out.result.state, 'ok');
  assert.equal(out.result.text, 'Looks fine.');
  assert.equal(out.result.structured, undefined);
  assert.deepEqual(out.result.usage, { tokensIn: 120, tokensOut: 30, costEstimated: false });
  assert.deepEqual(out.result.limitsSeen, []);
  assert.ok(Number.isInteger(out.result.durationMs) && out.result.durationMs >= 0);
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/chat/completions');
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(request.body, {
    model: 'fake-strong',
    messages: [{ role: 'system', content: 'You review changes.' }, { role: 'user', content: 'Review this.' }],
  });
  assert.match(out.log, /fake-strong/);
  assert.match(out.log, /Looks fine\./);
  assertNoKey(out);
});

test('a local server needs no key, and a slash after the address is fine', async (t) => {
  const server = await fake(t, completion('Hello.'));
  const out = await runWith({ OPENAI_BASE_URL: `http://${server.host}/v1/` });
  assert.equal(out.result.state, 'ok');
  assert.equal(server.requests[0].url, '/v1/chat/completions');
  assert.equal(server.requests[0].headers.authorization, undefined);
});

test('a short stand-in key does not mangle the answer', async (t) => {
  const server = await fake(t, completion('{"verdict":"extra"}'));
  const out = await runWith({ ...server.env, OPENAI_API_KEY: 'x' }, { output: { schema: SCHEMA } });
  assert.deepEqual(out.result.structured, { verdict: 'extra' });
});

test('a structured answer: the schema goes with the request and the answer comes back parsed', async (t) => {
  const server = await fake(t, completion('{"verdict":"pass"}'));
  const out = await runWith(server.env, { output: { schema: SCHEMA } });
  assert.equal(out.result.state, 'ok');
  assert.equal(out.result.text, '{"verdict":"pass"}');
  assert.deepEqual(out.result.structured, { verdict: 'pass' });
  assert.deepEqual(server.requests[0].body.response_format, { type: 'json_schema', json_schema: { name: 'answer', schema: SCHEMA, strict: true } });
  assertNoKey(out);
});

test('an answer that is not the asked JSON is an error, and the tokens are still counted', async (t) => {
  const server = await fake(t, completion('I think it passes', { finish_reason: 'length' }));
  const out = await runWith(server.env, { output: { schema: SCHEMA } });
  assert.equal(out.result.state, 'error');
  assert.match(out.result.text, /answer was not valid.*asked for \(finish_reason length\)/);
  assert.equal(out.result.structured, undefined);
  assert.equal(out.result.usage.tokensIn, 120);
});

test('an answer with no text is an error, not an empty success', async (t) => {
  for (const [answer, expected] of [
    [completion(null, { message: { content: null, refusal: 'I will not.' } }), /not valid.*no text \(finish_reason stop\): I will not\./],
    [send(200, '<html>a web page</html>'), /not valid.*no text.*a web page/],
    [send(200, { choices: [] }), /not valid.*no text/],
  ] as [Answer, RegExp][]) {
    const server = await fake(t, answer);
    const out = await runWith(server.env);
    assert.equal(out.result.state, 'error');
    assert.match(out.result.text, expected);
  }
});

test('429 is a rate limit that lifts after Retry-After seconds', async (t) => {
  const server = await fake(t, send(429, { error: { message: 'Slow down', type: 'requests', code: 'rate_limit_exceeded' } }, { 'retry-after': '60' }));
  const before = Date.now();
  const out = await runWith(server.env);
  assert.equal(out.result.state, 'limit');
  assert.equal(out.result.limit?.window, 'rate');
  assert.ok(out.result.limit!.resetsAt! >= before + 60_000 && out.result.limit!.resetsAt! <= Date.now() + 60_000);
  assert.match(out.result.limit!.tech, /Rate limit.*429.*retry after .*Slow down/);
  assertNoKey(out);
});

test('429 with insufficient_quota is a used-up quota; Retry-After may be a date', async (t) => {
  for (const error of [{ message: 'No credit', code: 'insufficient_quota' }, { message: 'No credit', type: 'insufficient_quota' }]) {
    const server = await fake(t, send(429, { error }, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }));
    const { result } = await runWith(server.env);
    assert.equal(result.state, 'limit');
    assert.equal(result.limit?.window, 'quota');
    assert.equal(result.limit?.resetsAt, Date.UTC(2026, 9, 21, 7, 28));
    assert.match(result.limit!.tech, /Quota used up.*No credit/);
  }
});

test('429 without a usable Retry-After names no reset time', async (t) => {
  for (const retry of [undefined, 'soon', '-5', '99999999999999999']) {
    const server = await fake(t, send(429, 'busy', retry === undefined ? {} : { 'retry-after': retry }));
    const { result } = await runWith(server.env);
    assert.equal(result.state, 'limit', `Retry-After ${retry}`);
    assert.equal(result.limit?.resetsAt, undefined, `Retry-After ${retry}`);
  }
});

test('401 and 403 are a problem with the setup, not with the work, and a repeated key is taken out', async (t) => {
  for (const status of [401, 403]) {
    // The long filler puts the key across the point where the message is cut.
    for (const message of [`Incorrect API key: ${KEY}`, `${'x'.repeat(290)} ${KEY}`]) {
      const server = await fake(t, send(status, { error: { message } }));
      const out = await runWith(server.env);
      assert.equal(out.result.state, 'env_failed');
      assert.match(out.result.text, new RegExp(`key was refused \\(HTTP ${status}`));
      assert.ok(!out.result.text.includes('test-key'), out.result.text);
      assertNoKey(out);
    }
  }
});

test('a key repeated in a successful answer is taken out too', async (t) => {
  const server = await fake(t, completion(`your key is ${KEY}`));
  const out = await runWith(server.env);
  assert.equal(out.result.text, 'your key is [key]');
  assertNoKey(out);
});

test('other failures give the server\'s own message, shortened', async (t) => {
  for (const [status, body, expected, state] of [
    [500, { error: { message: 'The model crashed' } }, /^The model crashed$/, 'env_failed'],
    [404, { error: 'model "fake-strong" not found' }, /^model "fake-strong" not found$/, 'env_failed'],
    [400, { message: 'bad schema' }, /^bad schema$/, 'error'],
    [502, 'Bad gateway\n\nfrom the proxy', /^Bad gateway from the proxy$/, 'env_failed'],
    [503, '', /^HTTP 503 from 127\.0\.0\.1:\d+ with no message$/, 'env_failed'],
    [500, 'y'.repeat(5000), /^y{300}…$/, 'env_failed'],
  ] as [number, unknown, RegExp, string][]) {
    const server = await fake(t, send(status, body));
    const out = await runWith(server.env);
    assert.equal(out.result.state, state, `HTTP ${status}`);
    assert.match(out.result.text, expected);
    assertNoKey(out);
  }
});

test('nobody listening, or a name that does not resolve, is env_failed', async (t) => {
  const server = await fake(t, silence);
  await server.close();
  const refused = await runWith(server.env);
  assert.equal(refused.result.state, 'env_failed');
  assert.match(refused.result.text, /Could not reach 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
  assertNoKey(refused);

  const noName: typeof fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); };
  const unknown = await runWith({ OPENAI_BASE_URL: 'http://nowhere.invalid/v1' }, {}, noName);
  assert.equal(unknown.result.state, 'env_failed');
  assert.match(unknown.result.text, /nowhere\.invalid \(ENOTFOUND\)/);
});

test('a missing or unusable address is env_failed and repeats nothing of it', async () => {
  for (const [env, expected] of [
    [{}, /OPENAI_BASE_URL is not set/],
    [{ OPENAI_BASE_URL: '127.0.0.1:1234/v1' }, /not an http or https address/],
    [{ OPENAI_BASE_URL: `http://user:${KEY}@127.0.0.1:1/v1` }, /Could not reach 127\.0\.0\.1:1 /],
  ] as [Record<string, string>, RegExp][]) {
    const out = await runWith(env);
    assert.equal(out.result.state, 'env_failed');
    assert.match(out.result.text, expected);
    assertNoKey(out);
  }
});

test('a key that cannot be sent is not quoted in the failure', async (t) => {
  const server = await fake(t, completion('Hello.'));
  const out = await runWith({ ...server.env, OPENAI_API_KEY: `${KEY}\nsecond-line` });
  assert.equal(out.result.state, 'env_failed');
  assertNoKey(out);
  assert.ok(!out.result.text.includes('second-line'));
});

test('stopping the run aborts the request', async (t) => {
  const stop = new AbortController();
  const server = await fake(t, () => stop.abort());
  const out = await runWith(server.env, { signal: stop.signal });
  assert.equal(out.result.state, 'aborted');
  assert.equal(server.requests.length, 1);
  assertNoKey(out);
});

test('a run that was already stopped asks nothing', async (t) => {
  const server = await fake(t, completion('Hello.'));
  const { result } = await runWith(server.env, { signal: AbortSignal.abort() });
  assert.equal(result.state, 'aborted');
  assert.equal(server.requests.length, 0);
});

test('the time budget ends a request that gets no answer', async (t) => {
  const server = await fake(t, silence);
  const out = await runWith(server.env, { budget: { maxSeconds: 0.2 } });
  assert.equal(out.result.state, 'timeout');
  assert.match(out.result.text, /within 0\.2 seconds/);
  assert.ok(out.result.durationMs >= 150, `took ${out.result.durationMs} ms`);
  assertNoKey(out);
});

test('the time budget also covers an answer that starts and never ends', async (t) => {
  const server = await fake(t, (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"choices":'); });
  const { result } = await runWith(server.env, { budget: { maxSeconds: 0.2 } });
  assert.equal(result.state, 'timeout');
});

test('fetch giving up on a silent server is a timeout, not a broken computer', async () => {
  const gaveUp: typeof fetch = async () => { throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }); };
  const { result } = await runWith({ OPENAI_BASE_URL: 'http://127.0.0.1:1234/v1' }, {}, gaveUp);
  assert.equal(result.state, 'timeout');
});

test('a run that asks to change files is refused without any request', async (t) => {
  const server = await fake(t, completion('Done.'));
  const { result } = await runWith(server.env, { access: { mode: 'write', writable: ['/nowhere'], tools: ['read', 'edit'], network: false } });
  assert.equal(result.state, 'error');
  assert.match(result.text, /cannot change files/);
  assert.equal(server.requests.length, 0);
});

// What a person reads in Simple mode: no address, no number, no key, no variable name.
function assertPlain(plain: string, host: string) {
  assert.match(plain, /^[A-Z].*\.$/);
  assert.doesNotMatch(plain, /https?:|\/|\d|OPENAI|openai|URL/i, plain);
  assert.ok(!plain.includes(host) && !plain.includes(KEY), plain);
}

test('check: connected, with the number of models in the technical wording only', async (t) => {
  const server = await fake(t, send(200, { data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }));
  const answer = await createOpenAiCompatAdapter({ models: MODELS }).check(server.env);
  assert.equal(answer.ok, true);
  assert.match(answer.tech, /3 model\(s\)/);
  assert.match(answer.plain, /connected/);
  assertPlain(answer.plain, server.host);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, '/v1/models');
  assert.equal(server.requests[0].headers.authorization, `Bearer ${KEY}`);
});

test('check: still connected when the list of models cannot be read', async (t) => {
  const server = await fake(t, send(200, 'ok'));
  const answer = await createOpenAiCompatAdapter({ models: MODELS }).check(server.env);
  assert.equal(answer.ok, true);
  assert.match(answer.tech, /could not be read/);
});

test('check: a refused key says so in both wordings', async (t) => {
  for (const status of [401, 403]) {
    const server = await fake(t, send(status, { error: { message: `bad key ${KEY}` } }));
    const answer = await createOpenAiCompatAdapter({ models: MODELS }).check(server.env);
    assert.equal(answer.ok, false);
    assert.match(answer.tech, /the key was refused/);
    assert.match(answer.plain, /the key was refused/);
    assert.ok(!answer.tech.includes(KEY));
    assertPlain(answer.plain, server.host);
  }
});

test('check: no address, a wrong one, another failure and nobody listening are all not connected', async (t) => {
  const adapter = createOpenAiCompatAdapter({ models: MODELS });
  const broken = await fake(t, send(500, { error: { message: `boom ${KEY}` } }));
  const gone = await fake(t, silence);
  await gone.close();
  for (const [env, tech] of [
    [{ OPENAI_API_KEY: KEY }, /OPENAI_BASE_URL is not set/],
    [{ OPENAI_BASE_URL: 'nonsense' }, /not an http or https address/],
    [broken.env, /HTTP 500 .*boom \[key\]/],
    [gone.env, /could not reach .*ECONNREFUSED/],
  ] as [Record<string, string>, RegExp][]) {
    const answer = await adapter.check(env);
    assert.equal(answer.ok, false);
    assert.match(answer.tech, tech);
    assert.ok(!answer.tech.includes(KEY));
    assertPlain(answer.plain, gone.host);
  }
});
