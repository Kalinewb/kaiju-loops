// What has become of a setup job: a role job with no task and no person, asked for while a project is set up. The steps are
// the same for each kind (the start talk, reading the project), only the word codes differ. The caller names its states and
// checks the model's answer. It imports none of the files that use it.
import type { RoleJobResult } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import { limitHold } from './hold.ts';
import type { JobRow } from './jobs.ts';

/** The failure codes of one kind of job: lost lease, failed job, usage limit, stopped by the machine, any other failure. */
export interface SetupCodes { lost: WordCode; job: WordCode; limit: WordCode; machine: WordCode; other: WordCode }

export type SetupOutcome =
  | { at: 'queued' }
  | { at: 'leased' }
  | { at: 'failed'; failure: { code: WordCode; tech: string; plain: string } }
  /** `answer` is what the model wrote, unchecked. */
  | { at: 'answered'; answer: unknown };

export function setupOutcome(job: JobRow, codes: SetupCodes): SetupOutcome {
  const failed = (code: WordCode, params: WordParams = {}): SetupOutcome => ({ at: 'failed', failure: { ...words(code, params), code } });
  if (job.state === 'queued') return { at: 'queued' };
  if (job.state === 'leased') return { at: 'leased' };
  if (job.state === 'lost') return failed(codes.lost);
  const result = (job.result ? JSON.parse(job.result) : {}) as Partial<RoleJobResult> & { error?: string };
  const detail = (result.error ?? result.detail)?.slice(0, 500);
  if (job.state === 'failed') return failed(codes.job, { detail });
  if (result.outcome === 'limit') {
    const { until } = limitHold(job.ended_at!, result.limit?.resets_at ?? null, result.limit?.window ?? null);
    return failed(codes.limit, { window: result.limit?.window, until: timeOfDay(until) });
  }
  if (result.outcome === 'env_failed') return failed(codes.machine, { detail });
  if (result.outcome !== 'ok') return failed(codes.other, { detail });
  return { at: 'answered', answer: result.answer };
}
