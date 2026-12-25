// The copy of a job's report, its result and its events, that the runner sends to the server. Every secret is hidden in
// every text, and a key can be any short word, such as 'model' or 'error' for a local AI server. So the fixed words, ids
// and commits that are the runner's or the server's own are put back afterwards, each at its known place only: the server
// refuses a report without them. They are put back whatever the key's length. None of them can carry a key, except two
// kinds of command: those of a full test run, with what each was expected to show, and the one a task's test run failed
// on. Both are put back because the server sent them with the job and has them stored already, so nothing new reaches it.
// It makes its repair task and its search for the breaking change from the first, which a hidden word would weaken or
// break, and it compares the second with the first to tell a failure of the main line from one of the change. Every
// other command stays hidden.
//
// The names of fields are the runner's own and stay as they are, whatever the key. Names that come from outside are hidden
// as redactDeep hides them: those in a deploy's state, of fields a reviewer's model added to a finding, and in a role's
// answer. A role's answer keeps what the job's schema fixes: the names it declares, and at each place that offers words
// to choose from, a value that is one of them. In the commands, paths and ids that the schema declares (AS_GIVEN) only
// the longSecrets are hidden, so that a key such as 'test' leaves `npm test` and the server can work with the answer.
//
// In paths only the longSecrets are hidden, so that a short key such as 'auth' leaves them readable. The paths are in four
// places: `files_changed` of a build (the server judges the change by them), `files` of a merge result (the files that
// clash), `path` of each entry in `blocks` of a checks result, and `path` of a review finding. The text beside them hides
// every key. Nothing is written into the given objects.

import { longSecrets, redact, redactDeep } from './hide-secrets.ts';
import { MERGE_WHYS } from '../shared/runner-api.ts';
import type { JobPayload, JobResult, RunnerEvent } from '../shared/runner-api.ts';

type Fits = (value: unknown) => boolean;
const always: Fits = () => true;
const isCommit: Fits = (v) => typeof v === 'string' && /^[0-9a-f]{7,64}$/.test(v);
/** The windows of a model run's limits: the server takes no others there. */
const isRunWindow: Fits = (v) => v === 'five_hour' || v === 'week';
/** The windows of a result's limit: those, and the two a connected AI server gives. */
const isWindow: Fits = (v) => isRunWindow(v) || v === 'rate' || v === 'quota';
const isSeverity: Fits = (v) => v === 'blocking' || v === 'follow_up';
const isMergeWhy: Fits = (v) => (MERGE_WHYS as readonly unknown[]).includes(v);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const field = (v: unknown, name: string): unknown => (isObject(v) ? v[name] : undefined);

/** A path with only the longSecrets hidden. A value that is not text stays `hidden`, as it is in the rest of the report. */
const hidePath = (path: unknown, hidden: unknown, secrets: readonly string[]): unknown =>
  typeof path === 'string' ? redact(path, longSecrets(secrets)) : hidden;

/** Hides the path in `name` by the rule for paths. */
function hidePathIn(copy: unknown, from: unknown, name: string, secrets: readonly string[]): void {
  if (isObject(copy) && isObject(from) && name in copy && name in from) copy[name] = hidePath(from[name], copy[name], secrets);
}

/** The same for the list of paths in `name`. */
function hidePathList(copy: unknown, from: unknown, name: string, secrets: readonly string[]): void {
  const given = field(from, name);
  const hidden = field(copy, name);
  if (isObject(copy) && Array.isArray(given) && Array.isArray(hidden)) copy[name] = hidden.map((x, i) => hidePath(given[i], x, secrets));
}

/** The same for `name` in each entry of a list. */
function hidePathEach(copy: unknown, from: unknown, name: string, secrets: readonly string[]): void {
  if (Array.isArray(copy) && Array.isArray(from)) copy.forEach((entry, i) => hidePathIn(entry, from[i], name, secrets));
}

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
 * The fields of a role's answer in which only the longSecrets are hidden, where the schema declares them: a command or
 * what it must print, a path or an id that is wrong makes the answer useless, and a key this short is an ordinary word.
 * `text` is one text, `list` a list of texts; a value of another shape is hidden like any other.
 */
const AS_GIVEN = new Map<string, 'text' | 'list'>([
  ['cmd', 'text'], ['expect', 'text'], ['install', 'text'],
  ['files', 'list'], ['sensitive_areas', 'list'],
  ['id', 'text'], ['deps', 'list'], ['goal', 'text'], ['part', 'text'], ['parts_finished', 'list'],
]);

const isText = (v: unknown): boolean => typeof v === 'string';

/** The hidden copy of a field that the schema declares under this name. */
function hideDeclared(name: string, value: unknown, schema: unknown, secrets: readonly string[]): unknown {
  const shape = AS_GIVEN.get(name);
  const fits = shape === 'text' ? isText(value) : shape === 'list' && Array.isArray(value) && value.every(isText);
  return hideAnswer(value, schema, fits ? longSecrets(secrets) : secrets);
}

/**
 * A role's answer with every secret hidden, but for what its schema fixes at this very place and the fields of AS_GIVEN.
 * Where the answer has another shape than the schema, or there is no schema, it is hidden as redactDeep hides it.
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
  const own = entries.filter(([name]) => declared(name)).map(([name, x]) => [name, hideDeclared(name, x, field(properties, name), secrets)]);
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
  const verdict = field(copy, 'verdict');
  const findings = field(field(result, 'verdict'), 'findings');
  if (kind === 'review' && isObject(verdict) && Array.isArray(findings)) verdict.findings = findings.map((f) => hideFinding(f, list));
  if (kind === 'build') hidePathList(copy, result, 'files_changed', list);
  if (kind === 'merge') hidePathList(copy, result, 'files', list);
  if (kind === 'checks') hidePathEach(field(copy, 'blocks'), field(result, 'blocks'), 'path', list);
  if (kind === 'review') hidePathEach(field(field(copy, 'verdict'), 'findings'), field(field(result, 'verdict'), 'findings'), 'path', list);
  putBack(copy, result, 'outcome');
  for (const name of ['head_sha', 'base_sha', 'sha', 'revert_sha']) putBack(copy, result, name, isCommit);
  if (kind === 'build' || kind === 'review' || kind === 'role') putBack(field(copy, 'limit'), field(result, 'limit'), 'window', isWindow);
  if (kind === 'merge') putBack(copy, result, 'why', isMergeWhy);
  if (kind === 'review') putBackEach(field(field(copy, 'verdict'), 'findings'), field(field(result, 'verdict'), 'findings'), 'severity', isSeverity);
  if (kind === 'checks') putBack(field(copy, 'failed'), field(result, 'failed'), 'cmd');
  if (kind === 'checks') putBackEach(field(copy, 'blocks'), field(result, 'blocks'), 'rule');
  if (kind === 'batch') for (const name of ['cmd', 'expect']) putBackEach(field(copy, 'failures'), field(result, 'failures'), name);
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
      putBackEach(field(data, 'limits'), from.data.limits, 'window', isRunWindow);
    }
    if (from.kind === 'check_run') {
      putBack(data, from.data, 'layer');
      putBack(data, from.data, 'tree_sha', isCommit);
    }
  });
  return copy;
}
