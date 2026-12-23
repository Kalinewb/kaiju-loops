// The wordings of a job that waits or did not come (looks, mock, promises, reading the project, start talk) are built
// in shared/words-parts.ts. The texts below were written out from the code before that change: none may move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOOKS_WORDS } from '../shared/words-looks.ts';
import { MOCK_WORDS } from '../shared/words-mock.ts';
import { PROMISES_WORDS } from '../shared/words-promises.ts';
import { READ_WORDS } from '../shared/words-read.ts';
import { START_TALK_WORDS_2 } from '../shared/words-start-talk.ts';
import type { Template, WordParams } from '../shared/words-parts.ts';

const TABLE: Record<string, Template> = { ...LOOKS_WORDS, ...MOCK_WORDS, ...PROMISES_WORDS, ...READ_WORDS, ...START_TALK_WORDS_2 };
const ALL: WordParams = { detail: 'exit 1', window: 'weekly', until: '14:00', machineName: 'Desk', since: '13:00' };
const NONE: WordParams = {};
const TIME_NO_WINDOW: WordParams = { until: '14:00', since: '13:00' };

type Pair = [tech: string, plain: string];
/** code: [with all parameters, with none, with a time but no window] */
const EXPECTED: Record<string, [Pair, Pair, Pair]> = {
  // shared/words-looks.ts
  looks_failed: [
    ['looks failed: exit 1', 'Something went wrong, so no example screens were drawn. Try again.'],
    ['looks failed: no detail given', 'Something went wrong, so no example screens were drawn. Try again.'],
    ['looks failed: no detail given', 'Something went wrong, so no example screens were drawn. Try again.'],
  ],
  looks_machine: [
    ['looks could not run on the machine: exit 1', 'The computer could not run the AI provider, so no example screens were drawn. Try again.'],
    ['looks could not run on the machine: no detail given', 'The computer could not run the AI provider, so no example screens were drawn. Try again.'],
    ['looks could not run on the machine: no detail given', 'The computer could not run the AI provider, so no example screens were drawn. Try again.'],
  ],
  looks_lost: [
    ['looks lost: the lease ran out before the machine answered', 'The computer stopped answering, so no example screens were drawn. Try again.'],
    ['looks lost: the lease ran out before the machine answered', 'The computer stopped answering, so no example screens were drawn. Try again.'],
    ['looks lost: the lease ran out before the machine answered', 'The computer stopped answering, so no example screens were drawn. Try again.'],
  ],
  looks_limit: [
    ['looks failed: the provider hit its weekly limit', 'The AI provider reached its usage limit, so no example screens were drawn. Try again after 14:00.'],
    ['looks failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no example screens were drawn. Try again after it lifts.'],
    ['looks failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no example screens were drawn. Try again after 14:00.'],
  ],
  looks_wait_machine: [
    ['looks queued: no heartbeat from Desk since 13:00', 'The computer "Desk" has not answered since 13:00. The example screens are drawn when it is back.'],
    ['looks queued: no heartbeat from the machine', 'The computer has not answered. The example screens are drawn when it is back.'],
    ['looks queued: no heartbeat from the machine since 13:00', 'The computer has not answered since 13:00. The example screens are drawn when it is back.'],
  ],
  looks_wait_slots: [
    ['looks queued: every engineer slot of Desk holds a job', 'All places for work on "Desk" are taken. The example screens are drawn when one is free.'],
    ['looks queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The example screens are drawn when one is free.'],
    ['looks queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The example screens are drawn when one is free.'],
  ],
  looks_wait_pickup: [
    ['looks queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['looks queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['looks queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
  ],
  // shared/words-mock.ts
  mock_failed: [
    ['mock failed: exit 1', 'Something went wrong, so no mock was made. Try again.'],
    ['mock failed: no detail given', 'Something went wrong, so no mock was made. Try again.'],
    ['mock failed: no detail given', 'Something went wrong, so no mock was made. Try again.'],
  ],
  mock_machine: [
    ['mock could not run on the machine: exit 1', 'The computer could not run the AI provider, so no mock was made. Try again.'],
    ['mock could not run on the machine: no detail given', 'The computer could not run the AI provider, so no mock was made. Try again.'],
    ['mock could not run on the machine: no detail given', 'The computer could not run the AI provider, so no mock was made. Try again.'],
  ],
  mock_lost: [
    ['mock lost: the lease ran out before the machine answered', 'The computer stopped answering, so no mock was made. Try again.'],
    ['mock lost: the lease ran out before the machine answered', 'The computer stopped answering, so no mock was made. Try again.'],
    ['mock lost: the lease ran out before the machine answered', 'The computer stopped answering, so no mock was made. Try again.'],
  ],
  mock_limit: [
    ['mock failed: the provider hit its weekly limit', 'The AI provider reached its usage limit, so no mock was made. Try again after 14:00.'],
    ['mock failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no mock was made. Try again after it lifts.'],
    ['mock failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no mock was made. Try again after 14:00.'],
  ],
  mock_wait_machine: [
    ['mock queued: no heartbeat from Desk since 13:00', 'The computer "Desk" has not answered since 13:00. The mock is made when it is back.'],
    ['mock queued: no heartbeat from the machine', 'The computer has not answered. The mock is made when it is back.'],
    ['mock queued: no heartbeat from the machine since 13:00', 'The computer has not answered since 13:00. The mock is made when it is back.'],
  ],
  mock_wait_slots: [
    ['mock queued: every engineer slot of Desk holds a job', 'All places for work on "Desk" are taken. The mock is made when one is free.'],
    ['mock queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The mock is made when one is free.'],
    ['mock queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The mock is made when one is free.'],
  ],
  mock_wait_pickup: [
    ['mock queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['mock queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['mock queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
  ],
  // shared/words-promises.ts
  promises_failed: [
    ['promises failed: exit 1', 'Something went wrong, so no list of promises was written. Try again.'],
    ['promises failed: no detail given', 'Something went wrong, so no list of promises was written. Try again.'],
    ['promises failed: no detail given', 'Something went wrong, so no list of promises was written. Try again.'],
  ],
  promises_machine: [
    ['promises could not run on the machine: exit 1', 'The computer could not run the AI provider, so no list of promises was written. Try again.'],
    ['promises could not run on the machine: no detail given', 'The computer could not run the AI provider, so no list of promises was written. Try again.'],
    ['promises could not run on the machine: no detail given', 'The computer could not run the AI provider, so no list of promises was written. Try again.'],
  ],
  promises_lost: [
    ['promises lost: the lease ran out before the machine answered', 'The computer stopped answering, so no list of promises was written. Try again.'],
    ['promises lost: the lease ran out before the machine answered', 'The computer stopped answering, so no list of promises was written. Try again.'],
    ['promises lost: the lease ran out before the machine answered', 'The computer stopped answering, so no list of promises was written. Try again.'],
  ],
  promises_limit: [
    ['promises failed: the provider hit its weekly limit', 'The AI provider reached its usage limit, so no list of promises was written. Try again after 14:00.'],
    ['promises failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no list of promises was written. Try again after it lifts.'],
    ['promises failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so no list of promises was written. Try again after 14:00.'],
  ],
  promises_wait_machine: [
    ['promises queued: no heartbeat from Desk since 13:00', 'The computer "Desk" has not answered since 13:00. The list is written when it is back.'],
    ['promises queued: no heartbeat from the machine', 'The computer has not answered. The list is written when it is back.'],
    ['promises queued: no heartbeat from the machine since 13:00', 'The computer has not answered since 13:00. The list is written when it is back.'],
  ],
  promises_wait_slots: [
    ['promises queued: every engineer slot of Desk holds a job', 'All places for work on "Desk" are taken. The list is written when one is free.'],
    ['promises queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The list is written when one is free.'],
    ['promises queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The list is written when one is free.'],
  ],
  promises_wait_pickup: [
    ['promises queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['promises queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['promises queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
  ],
  // shared/words-read.ts
  read_failed: [
    ['project read failed: exit 1', 'Something went wrong while the code was read, so nothing was filled in. Try again.'],
    ['project read failed: no detail given', 'Something went wrong while the code was read, so nothing was filled in. Try again.'],
    ['project read failed: no detail given', 'Something went wrong while the code was read, so nothing was filled in. Try again.'],
  ],
  read_machine: [
    ['project read could not run on the machine: exit 1', 'The computer could not run the AI provider, so the code was not read. Try again.'],
    ['project read could not run on the machine: no detail given', 'The computer could not run the AI provider, so the code was not read. Try again.'],
    ['project read could not run on the machine: no detail given', 'The computer could not run the AI provider, so the code was not read. Try again.'],
  ],
  read_lost: [
    ['project read lost: the lease ran out before the machine answered', 'The computer stopped answering, so the code was not read. Try again.'],
    ['project read lost: the lease ran out before the machine answered', 'The computer stopped answering, so the code was not read. Try again.'],
    ['project read lost: the lease ran out before the machine answered', 'The computer stopped answering, so the code was not read. Try again.'],
  ],
  read_limit: [
    ['project read failed: the provider hit its weekly limit', 'The AI provider reached its usage limit, so the code was not read. Try again after 14:00.'],
    ['project read failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so the code was not read. Try again after it lifts.'],
    ['project read failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so the code was not read. Try again after 14:00.'],
  ],
  read_wait_machine: [
    ['project read queued: no heartbeat from Desk since 13:00', 'The computer "Desk" has not answered since 13:00. The code is read when it is back.'],
    ['project read queued: no heartbeat from the machine', 'The computer has not answered. The code is read when it is back.'],
    ['project read queued: no heartbeat from the machine since 13:00', 'The computer has not answered since 13:00. The code is read when it is back.'],
  ],
  read_wait_slots: [
    ['project read queued: every engineer slot of Desk holds a job', 'All places for work on "Desk" are taken. The code is read when one is free.'],
    ['project read queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The code is read when one is free.'],
    ['project read queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. The code is read when one is free.'],
  ],
  read_wait_pickup: [
    ['project read queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['project read queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['project read queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
  ],
  // shared/words-start-talk.ts
  start_talk_failed: [
    ['start talk failed: exit 1', 'Something went wrong, so your idea got no answer. Try again.'],
    ['start talk failed: no detail given', 'Something went wrong, so your idea got no answer. Try again.'],
    ['start talk failed: no detail given', 'Something went wrong, so your idea got no answer. Try again.'],
  ],
  start_talk_machine: [
    ['start talk could not run on the machine: exit 1', 'The machine could not run the AI provider, so your idea got no answer. Try again.'],
    ['start talk could not run on the machine: no detail given', 'The machine could not run the AI provider, so your idea got no answer. Try again.'],
    ['start talk could not run on the machine: no detail given', 'The machine could not run the AI provider, so your idea got no answer. Try again.'],
  ],
  start_talk_lost: [
    ['start talk lost: the lease ran out before the machine answered', 'The machine stopped answering, so your idea got no answer. Try again.'],
    ['start talk lost: the lease ran out before the machine answered', 'The machine stopped answering, so your idea got no answer. Try again.'],
    ['start talk lost: the lease ran out before the machine answered', 'The machine stopped answering, so your idea got no answer. Try again.'],
  ],
  start_talk_limit: [
    ['start talk failed: the provider hit its weekly limit', 'The AI provider reached its usage limit, so your idea got no answer. Try again after 14:00.'],
    ['start talk failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so your idea got no answer. Try again after it lifts.'],
    ['start talk failed: the provider hit its usage limit', 'The AI provider reached its usage limit, so your idea got no answer. Try again after 14:00.'],
  ],
  start_wait_machine: [
    ['start talk queued: no heartbeat from Desk since 13:00', 'The computer "Desk" has not answered since 13:00. Your idea is asked as soon as it, or another computer with an AI provider, is ready.'],
    ['start talk queued: no heartbeat from the machine', 'The computer has not answered. Your idea is asked as soon as it, or another computer with an AI provider, is ready.'],
    ['start talk queued: no heartbeat from the machine since 13:00', 'The computer has not answered since 13:00. Your idea is asked as soon as it, or another computer with an AI provider, is ready.'],
  ],
  start_wait_slots: [
    ['start talk queued: every engineer slot of Desk holds a job', 'All places for work on "Desk" are taken. Your idea is next when one is free.'],
    ['start talk queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. Your idea is next when one is free.'],
    ['start talk queued: every engineer slot of the machine holds a job', 'All places for work on the computer are taken. Your idea is next when one is free.'],
  ],
  start_wait_pickup: [
    ['start talk queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['start talk queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
    ['start talk queued: the machine has not claimed the job yet', 'The computer picks this up within a few seconds.'],
  ],
};

for (const [label, params, at] of [['all parameters', ALL, 0], ['no parameters', NONE, 1], ['a time but no window', TIME_NO_WINDOW, 2]] as const) {
  test(`job wordings keep their texts with ${label}`, () => {
    for (const [code, expected] of Object.entries(EXPECTED)) {
      assert.deepEqual([TABLE[code]!.tech(params), TABLE[code]!.plain(params)], expected[at], code);
    }
  });
}

test('the start talk keeps saying "The machine" in its two plain texts', () => {
  assert.equal(START_TALK_WORDS_2.start_talk_machine.plain(), 'The machine could not run the AI provider, so your idea got no answer. Try again.');
  assert.equal(START_TALK_WORDS_2.start_talk_lost.plain(), 'The machine stopped answering, so your idea got no answer. Try again.');
});

test('the reading job keeps its own plain texts for a failure and a failed machine', () => {
  assert.equal(READ_WORDS.read_failed.plain(), 'Something went wrong while the code was read, so nothing was filled in. Try again.');
  assert.equal(READ_WORDS.read_machine.plain(), 'The computer could not run the AI provider, so the code was not read. Try again.');
});
