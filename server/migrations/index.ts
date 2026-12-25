import type { DatabaseSync } from 'node:sqlite';
import * as first from './001-first.ts';
import * as guardPaths from './002-guard-paths.ts';
import * as jobKindBisect from './003-job-kind-bisect.ts';
import * as approvals from './004-approvals.ts';
import * as paceModes from './005-pace-modes.ts';
import * as stuckLimits from './006-stuck-limits.ts';
import * as eventKindHintRead from './007-event-kind-hint-read.ts';
import * as loopStartedAt from './008-loop-started-at.ts';
import * as eventKindLoopRamp from './009-event-kind-loop-ramp.ts';
import * as loopIdentity from './010-loop-identity.ts';
import * as loopIdIndexes from './011-loop-id-indexes.ts';
import * as planItems from './012-plan-items.ts';
import * as loopSameProject from './013-loop-same-project.ts';
import * as schedulesToLoops from './014-schedules-to-loops.ts';
import * as loopAsked from './015-loop-asked.ts';
import * as loopAskedPeople from './016-loop-asked-people.ts';
import * as taskPlanItems from './017-task-plan-items.ts';
import * as lookingJobsTexts from './018-looking-jobs-texts.ts';

export interface Migration { version: number; name: string; up: (db: DatabaseSync) => void }

/**
 * Every schema change, in order. `version` is the number stored in `PRAGMA user_version` once the migration is done,
 * and must be its place in this list. A migration is never edited after a release has used it: the next change is a
 * new file here, and test/server-migrations.test.ts then asks for an upgrade case that starts from every older schema.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'first', up: first.up },
  { version: 2, name: 'guard-paths', up: guardPaths.up },
  { version: 3, name: 'job-kind-bisect', up: jobKindBisect.up },
  { version: 4, name: 'approvals', up: approvals.up },
  { version: 5, name: 'pace-modes', up: paceModes.up },
  { version: 6, name: 'stuck-limits', up: stuckLimits.up },
  { version: 7, name: 'event-kind-hint-read', up: eventKindHintRead.up },
  { version: 8, name: 'loop-started-at', up: loopStartedAt.up },
  { version: 9, name: 'event-kind-loop-ramp', up: eventKindLoopRamp.up },
  { version: 10, name: 'loop-identity', up: loopIdentity.up },
  { version: 11, name: 'loop-id-indexes', up: loopIdIndexes.up },
  { version: 12, name: 'plan-items', up: planItems.up },
  { version: 13, name: 'loop-same-project', up: loopSameProject.up },
  { version: 14, name: 'schedules-to-loops', up: schedulesToLoops.up },
  { version: 15, name: 'loop-asked', up: loopAsked.up },
  { version: 16, name: 'loop-asked-people', up: loopAskedPeople.up },
  { version: 17, name: 'task-plan-items', up: taskPlanItems.up },
  { version: 18, name: 'looking-jobs-texts', up: lookingJobsTexts.up },
];

export const LATEST_VERSION: number = MIGRATIONS.length;
