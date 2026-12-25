// Wordings: why something waits: pace, the gradual start, holds, the product manager's triage.
import type { Template } from './words-parts.ts';
import { text, count, plural, project, since, okTech, okPlain, keptStep, notRun } from './words-parts.ts';

export const PROVIDER_KINDS = ['claude-code', 'codex-cli', 'gemini-cli', 'opencode', 'openai-compat'];
/** "about 12 minutes", or nothing when it is not known. */
const aboutMinutes = (v: unknown): string => { const n = count(v); return n === undefined ? '' : n < 1 ? 'less than a minute' : `about ${plural(Math.round(n), 'minute', 'minutes')}`; };

export const WAITS_WORDS_1 = {
  // ---------- why something waits (phases.cause) ----------
  // tech: ahead, minutes.  plain: ahead, minutes.
  waiting_start: {
    tech: (p) => `waiting to start${count(p.ahead) === undefined ? '' : ` · ${count(p.ahead)} ahead`}`,
    plain: (p) => `Waiting for its turn${count(p.ahead) === undefined ? '' : `: ${count(p.ahead)} ${count(p.ahead) === 1 ? 'task is' : 'tasks are'} ahead of it`}.`,
  },
  // A ready task of a sample project that stands still: no turn ever comes. Worked out when read (server/routes/now.ts
  // sampleStillWhy), never stored, so it is not one of WAIT_CODES.
  // tech: project.  plain: project (its name, for a line that stands on no task), n (how many tasks the sentence is about).
  waiting_sample: {
    tech: (p) => `waiting · sample project ${text(p.project, '') ? `"${text(p.project, '')}" ` : ''}on a sample machine that takes no work`,
    plain: (p) => `No team works on ${text(p.project, '') ? `the sample project "${text(p.project, '')}"` : 'this sample project'}, so ${(count(p.n) ?? 1) > 1 ? 'these tasks stay where they are' : 'this task stays where it is'}.`,
  },
  // Something on the machine failed, and the task rests before the next try. tech: until.  plain: until, cause.
  waiting_retry: {
    tech: (p) => `retry after an environment failure${p.until ? `, not before ${text(p.until, '')}` : ''}`,
    plain: (p) => {
      const why = notRun(p.cause);
      return `${why ? `${why} This` : 'Something on the computer went wrong, so this'} waits a few minutes before the next try${p.until ? ` at ${text(p.until, '')}` : ''}.`;
    },
  },
  // The tests, the review or the merge of a built change did not finish, and only that step runs again. tech: step, until.  plain: step, until, cause.
  waiting_retry_kept: {
    tech: (p) => `retry of the ${keptStep(p.step).tech} only after an environment failure${p.until ? `, not before ${text(p.until, '')}` : ''}: change kept`,
    plain: (p) => {
      const step = keptStep(p.step);
      const why = notRun(p.cause);
      const kept = why ? `${why} The change is finished and kept, and` : `The change is finished and kept. Something on the computer went wrong during ${step.during}, so`;
      return `${kept} only ${step.runs} again${p.until ? ` at ${text(p.until, '')}` : ''}.`;
    },
  },
  // A new idea became a task in triage and the product manager has not taken it yet.
  waiting_pm: {
    tech: () => 'waiting for the product manager to shape it',
    plain: () => 'Waiting for the product manager to shape it. It joins the queue once it has its checks.',
  },
  // The product manager's answer for a task in triage was refused or unusable, and the next try follows. tech: n, max, why.  plain: reason (the refusal's own plain text).
  waiting_triage: {
    tech: (p) => `triage answer refused${count(p.n) === undefined || count(p.max) === undefined ? '' : ` (${count(p.n)} of ${count(p.max)})`}${p.why ? `: ${text(p.why, '')}` : ''}; asking again`,
    plain: (p) => `${text(p.reason, 'The answer from the product manager could not be used, so nothing was changed.')} It will ask again.`,
  },
  // The answers were refused too often in a row: no more are asked for until the task is changed. tech: n, why.  plain: n, reason.
  triage_stopped: {
    tech: (p) => `triage stopped after ${count(p.n) ?? 'several'} refused answers in a row, until the task is changed${p.why ? `; last: ${text(p.why, '')}` : ''}`,
    plain: (p) => `${text(p.reason, 'The answer from the product manager could not be used, so nothing was changed.')} That has now happened ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it has stopped asking. Press "Give a hint" on the task and say more clearly what you want, and it will ask again. Or choose "Me" under "Assigned to" to keep the task yourself.`,
  },
  // The product manager could not run on the machine too often in a row: no more tries until the task is changed. tech: n, last.  plain: n.
  triage_machine_stopped: {
    tech: (p) => `triage stopped after ${count(p.n) ?? 'several'} environment failures in a row, until the task is changed${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: (p) => `The product manager could not run on the computer ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it has stopped trying instead of trying for ever. Once the computer works again, press "Give a hint" on the task and the product manager will try again. Or choose "Me" under "Assigned to" to keep the task yourself.`,
  },
} satisfies Record<string, Template>;

export const WAITS_WORDS_2 = {
  waiting_tests: {
    tech: (p) => `waiting for the tests${count(p.ahead) === undefined ? '' : ` · ${count(p.ahead)} ahead`}${count(p.minutes) === undefined ? '' : ` · ${Math.round(count(p.minutes)!)} min`}`,
    plain: (p) => `Waiting for the tests to start${count(p.ahead) === undefined ? '' : `: ${count(p.ahead)} ${count(p.ahead) === 1 ? 'run is' : 'runs are'} ahead of it`}${aboutMinutes(p.minutes) ? `, ${aboutMinutes(p.minutes)}` : ''}.`,
  },
  waiting_review: {
    tech: (p) => `waiting for the reviewer${count(p.ahead) === undefined ? '' : ` · ${count(p.ahead)} ahead`}`,
    plain: (p) => `Waiting for the reviewer${count(p.ahead) === undefined ? '' : `: ${count(p.ahead)} ${count(p.ahead) === 1 ? 'change is' : 'changes are'} ahead of it`}.`,
  },
  // tech: since, failing.  plain: project, since.
  waiting_red: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}`,
    plain: (p) => `Waiting because the tests fail on ${project(p.project) === 'The project' ? 'the project\'s' : `${project(p.project)}'s`} main line${since(p.since)}. Only Critical tasks and repairs run until it works again.`,
  },
  // tech: busy, max.  plain: busy, max.
  waiting_slot: {
    tech: (p) => `no free engineer slot${count(p.busy) === undefined || count(p.max) === undefined ? '' : ` (${count(p.busy)} of ${count(p.max)} busy)`}`,
    plain: (p) => `Waiting for a free engineer${count(p.busy) === undefined || count(p.max) === undefined ? '' : `: all ${count(p.max)} are busy`}.`,
  },
  // tech: other, files.  plain: otherTitle.
  waiting_overlap: {
    tech: (p) => `overlaps ${text(p.other, 'another task')}${p.files ? ` on ${text(p.files, '')}` : ''}`,
    plain: (p) => p.otherTitle
      ? `Waiting because "${text(p.otherTitle, '')}" is changing the same part of the project.`
      : 'Waiting because another task is changing the same part of the project.',
  },
  // tech: provider, until, window.  plain: provider, until. `provider` is the name the owner gave an API provider; a
  // provider's kind is not a name, so the plain text never shows one.
  waiting_limit: {
    tech: (p) => `provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}${p.provider ? ` · provider ${text(p.provider, '')}` : ''}`,
    plain: (p) => {
      const name = text(p.provider, '');
      return `Waiting for ${name && !PROVIDER_KINDS.includes(name) ? `${name}'s` : "the AI plan's"} usage limit to reset${p.until ? ` at ${text(p.until, '')}` : ''}.`;
    },
  },
  // Engineers are added gradually (shared/ramp.ts). Params: allowed, max, step (minutes), next (a time the caller formats; optional).
  ramp_growing: {
    tech: (p) => `ramp: ${text(p.allowed, '?')}/${text(p.max, '?')} engineers, +1 every ${text(p.step, '?')} min${p.next ? ` (next ${text(p.next, '')})` : ''}`,
    plain: (p) => `For now ${text(p.allowed, 'some')} of ${text(p.max, 'all')} engineers may work. One more is added every ${text(p.step, '10')} minutes${p.next ? `; the next at ${text(p.next, '')}` : ''}.`,
  },
  // The line in a project's story when the gradual start lets one more engineer work (server/engine/claim.ts). Params: allowed, max.
  // The step that reaches the full count says ramp_full instead, or ramp_full_slots when the machine takes fewer.
  ramp_step: {
    tech: (p) => `ramp: ${text(p.allowed, '?')}/${text(p.max, '?')} engineers allowed`,
    plain: (p) => `One more engineer may work now: ${text(p.allowed, 'some')} of ${text(p.max, 'all')}.`,
  },
  // The line when the gradual start reaches all the machine takes at once, fewer than the loop's engineers. Params: allowed, max.
  ramp_full_slots: {
    tech: (p) => `ramp: full at ${text(p.allowed, '?')}, capped by the machine's engineer slots (loop count ${text(p.max, '?')})`,
    plain: (p) => {
      const allowed = count(p.allowed);
      const max = count(p.max);
      if (allowed === undefined || max === undefined) return 'The machine takes fewer engineers at once than this loop has.';
      return `${allowed} of ${max} engineers may work: the machine takes only ${allowed} at once.`;
    },
  },
  ramp_full: {
    tech: (p) => `ramp: full count ${text(p.max, '?')}`,
    plain: (p) => {
      const max = count(p.max);
      if (max === undefined) return 'All engineers may work.';
      if (max === 1) return 'The one engineer may work.';
      if (max === 0) return 'This loop has no engineers, so none may work.';
      return `All ${max} engineers may work.`;
    },
  },
  // tech: used, share, next, window ('five_hour' paces by the 5-hour limit; without it, the weekly one).
  // plain: used (percent of the whole limit of that window), share (percent allowed by now), next, split (the wait is for a
  // task the product manager splits, not for a next task).
  waiting_pace: {
    tech: (p) => `${p.window === 'five_hour' ? 'five-hour' : 'steady'} pace: ${text(p.used, '?')}% of ${text(p.share, '?')}% used${p.next ? ` · next start ${text(p.next, '')}` : ''}`,
    plain: (p) => {
      const used = count(p.used); const share = count(p.share); const next = text(p.next, '');
      const five = p.window === 'five_hour';
      const limit = five ? '5-hour limit' : 'weekly limit';
      // A share of nothing never changes with time, so there is no time to name.
      if (share === 0 && !next) return 'This loop may not use the AI plan at all, so nothing starts.';
      // used is the percent of the whole weekly limit; share is the percent of it that this loop may have used by now.
      const figures = used !== undefined && share !== undefined ? ` ${used}% of the ${limit} is used, and this loop may use ${share}% by now`
        : used !== undefined ? ` ${used}% of the ${limit} is used` : ' this loop has used what it may by now';
      return `${five ? 'Keeping a steady pace inside the 5-hour limit' : 'Keeping a steady pace, so the AI plan lasts all week'}:${figures}${next ? (p.split ? `, so the task is split at ${next}` : `, so the next task starts at ${next}`) : ''}.`;
    },
  },
  // Only the Build loop's lowered line stops it (server/engine/claim.ts). tech: reserve, job, next.  plain: job, next, split (as for waiting_pace).
  waiting_reserve: {
    tech: (p) => `pace: line lowered by the ${text(p.reserve, '?')}% reserve of a ${text(p.job, 'running')} loop${p.next ? ` · next start ${text(p.next, '')}` : ''}`,
    plain: (p) => `Build waits: the rest is kept for ${p.job === undefined || p.job === 'maintain' ? 'the maintenance loop' : 'another loop'}.${p.next ? (p.split ? ` The task is split at ${text(p.next, '')}.` : ` The next task starts at ${text(p.next, '')}.`) : ''}`,
  },
  // A weekly or daily limit the owner set is reached (server/engine/usage-limits.ts). tech and plain: window ('week' or
  // 'day'), unit ('pct' of the plan's week, or 'usd'), used, limit, next (when work goes on, formatted by the caller).
  waiting_own_limit: {
    tech: (p) => {
      const figure = (v: unknown) => `${count(v) ?? '?'}${p.unit === 'usd' ? ' USD' : '%'}`;
      return `owner's ${text(p.window, 'usage')} limit reached: ${figure(p.used)} used, limit ${figure(p.limit)}${p.next ? ` · next start ${text(p.next, '')}` : ''}`;
    },
    plain: (p) => {
      const day = p.window === 'day';
      const name = day ? 'Your daily limit' : p.window === 'week' ? 'Your weekly limit' : 'A limit you set';
      const used = count(p.used); const limit = count(p.limit);
      let figures = '';
      if (used !== undefined && limit !== undefined) {
        figures = p.unit === 'usd'
          ? `: ${plural(used, 'dollar was', 'dollars were')} spent ${day ? 'today' : 'this week'}, and you allow ${plural(limit, 'dollar', 'dollars')}${day ? ' a day' : ' a week'}`
          : `: ${used}% of the AI plan's week was used${day ? ' today' : ''}, and you allow ${limit}%${day ? ' a day' : ''}`;
      }
      return `${name} is reached${figures}.${p.next ? ` Work goes on at ${text(p.next, '')}.` : ' Work waits.'}`;
    },
  },
  // A new feature while only the maintenance loop runs.
  waiting_build_loop: {
    tech: () => 'no running build loop: a maintenance loop takes no features',
    plain: () => 'New features wait: the Build loop is paused.',
  },
  // tech: deps.  plain: count.
  waiting_deps: {
    tech: (p) => `waiting for ${text(p.deps, 'earlier tasks')}`,
    plain: (p) => { const n = count(p.count); return n === undefined || n === 1 ? 'Waiting for an earlier task to be finished first.' : `Waiting for ${n} earlier tasks to be finished first.`; },
  },
  // As waiting_deps, but at least one of those earlier tasks is on hold until the owner answers or decides.
  // tech: deps (all), owner (those that wait for the owner).  plain: count (all), n (those), title (of the first of those).
  // further: those that wait for the owner are not among the direct earlier tasks but further down the chain.
  waiting_deps_owner: {
    tech: (p) => `waiting for ${text(p.deps, 'earlier tasks')}; ${p.further ? 'further down ' : ''}on hold for the owner: ${text(p.owner, 'at least one')}`,
    plain: (p) => {
      const all = count(p.count) ?? 1;
      const n = count(p.n) ?? 1;
      const title = text(p.title, '') ? `"${text(p.title, '')}"` : '';
      if (p.further) {
        const what = n > 1 ? `${n} other tasks, which wait for you.` : `${title || 'another task'}, which waits for you.`;
        return all <= 1 ? `Waiting for an earlier task. It cannot be finished before ${what}` : `Waiting for ${all} earlier tasks. Not all of them can be finished before ${what}`;
      }
      if (all <= 1) return `Waiting for ${title ? `${title},` : 'an earlier task,'} which waits for you.`;
      const who = n > 1 ? `${n} of them wait for you.` : `${title || 'One of them'} waits for you.`;
      return `Waiting for ${all} earlier tasks. ${who}`;
    },
  },
  // One line of a task's history: it starts although earlier tasks it waited for were dropped. tech: deps.  plain: count, title (of the one).
  deps_dropped: {
    tech: (p) => `goes on without dropped ${text(p.deps, 'earlier tasks')}`,
    plain: (p) => {
      const n = count(p.count);
      if (n !== undefined && n > 1) return `Goes on without ${n} earlier tasks that were dropped.`;
      return `Goes on without ${text(p.title, '') ? `"${text(p.title, '')}"` : 'an earlier task'}, which was dropped.`;
    },
  },
  // The person the task would go to uses an AI that can only read. tech: person, kind.  plain: nothing.
  waiting_reader: {
    tech: (p) => `${text(p.person, 'the assigned person')} uses provider ${text(p.kind, 'unknown')}, which reads but does not edit files, so no build can start`,
    plain: () => 'Waiting: the person given this task uses an AI that can read but not change files. Give the task to someone else, or change that person\'s AI.',
  },
  // The computer says it cannot keep the AI inside the project folder, so no build or tests are handed to it (server/engine/claim.ts).
  // No time ends this: someone has to set the computer up.  tech: machine, why.  plain: machineName.
  waiting_sandbox: {
    tech: (p) => `machine ${text(p.machine, 'unknown')} reported sandbox state 'refuses', so no build or checks job is handed to it${p.why ? `: ${text(p.why, '')}` : ''}`,
    plain: (p) => `Waiting: ${text(p.machineName, 'the computer this project runs on')} cannot keep the AI inside the project folder, so nothing is built or tested there. Ask whoever looks after that computer to set that up. The work then starts by itself.`,
  },
  // tech: machine, state, since.  plain: machineName, since.
  waiting_machine: {
    tech: (p) => `machine ${text(p.machine, 'unknown')} is ${text(p.state, 'not available')}${since(p.since)}`,
    plain: (p) => `Waiting: ${text(p.machineName, 'the computer this project runs on')} is not available${since(p.since)}. This project runs only there.`,
  },
  asleep: {
    tech: (p) => `no heartbeat from ${text(p.machine, 'the machine')}${since(p.since)}`,
    plain: (p) => `${text(p.machineName, 'The computer')} has not answered${since(p.since)}. Work on it continues when it is back.`,
  },
  // tech: why.  plain: none.
  held: {
    tech: (p) => `held${p.why ? `: ${text(p.why, '')}` : ''}`,
    plain: () => 'On hold until you answer or decide. Nothing runs on it meanwhile.',
  },

  // A finished change waits for the owner's OK before it merges (shared/approvals.ts). tech: kind.  plain: kind.
  held_for_ok: {
    tech: (p) => `held: waiting for the owner's OK before the merge; ${okTech(p.kind)} (${text(p.kind, 'unknown')})`,
    plain: (p) => okPlain(p.kind),
  },

  // The owner stopped the task (POST /api/tasks/:id/stop): the wait it is in, and the line in its history. tech: none.  plain: none.
  held_stopped: {
    tech: () => 'held: stopped by the owner; nothing starts it again until the owner says so',
    plain: () => 'You stopped this task. Nothing starts it again until you say so.',
  },
} satisfies Record<string, Template>;

export const WAITS_WORDS_3 = {
  // A task waits for its computer, which stopped answering. tech: since (already formatted).  plain: machineName, since.
  waiting_machine_away: {
    tech: (p) => `machine asleep${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `Waits for the computer${name ? ` "${name}"` : ''}, which has not answered${since(p.since)}. Work goes on when it is back.`;
    },
  },
} satisfies Record<string, Template>;
