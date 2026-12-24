// The copy of a job's report, its result and its events, that the runner sends to the server. Every secret is hidden in
// every text, and a key can be any short word, such as 'model' or 'error' for a local AI server. So the fixed words, ids
// and commits that are the runner's or the server's own are put back afterwards, each at its known place only: the server
// refuses a report without them. None of these can carry a key, so they are put back whatever the key's length.
//
// The names of fields are the runner's own and stay as they are, whatever the key. Names that come from outside are hidden
// as redactDeep hides them: those in a deploy's state, of fields a reviewer's model added to a finding, and in a role's
// answer. A role's answer keeps only what the job's schema fixes: the names it declares, and at each place that offers
// words to choose from, a value that is one of them. In the paths of the files a build changed only the longSecrets are
// hidden: the server judges the change by these paths, so a short key such as 'auth' must not change them. Nothing is
// written into the given objects.

import { longSecrets, redact, redactDeep } from './hide-secrets.ts';
import { MERGE_WHYS } from '../shared/runner-api.ts';
import type { BuildResult, JobPayload, JobResult, RunnerEvent } from '../shared/runner-api.ts';

type Fits = (value: unknown) => boolean;
const always: Fits = () => true;
const isCommit: Fits = (v) => typeof v === 'string' && /^[0-9a-f]{7,64}$/.test(v);
const isWindow: Fits = (v) => v === 'five_hour' || v === 'week';
const isSeverity: Fits = (v) => v === 'blocking' || v === 'follow_up';
const isMergeWhy: Fits = (v) => (MERGE_WHYS as readonly unknown[]).includes(v);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const field = (v: unknown, name: string): unknown => (isObject(v) ? v[name] : undefined);

/** A copy with every secret hidden in every text and every field name kept: for data whose names are the runner's own. */
function hideValues(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redact(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => hideValues(entry, secrets));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, x]) => [name, hideValues(x, secrets)]));
  return value;
}

/** Hides what stands in `name` as data from outside: the names inside it too. */
function hideOutside(copy: unknown, from: unknown, name: string, secrets: readonly string[]): void {
  if (isObject(copy) && isObject(from) && name in from) copy[name] = redactDeep(from[name], secrets);
}

/**
 * A role's answer with every secret hidden, but for what its schema fixes at this very place. Where the answer has another
 * shape than the schema, or there is no schema, nothing is fixed and it is hidden as redactDeep hides it.
 */
function hideAnswer(value: unknown, schema: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    const words = field(schema, 'enum');
    return Array.isArray(words) && words.includes(value) ? value : redact(value, secrets);
  }
  if (Array.isArray(value)) return value.map((entry) => hideAnswer(entry, field(schema, 'items'), secrets));
  if (!isObject(value)) return value;
  const properties = field(schema, 'properties');
  const entries = Object.entries(value);
  const declared = (name: string): boolean => isObject(properties) && Object.hasOwn(properties, name);
  const others = Object.fromEntries(entries.filter(([name]) => !declared(name)));
  const own = entries.filter(([name]) => declared(name)).map(([name, x]) => [name, hideAnswer(x, field(properties, name), secrets)]);
  return { ...redactDeep(others, secrets), ...Object.fromEntries(own) };
}

const FINDING_FIELDS = ['severity', 'text', 'path'];

/** A finding is passed on as the reviewer's model wrote it: a field it added is data from outside, its name included. */
function hideFinding(finding: unknown, secrets: readonly string[]): unknown {
  if (!isObject(finding)) return redactDeep(finding, secrets);
  const entries = Object.entries(finding);
  const added = Object.fromEntries(entries.filter(([name]) => !FINDING_FIELDS.includes(name)));
  const own = entries.filter(([name]) => FINDING_FIELDS.includes(name)).map(([name, x]) => [name, redactDeep(x, secrets)]);
  return { ...redactDeep(added, secrets), ...Object.fromEntries(own) };
}

/** Puts the value of `name` in `from` back into the copy, when both have that field and the value fits. */
function putBack(copy: unknown, from: unknown, name: string, fits: Fits = always): void {
  if (isObject(copy) && isObject(from) && name in copy && name in from && fits(from[name])) copy[name] = from[name];
}

/** The same for each entry of a list: the copy's entries stand in the order of the given ones. */
function putBackEach(copy: unknown, from: unknown, name: string, fits: Fits = always): void {
  if (Array.isArray(copy) && Array.isArray(from)) copy.forEach((entry, i) => putBack(entry, from[i], name, fits));
}

/** The hidden copy of the result of a job of this kind. `schema` is the one a role's answer was asked for in. */
export function hideResult(kind: JobPayload['kind'], result: JobResult, secrets: Iterable<string>, schema?: object): JobResult {
  const list = [...secrets];
  const copy = hideValues(result, list) as JobResult;
  if (kind === 'role' && isObject(copy) && 'answer' in copy) copy.answer = hideAnswer(field(result, 'answer'), schema, list);
  if (kind === 'deploy') hideOutside(copy, result, 'state', list);
  const files = field(result, 'files_changed');
  if (kind === 'build' && Array.isArray(files)) {
    const inPaths = longSecrets(list);
    (copy as BuildResult).files_changed = files.map((path: string) => redact(path, inPaths));
  }
  const verdict = field(copy, 'verdict');
  const findings = field(field(result, 'verdict'), 'findings');
  if (kind === 'review' && isObject(verdict) && Array.isArray(findings)) verdict.findings = findings.map((f) => hideFinding(f, list));
  putBack(copy, result, 'outcome');
  for (const name of ['head_sha', 'base_sha', 'sha', 'revert_sha']) putBack(copy, result, name, isCommit);
  if (kind === 'build' || kind === 'review' || kind === 'role') putBack(field(copy, 'limit'), field(result, 'limit'), 'window', isWindow);
  if (kind === 'merge') putBack(copy, result, 'why', isMergeWhy);
  if (kind === 'review') putBackEach(field(field(copy, 'verdict'), 'findings'), field(field(result, 'verdict'), 'findings'), 'severity', isSeverity);
  if (kind === 'checks') putBackEach(field(copy, 'blocks'), field(result, 'blocks'), 'rule');
  if (kind === 'bisect' || kind === 'deploy') putBackEach(field(copy, 'outcomes'), field(result, 'outcomes'), 'code');
  if (kind === 'bisect') {
    // Task ids, which the server gave.
    putBack(copy, result, 'culprit');
    const suspects = field(result, 'suspects');
    if (Array.isArray(suspects) && isObject(copy) && 'suspects' in copy) copy.suspects = [...suspects];
  }
  return copy;
}

/** The hidden copy of a job's events. */
export function hideEvents(events: readonly RunnerEvent[], secrets: Iterable<string>): RunnerEvent[] {
  const copy = hideValues(events, [...secrets]) as RunnerEvent[];
  copy.forEach((event, i) => {
    const from = events[i]!;
    putBack(event, from, 'id');
    putBack(event, from, 'kind');
    const data = field(event, 'data');
    if (from.kind === 'model_run') {
      putBack(data, from.data, 'role');
      putBack(data, from.data, 'state');
      putBackEach(field(data, 'limits'), from.data.limits, 'window', isWindow);
    }
    if (from.kind === 'check_run') {
      putBack(data, from.data, 'layer');
      putBack(data, from.data, 'tree_sha', isCommit);
    }
  });
  return copy;
}
