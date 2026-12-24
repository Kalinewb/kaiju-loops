// The copy of a job's report, its result and its events, that the runner sends to the server. redactDeep hides the secrets
// in every value, and a key can be any short word, such as 'model' or 'error' for a local AI server. So the fixed words,
// ids and commits that are the runner's or the server's own are put back afterwards, each at its known place only: the
// server refuses a report without them. None of these can carry a key, so they are put back whatever the key's length.
// Every other value stays hidden. Nothing is written into the given objects.

import { redactDeep } from './hide-secrets.ts';
import type { JobPayload, JobResult, RunnerEvent } from '../shared/runner-api.ts';

type Fits = (value: unknown) => boolean;
const always: Fits = () => true;
const isCommit: Fits = (v) => typeof v === 'string' && /^[0-9a-f]{7,64}$/.test(v);
const isWindow: Fits = (v) => v === 'five_hour' || v === 'week';
const isSeverity: Fits = (v) => v === 'blocking' || v === 'follow_up';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const field = (v: unknown, name: string): unknown => (isObject(v) ? v[name] : undefined);

/** Puts the value of `name` in `from` back into the copy, when both have that field and the value fits. */
function putBack(copy: unknown, from: unknown, name: string, fits: Fits = always): void {
  if (isObject(copy) && isObject(from) && name in copy && name in from && fits(from[name])) copy[name] = from[name];
}

/** The same for each entry of a list: the copy's entries stand in the order of the given ones. */
function putBackEach(copy: unknown, from: unknown, name: string, fits: Fits = always): void {
  if (Array.isArray(copy) && Array.isArray(from)) copy.forEach((entry, i) => putBack(entry, from[i], name, fits));
}

/** The hidden copy of the result of a job of this kind. A role's answer and a deploy's state are hidden whole. */
export function hideResult(kind: JobPayload['kind'], result: JobResult, secrets: Iterable<string>): JobResult {
  const copy = redactDeep(result, secrets);
  putBack(copy, result, 'outcome');
  for (const name of ['head_sha', 'base_sha', 'sha', 'revert_sha']) putBack(copy, result, name, isCommit);
  if (kind === 'build' || kind === 'review' || kind === 'role') putBack(field(copy, 'limit'), field(result, 'limit'), 'window', isWindow);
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
  const copy = [...redactDeep(events, secrets)];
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
