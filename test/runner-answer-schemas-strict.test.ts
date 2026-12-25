// What one side sends is checked against the rules of the other (contract testing). The OpenAI-compatible adapter asks
// for every answer in the strict form, and a server that follows it refuses a schema that leaves an object open, leaves
// a key out of `required` or gives a key no type. So every answer schema keeps those three rules.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';
import { RunnerHome } from '../runner/git.ts';
import { REVIEW_SCHEMA, runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { PLAIN_SCHEMA } from '../server/engine/plain.ts';
import { FINDINGS_SCHEMA } from '../server/engine/roles/findings.ts';
import { GOALS_PARTS_SCHEMA, GOALS_SCHEMA } from '../server/engine/roles/goals.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { LOOKS_SCHEMA } from '../server/engine/roles/looks.ts';
import { MOCK_SCHEMA } from '../server/engine/roles/mock.ts';
import { PM_KIND_SCHEMA, PM_SCHEMA } from '../server/engine/roles/pm.ts';
import { PROMISES_SCHEMA } from '../server/engine/roles/promises.ts';
import { READ_SCHEMA } from '../server/engine/roles/setup.ts';
import { SPLIT_SCHEMA } from '../server/engine/roles/split.ts';
import { START_SCHEMA } from '../server/engine/roles/start.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { ReviewResult, RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

/** Every place in a schema that breaks a rule of the strict form, as "where: what". */
function faults(schema: any, at = 'answer'): string[] {
  const found: string[] = [];
  if (schema?.type === undefined && schema?.anyOf === undefined) found.push(`${at}: no type`);
  if ([schema?.type].flat().includes('object') || schema?.properties) {
    if (schema.additionalProperties !== false) found.push(`${at}: additionalProperties is not false`);
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      if (!schema.required?.includes(name)) found.push(`${at}.${name}: not required`);
      found.push(...faults(property, `${at}.${name}`));
    }
  }
  if (schema?.items) found.push(...faults(schema.items, `${at}[]`));
  for (const [i, one] of (schema?.anyOf ?? []).entries()) found.push(...faults(one, `${at}|${i}`));
  return found;
}

test('the checker names a fault for each of the three rules, also deep inside', () => {
  const good = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string' } } };
  assert.deepEqual(faults(good), []);
  assert.deepEqual(faults({ ...good, additionalProperties: undefined }), ['answer: additionalProperties is not false']);
  assert.deepEqual(faults({ ...good, required: [] }), ['answer.a: not required']);
  assert.deepEqual(faults({ ...good, properties: { a: { enum: ['x'] } } }), ['answer.a: no type']);
  const inList = { ...good, properties: { a: { type: 'array', items: { type: 'object', properties: { b: {} } } } } };
  assert.deepEqual(faults(inList), ['answer.a[]: additionalProperties is not false', 'answer.a[].b: not required', 'answer.a[].b: no type']);
});

test('every answer schema of a reading role keeps the strict rules', () => {
  const schemas = {
    REVIEW_SCHEMA, PM_SCHEMA, PM_KIND_SCHEMA, LEAD_SCHEMA, GOALS_SCHEMA, GOALS_PARTS_SCHEMA, FINDINGS_SCHEMA,
    SPLIT_SCHEMA, START_SCHEMA, LOOKS_SCHEMA, MOCK_SCHEMA, PROMISES_SCHEMA, READ_SCHEMA, PLAIN_SCHEMA,
  };
  for (const [name, schema] of Object.entries(schemas)) assert.deepEqual(faults(schema), [], name);
});

/** A provider on this machine that refuses a schema with a fault, as a strict server does, and else gives `verdict`. */
async function strictProvider(t: TestContext, verdict: unknown) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const format = JSON.parse(body).response_format?.json_schema;
      const found = format?.strict ? faults(format.schema) : ['no strict form was asked for'];
      res.writeHead(found.length ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(found.length
        ? { error: { message: `Invalid schema for response_format: ${found.join('; ')}` } }
        : { choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

const role: RoleInfo = { provider_kind: 'openai-compat', model: null, tier: 'strong', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** A real review by the OpenAI-compatible adapter, whose model answers with `verdict`. */
async function reviewed(t: TestContext, verdict: unknown): Promise<ReviewResult> {
  const address = await strictProvider(t, verdict);
  const remote = makeRemote(), base = tempDir('vibmngr-review-strict-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const head = pushCommit(remote.remote, { 'readme.txt': 'A project\n' }, 'A project');
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const env: JobEnv = {
    home: new RunnerHome(join(base, 'runner')), adapters: registryOf([createOpenAiCompatAdapter({ models: [{ id: 'fake-strong', tier: 'strong', label: 'Strong' }] })]),
    defaultAdapter: null, secrets: { OPENAI_BASE_URL: address }, emit: () => {}, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  return runReview(env, { kind: 'review', project, attempt, task, role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null });
}

test('a strict provider takes the review and its verdict comes back', async (t) => {
  const result = await reviewed(t, { pass: true, summary: 'Fine.', findings: [] });
  assert.equal(result.outcome, 'ok', result.detail);
  assert.deepEqual(result.verdict, { pass: true, blocking: 0, summary: 'Fine.', findings: [] });
});

test('a finding about no file is passed on without a path, and the server accepts the result', async (t) => {
  const findings = [
    { severity: 'follow_up', text: 'Say more in the summary.', path: null },
    { severity: 'follow_up', text: 'Name it better.', path: 'readme.txt' },
    { severity: 'follow_up', text: 'An empty path.', path: '' },
    { severity: 'follow_up', text: 'A path that is no text.', path: 7 },
  ];
  const result = await reviewed(t, { pass: true, summary: 'Fine.', findings });
  assert.equal(result.outcome, 'ok', result.detail);
  assert.deepEqual(result.verdict?.findings, [
    { severity: 'follow_up', text: 'Say more in the summary.' },
    { severity: 'follow_up', text: 'Name it better.', path: 'readme.txt' },
    { severity: 'follow_up', text: 'An empty path.' },
    { severity: 'follow_up', text: 'A path that is no text.' },
  ]);
  const accepted = parseResult('review', result);
  assert.ok(accepted.ok, JSON.stringify(accepted));
});
