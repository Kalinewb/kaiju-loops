// Providers that do not know, or ignore, the strict answer form (`response_format`): the form is also told in words, a
// refusal of it is asked once more without it, and a fenced answer or one after a <think> block is still read. Against
// small fake servers on this machine; no outside network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { defaultAdapters } from '../runner/adapters/index.ts';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const KEY = 'test-key-not-real';
const SYSTEM = 'You review changes.';
const SCHEMA = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'], additionalProperties: false };
const ANSWER = '{"verdict":"pass"}';
const FENCE = '```';

type Answer = (res: ServerResponse) => void;

/** A fake provider: the first request gets the first answer, and so on; the last answer is repeated. */
async function fake(t: TestContext, ...answers: Answer[]) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      answers[Math.min(requests.length, answers.length) - 1](res);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { address, requests, env: { OPENAI_BASE_URL: address, OPENAI_API_KEY: KEY } as Record<string, string> };
}

const send = (status: number, body: unknown): Answer => (res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const completion = (content: string): Answer =>
  send(200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
const refusal = (status = 400, message = 'Unknown parameter: response_format'): Answer => send(status, { error: { message } });
const silence: Answer = () => {};

/** One run of the adapter, with a schema unless the test says otherwise. Neither its result nor its log may hold the key. */
async function run(env: Record<string, string>, more: Partial<RoleRun> = {}, send_?: typeof fetch) {
  const log: string[] = [];
  const result = await createOpenAiCompatAdapter({ models: [], fetch: send_ }).run({
    runId: 'run-1', cwd: '/nowhere', system: SYSTEM, prompt: 'Review this.', model: 'fake-strong', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false }, output: { schema: SCHEMA },
    budget: { maxSeconds: 30 }, env, signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: () => { throw new Error('this adapter must never start a process'); },
    ...more,
  });
  assert.ok(!JSON.stringify(result).includes(KEY), `the key is in the result: ${JSON.stringify(result)}`);
  assert.ok(!log.join('').includes(KEY), `the key is in the log: ${log.join('')}`);
  return { result, log: log.join('') };
}

test('with a schema the system message holds the role\'s own text, then the schema', async (t) => {
  const server = await fake(t, completion(ANSWER));
  const { result } = await run(server.env);
  assert.equal(result.state, 'ok');
  const [system, user] = server.requests[0].messages;
  const [own, form, ...more] = system.content.split('\n\n');
  assert.equal(own, SYSTEM);
  assert.deepEqual(more, [], 'one paragraph is added');
  const [words, schema, ...after] = form.split('\n');
  assert.match(words, /one JSON object and nothing before or after it.*JSON Schema/);
  assert.deepEqual(JSON.parse(schema), SCHEMA);
  assert.deepEqual(after, [], 'the schema is on one line');
  assert.deepEqual(user, { role: 'user', content: 'Review this.' });
  assert.ok(server.requests[0].response_format, 'the strict form is still sent beside the words');
});

test('without a schema the request is as it was, and a refusal that names the answer form is not asked again', async (t) => {
  const server = await fake(t, completion('Looks fine.'));
  const { result } = await run(server.env, { output: undefined });
  assert.equal(result.state, 'ok');
  assert.deepEqual(server.requests, [{ model: 'fake-strong', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Review this.' }] }]);

  const refusing = await fake(t, refusal());
  assert.equal((await run(refusing.env, { output: undefined })).result.state, 'error');
  assert.equal(refusing.requests.length, 1);
});

test('a server that refuses response_format is asked once more without it, with the same messages', async (t) => {
  for (const [status, body] of [
    [400, { error: { message: 'Unknown parameter: response_format' } }],
    [422, { detail: [{ loc: ['body', 'response_format'], msg: 'extra fields not permitted' }] }],
    [400, { error: { message: "'JSON_SCHEMA' is not supported by this model" } }],
    [422, { message: 'This model does not support Structured Outputs.' }],
    [400, 'response_format is not supported'],
  ] as [number, unknown][]) {
    const server = await fake(t, send(status, body), completion(ANSWER));
    const { result, log } = await run(server.env);
    assert.equal(result.state, 'ok', `HTTP ${status} ${JSON.stringify(body)}: ${result.text}`);
    assert.deepEqual(result.structured, { verdict: 'pass' });
    assert.deepEqual(result.usage, { tokensIn: 120, tokensOut: 30, costEstimated: false });
    assert.equal(server.requests.length, 2);
    const { response_format, ...first } = server.requests[0];
    assert.ok(response_format);
    assert.deepEqual(server.requests[1], first);
    assert.equal(log.split('\n').filter((line) => line.includes('once more without it')).length, 1, log);
  }
});

test('a refusal about something else is asked once, and there is never a third request', async (t) => {
  for (const [status, message] of [[400, 'The request is too long'], [422, 'Unknown model'], [500, 'response_format broke the server']] as [number, string][]) {
    const server = await fake(t, refusal(status, message), completion(ANSWER));
    const { result } = await run(server.env);
    assert.equal(result.state, status === 500 ? 'env_failed' : 'error', `HTTP ${status}`);
    assert.equal(result.text, message);
    assert.equal(server.requests.length, 1, `HTTP ${status}`);
  }

  const twice = await fake(t, refusal(400), refusal(422, 'Still no response_format'), completion(ANSWER));
  const { result } = await run(twice.env);
  assert.equal(result.state, 'error');
  assert.equal(result.text, 'Still no response_format');
  assert.equal(twice.requests.length, 2);
});

test('what the second answer gives is the result, a failure too', async (t) => {
  for (const [status, state] of [[429, 'limit'], [401, 'env_failed'], [503, 'env_failed']] as [number, string][]) {
    const server = await fake(t, refusal(), send(status, { error: { message: 'Not now' } }));
    const { result } = await run(server.env);
    assert.equal(result.state, state, `HTTP ${status}`);
    assert.match(result.text, /Not now/);
    assert.equal(server.requests.length, 2);
  }
});

test('a fenced answer and one after a <think> block are read, alone and together', async (t) => {
  const thought = '<think>\nMaybe {"verdict":"fail"}?\n```json\n{}\n```\n</think>';
  for (const answer of [
    `${FENCE}\n${ANSWER}\n${FENCE}`,
    `${FENCE}json\n${ANSWER}\n${FENCE}`,
    `\n  ${FENCE}JSON\r\n${ANSWER}\r\n${FENCE}  \n`,
    `${thought}\n${ANSWER}`,
    `${thought}\n\n${FENCE}json\n${ANSWER}\n${FENCE}`,
    `\n${thought}${FENCE}\n${ANSWER}\n${FENCE}\n`,
  ]) {
    const server = await fake(t, completion(answer));
    const { result } = await run(server.env);
    assert.equal(result.state, 'ok', `${JSON.stringify(answer)}: ${result.text}`);
    assert.deepEqual(result.structured, { verdict: 'pass' });
    assert.equal(result.text, answer, 'the text stays the answer as it came');
  }

  const fences = `{"verdict":"use ${FENCE} around code"}`;
  const server = await fake(t, completion(`${FENCE}json\n${fences}\n${FENCE}`));
  assert.deepEqual((await run(server.env)).result.structured, { verdict: `use ${FENCE} around code` });
});

test('JSON with words around it, two fences and an unfinished fence are not read, and the tokens are counted', async (t) => {
  const fenced = `${FENCE}json\n${ANSWER}\n${FENCE}`;
  for (const answer of [
    `The verdict is ${ANSWER}.`,
    `Here it is:\n${fenced}`,
    `${fenced}\nThat is all.`,
    `${fenced}\n${fenced}`,
    `${FENCE}json\n${ANSWER}`,
    `${ANSWER}\n${FENCE}`,
    `<think>not finished ${ANSWER}`,
    `<think>a</think><think>b</think>${ANSWER}`,
    `So <think>a</think>${ANSWER}`,
  ]) {
    const server = await fake(t, completion(answer));
    const { result } = await run(server.env);
    assert.equal(result.state, 'error', JSON.stringify(answer));
    assert.match(result.text, /^The answer was not valid: it is not the JSON that was asked for \(finish_reason stop\)\. It began: /);
    assert.equal(result.structured, undefined);
    assert.deepEqual(result.usage, { tokensIn: 120, tokensOut: 30, costEstimated: false });
  }
});

test('stopping the run during the second request ends it as aborted', async (t) => {
  const stop = new AbortController();
  const server = await fake(t, refusal(), () => stop.abort());
  const { result } = await run(server.env, { signal: stop.signal });
  assert.equal(result.state, 'aborted');
  assert.equal(server.requests.length, 2);
});

test('one time budget covers both requests', async (t) => {
  const server = await fake(t, refusal(), silence);
  const signals: unknown[] = [];
  const watched: typeof fetch = (input, init) => { signals.push(init?.signal); return fetch(input, init); };
  const { result } = await run(server.env, { budget: { maxSeconds: 1 } }, watched);
  assert.equal(result.state, 'timeout');
  assert.match(result.text, /within 1 seconds/);
  assert.equal(server.requests.length, 2);
  assert.equal(signals[0], signals[1], 'the second request does not get a budget of its own');
});

test('a refusal that repeats the key puts it in neither the result nor the log', async (t) => {
  const echo = refusal(400, `response_format is not allowed for key ${KEY}`);
  for (const second of [completion(ANSWER), echo]) {
    const server = await fake(t, echo, second);
    const { log } = await run(server.env); // run() looks for the key
    assert.match(log, /not allowed for key \[key\]/);
    assert.equal(server.requests.length, 2);
  }
});

test('a review by a server that ignores response_format and answers in a fence gives the verdict', async (t) => {
  const verdict = { pass: true, summary: 'Looks right.', findings: [] };
  const server = await fake(t, completion(`<think>Reading the change.</think>\n${FENCE}json\n${JSON.stringify(verdict)}\n${FENCE}`));
  const remote = makeRemote();
  const home = tempDir('vibmngr-loose-json-home-');
  t.after(() => { remote.close(); rmSync(home, { recursive: true, force: true }); });
  const head = pushCommit(remote.remote, { 'built.txt': 'built\n' }, 'Add built.txt');

  const env: JobEnv = {
    home: new RunnerHome(home), adapters: defaultAdapters(), defaultAdapter: null, secrets: { OPENAI_BASE_URL: server.address },
    emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now,
  };
  const payload: ReviewPayload = {
    kind: 'review',
    project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' },
    task: { id: 'N-1', title: 'Add a file', body: 'Add built.txt.', hint: null, checks: [], files: [], allow_test_edits: false },
    attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
    role: { provider_kind: 'openai-compat', model: 'local-model', tier: 'standard', effort: 'medium' },
    base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null,
  };
  const res = await runReview(env, payload);
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(res.verdict?.pass, true);
  assert.equal(res.verdict?.summary, 'Looks right.');
  assert.equal(server.requests.length, 1);
  assert.match(server.requests[0].messages[0].content, /"pass"/, 'the fields that are wanted are named in words');
});
