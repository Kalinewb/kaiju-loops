// Wordings: a project's loops.
import type { Template, WordParams } from './words-parts.ts';
import { text, count, plural, who, project, since } from './words-parts.ts';
import { PROVIDER_KINDS } from './words-waits.ts';

/** Whose usage limit it is: a named provider that is not an AI plan, else `plan`. */
const limitOf = (provider: unknown, plan: string): string => {
  const name = text(provider, '');
  return name && !PROVIDER_KINDS.includes(name) ? name : plan;
};

/** Why a look brought no answer, from the params of a wait for a retry (cause 'limit' or 'machine'); '' without a cause. */
const causeTech = (p: Parameters<Template['tech']>[0]): string =>
  p.cause === 'limit' ? `provider limit${p.provider ? ` (${text(p.provider, '')})` : ''}` : p.cause === 'machine' ? 'machine failure' : '';
/** The same in plain words; `plan` and `wrong` say it at the start or in the middle of a sentence. */
const causePlain = (p: Parameters<Template['plain']>[0], plan: string, wrong: string): string =>
  p.cause === 'limit' ? `${limitOf(p.provider, plan)} has reached its usage limit` : p.cause === 'machine' ? wrong : '';

/** The next try that the loop's pace holds back (param pace), with the time when one is named. */
const pacedTryTech = (p: Parameters<Template['tech']>[0]): string =>
  ` · next try held by the loop's pace${p.until ? ` until ${text(p.until, '')}` : ''}`;
const pacedTryPlain = (p: Parameters<Template['plain']>[0]): string =>
  `The loop's pace holds the next try back ${p.until ? `until ${text(p.until, '')}` : 'for now'}.`;

/**
 * Until when no look starts, and why, from the params held ('limit' or 'pace'), provider and until; '' without them.
 * `heldProvider` is there when `provider` already names another limit.
 */
const heldTech = (p: Parameters<Template['tech']>[0]): string => {
  if (!p.held) return '';
  const name = text(p.heldProvider ?? p.provider, '');
  const why = p.held === 'pace' ? "loop's pace" : `provider limit${name ? ` (${name})` : ''}`;
  return ` · no look before ${text(p.until, '')}: ${why}`;
};
const heldPlain = (p: Parameters<Template['plain']>[0]): string => {
  if (!p.held) return '';
  const why = p.held === 'pace' ? "of the loop's pace" : `${limitOf(p.heldProvider ?? p.provider, 'the AI plan')} has reached its usage limit`;
  return ` No look starts before ${text(p.until, '')}, because ${why}.`;
};

/** What a checking loop waits for, from the params wakes, n and next; '' without them. */
const momentTech = (p: Parameters<Template['tech']>[0]): string => {
  const rule = text(p.wakes, '');
  const n = count(p.n);
  return `${rule ? ` · rule ${rule}` : ''}${n === undefined ? '' : ` · ${plural(n, 'merge', 'merges')} to go`}${p.next ? ` · next look ${text(p.next, '')}` : ''}`;
};
/** The sentence about the next look, without a time: what has to happen first; '' when `wakes` does not say. */
const momentPlain = (p: Parameters<Template['plain']>[0]): string => {
  const n = count(p.n);
  switch (p.wakes) {
    case 'every_change': return 'It looks around after the next change.';
    case 'every_n_merges': return n === undefined ? '' : `It looks around after ${plural(n, 'more merged task', 'more merged tasks')}.`;
    case 'queue_low': return 'It looks around when there is little left to build.';
    case 'ideas_low': return 'It looks around when ideas run low.';
    case 'daily': return 'It looks around once a day, when something was merged since its last look.';
    default: return '';
  }
};

/** The most engineers there can be at work, when it says something: not for a loop that is stopping. */
const loadLimit = (p: WordParams): number | undefined => {
  const max = count(p.max);
  return max !== undefined && max >= (count(p.n) ?? 0) && max > 0 ? max : undefined;
};

/** One person of a list in `loop_team_swapped`: [id, name], and for another count also the new and the old one. */
type Swapped = [string, string, number?, number?];
/** The four lists of 'loop_team_swapped', each a JSON text of `Swapped` entries, with the words that lead them. */
const SWAPPED = [
  { key: 'added', tech: 'added', plain: 'Added' },
  { key: 'resting', tech: 'resting', plain: 'Resting now' },
  { key: 'back', tech: 'working again', plain: 'Working again' },
  { key: 'counts', tech: 'count', plain: 'How many changed' },
] as const;
const swapped = (v: unknown): Swapped[] => {
  try {
    const list: unknown = JSON.parse(text(v, '[]'));
    return Array.isArray(list) ? list.filter((e): e is Swapped => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string') : [];
  } catch { return []; }
};
/** The sentences of 'loop_team_swapped' with at most `most` names in each list and each name at most `long` characters. */
const swappedPlain = (p: WordParams, most: number, long: number): string =>
  ['Changed the preset.', ...SWAPPED.flatMap(({ key, plain }) => {
    const all = swapped(p[key]);
    if (!all.length) return [];
    const shown = all.slice(0, most).map(([, name, now, was]) => {
      const short = name.length > long ? `${name.slice(0, long).trimEnd()}…` : name;
      return key === 'counts' ? `${short}, ${now} in place of ${was}` : short;
    });
    const more = all.length > shown.length ? ` and ${all.length - shown.length} more` : '';
    return [`${plain}: ${shown.join(key === 'counts' ? '; ' : ', ')}${more}.`];
  })].join(' ');

export const LOOPS_WORDS_1 = {
  // ---------- why a loop is in its state (loops.state_reason) ----------
  // tech: engineers (at work now), or else max (how many may work) and slots (only when the machine is the limit).
  // plain: the same.
  loop_running: {
    tech: (p) => {
      const engineers = count(p.engineers);
      if (engineers !== undefined) return `running · ${engineers} engineers`;
      const max = count(p.max);
      const limit = count(p.slots) === undefined ? '' : " · the machine's engineer slots are the limit";
      return `running${max === undefined ? '' : ` · up to ${plural(max, 'engineer', 'engineers')}`}${limit}`;
    },
    plain: (p) => {
      const engineers = count(p.engineers);
      if (engineers !== undefined) return `Running: ${plural(engineers, 'engineer is', 'engineers are')} at work.`;
      const max = count(p.max); const slots = count(p.slots);
      if (slots === 0) return 'Running, but its machine is set to take no engineers.';
      if (max === undefined) return 'Running.';
      if (max === 0) return 'Running, but this loop has no engineers.';
      return `Running with up to ${plural(max, 'engineer', 'engineers')}${slots === undefined ? '' : ', the most its machine takes at once'}.`;
    },
  },
  // tech: since (already formatted).  plain: machineName, since.
  loop_machine_away: {
    tech: (p) => `running · machine asleep${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `Running, but its computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. Work goes on when it is back.`;
    },
  },
  // A loop that was stopping when its computer went to sleep, so its started tasks wait. tech: since. plain: machineName, since.
  loop_stopping_away: {
    tech: (p) => `stopping · machine asleep${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `Stopping, but its computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The tasks it has started go on when it is back. You can also stop it now.`;
    },
  },
  // A running loop of a sample project that no computer ever works on.
  loop_sample_still: {
    tech: () => 'running · sample project on a sample machine that takes no work',
    plain: () => 'Switched on, but this is a sample project that stands still. No team works on it, so its tasks do not move.',
  },
  // ---------- why a running checking loop has not looked yet (server/routes/project-loops.ts; never stored) ----------
  loop_check_nobody: {
    tech: () => 'running · no working person in this loop may look around',
    plain: () => 'Running, but nobody in this loop can look around.',
  },
  loop_check_open: {
    tech: () => 'running · due; another look job of this project is open',
    plain: () => 'Running. It is time to look around, but a look around this project is still open. The next one starts after that.',
  },
  // tech: until, provider, notDue, pace.  plain: the same; provider only when it is a named one that is not an AI plan. `notDue`
  // says that nobody in the loop is due yet, here and in loop_check_pace. `pace` is the time until which the loop's pace still
  // holds the look back once the limit is over.
  loop_check_limit: {
    tech: (p) => `running · ${p.notDue ? 'checking loop' : 'due'}; provider limit${p.provider ? ` (${text(p.provider, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}${p.pace ? ` · then held by the loop's pace until ${text(p.pace, '')}` : ''}`,
    plain: (p) => {
      const who = p.notDue ? limitOf(p.provider, 'The AI plan') : `It is time to look around, but ${limitOf(p.provider, 'the AI plan')}`;
      const then = p.pace ? ` After that, the loop's pace holds the look back until ${text(p.pace, '')}.` : '';
      return `Running. ${who} has reached its usage limit${p.until ? ` until ${text(p.until, '')}` : ''}.${then}`;
    },
  },
  // tech: next, notDue.  plain: the same.
  loop_check_pace: {
    tech: (p) => `running · ${p.notDue ? 'checking loop' : 'due'}; held by the loop's pace${p.next ? ` until ${text(p.next, '')}` : ''}`,
    plain: (p) => {
      const what = p.notDue ? "The loop's pace holds the next look back" : "It is time to look around, but the loop's pace holds it back";
      return `Running. ${what}${p.next ? ` until ${text(p.next, '')}` : ' for now'}.`;
    },
  },
  loop_check_full: {
    tech: () => 'running · due; every engineer slot of the machine is used',
    plain: () => 'Running. It is time to look around, but its computer has no free place. It starts when one is free.',
  },
  // tech and plain: wakes, n, next, held, provider, until, all optional. `held` comes with `until`, and only without `next`.
  loop_check_waiting: {
    tech: (p) => `running · checking loop; looks when its wake rule is due${momentTech(p)}${heldTech(p)}`,
    plain: (p) => `Running. ${p.next ? `It looks around again at ${text(p.next, '')}.` : momentPlain(p) || 'It looks around when its moment comes.'}${heldPlain(p)}`,
  },
  // Nobody is due, and the newest look of who looks next brought no answer. tech and plain: cause, provider, wakes, n, next,
  // and held and until as for loop_check_waiting, where `provider` then names the limit that is on now.
  loop_check_missed: {
    tech: (p) => {
      const cause = causeTech(p);
      return `running · checking loop; last look gave no answer${cause ? `: ${cause}` : ''}${momentTech(p)}${heldTech(p)}`;
    },
    plain: (p) => {
      const why = causePlain(p, 'the AI plan', 'something went wrong on the computer');
      const when = p.next ? `It looks again at ${text(p.next, '')}.` : momentPlain(p) || 'It looks again later.';
      return `Running. The last look gave no answer${why ? `, because ${why}` : ''}. ${when}${heldPlain(p)}`;
    },
  },
  // A loop that looks around only when asked.
  loop_check_on_ask: {
    tech: () => 'running · checking loop; looks when asked, no ask is open',
    plain: () => 'Running. It looks around when you ask.',
  },
  loop_check_asked: {
    tech: () => 'running · asked; due, starts when a claim can take it',
    plain: () => 'Running. You asked it to look around. It looks as soon as there is room.',
  },
  // tech: own (the loop looks by itself; nobody asked).  plain: the same.
  loop_check_looking: {
    tech: (p) => `running · ${p.own ? 'checking loop' : 'asked'}; a look job of this loop is open`,
    plain: (p) => (p.own ? 'Running. It is looking around now.' : 'Running. You asked it to look around, and it is looking now.'),
  },
  // tech: cause ('limit' or 'machine'), provider, until, pace.  plain: the same; provider as for loop_check_limit. `pace` says
  // that the loop's pace is what holds the next try back longest, and `until` is then the pace's time.
  loop_check_ask_retry: {
    tech: (p) => {
      const cause = causeTech(p);
      const next = p.pace ? pacedTryTech(p) : p.until ? ` · next try ${text(p.until, '')}` : '';
      return `running · asked; waits before trying again after a look without an answer${cause ? `: ${cause}` : ''}${next}`;
    },
    plain: (p) => {
      const why = causePlain(p, 'The AI plan', 'Something went wrong on the computer');
      const then = p.pace ? pacedTryPlain(p) : `It tries again ${p.until ? `at ${text(p.until, '')}` : 'later'}.`;
      const last = why ? `${why}, so the last try gave no answer. ${then}`
        : p.pace ? `The last try gave no answer. ${then}` : 'The last try gave no answer, so it tries again later.';
      return `Running. You asked it to look around. ${last}`;
    },
  },
  // The same wait in a loop that looks by itself. tech and plain: as loop_check_ask_retry.
  loop_check_retry: {
    tech: (p) => {
      const cause = causeTech(p);
      const next = p.pace ? pacedTryTech(p) : p.until ? ` · next try ${text(p.until, '')}` : '';
      return `running · checking loop; waits before trying again after a look without an answer${cause ? `: ${cause}` : ''}${next}`;
    },
    plain: (p) => {
      const why = causePlain(p, 'the AI plan', 'something went wrong on the computer');
      const then = p.pace ? pacedTryPlain(p) : `It tries again ${p.until ? `at ${text(p.until, '')}` : 'later'}.`;
      return `Running. It is time to look around, but the last try gave no answer${why ? `, because ${why}` : ''}. ${then}`;
    },
  },
  loop_check_no_machine: {
    tech: () => 'running · checking loop; the project has no machine',
    plain: () => 'Running, but no machine is chosen for this project, so nobody can look around. Choose one under "Runs on" on Loops.',
  },
} satisfies Record<string, Template>;

export const LOOPS_WORDS_2 = {
  loop_stopping: {
    tech: () => 'stopping · finishing started tasks',
    plain: () => 'Stopping: it finishes the tasks it has already started, and starts nothing new.',
  },
  // A stopping loop whose started tasks all wait for the AI plan. Params: why and whyTech, the recorded words of the wait.
  loop_stopping_held: {
    tech: (p) => `stopping · started tasks held${p.whyTech ? `: ${text(p.whyTech, '')}` : ''}`,
    // why is added only when it is a whole sentence, as every recorded plain wording is.
    plain: (p) => {
      const why = text(p.why, '');
      return `Stopping, but what it has started has to wait first.${/[.!?]$/.test(why) ? ` ${why}` : ''}`;
    },
  },
  loop_setting_up: {
    tech: () => 'setting up · not started',
    plain: () => 'Being set up. Finish the setup, then start it.',
  },
  loop_stopped_ready: {
    tech: () => 'stopped · setup complete',
    plain: () => 'Stopped: ready to start.',
  },
  // A loop that could be started, but for the computer: worked out when read, never stored.
  loop_no_machine: {
    tech: () => 'not running · the project has no machine_id',
    plain: () => 'It cannot start yet: no machine is chosen for this project. Choose one first.',
  },
  // A running loop whose project lost its computer: worked out when read, never stored.
  loop_running_no_machine: {
    tech: () => 'running · the project has no machine_id',
    plain: () => 'Running, but no machine is chosen for this project, so no work can start. Choose one under "Runs on" on Loops.',
  },
  // The "Look after" loop a new project has beside Build, until the first release starts it.
  loop_waits_release: {
    tech: () => 'stopped: waits for the first release',
    plain: () => 'Off until the first release. Then it starts by itself and fixes what breaks. You can start it now.',
  },
  // The event of that start. tech: loopName.  plain: loopName.
  loop_started_release: {
    tech: (p) => `loop "${text(p.loopName, 'Look after')}" started: first release is live`,
    plain: (p) => `The first version is out, so the loop "${text(p.loopName, 'Look after')}" started.`,
  },
  loop_stopped_owner: {
    tech: () => 'stopped by the owner',
    plain: () => 'Stopped by you. Start it when you want it to go on.',
  },
  // tech: until, provider.  plain: until.
  loop_stopped_limit: {
    tech: (p) => `stopped: provider limit${p.until ? ` until ${text(p.until, '')}` : ''}`,
    plain: (p) => `Stopped: the AI plan's usage limit is used up${p.until ? `, and it resets at ${text(p.until, '')}` : ''}.`,
  },
  // tech: machine, since.  plain: machineName, since.
  loop_stopped_machine: {
    tech: (p) => `stopped: machine ${text(p.machine, 'unknown')} not available${since(p.since)}`,
    plain: (p) => `Stopped: ${text(p.machineName, 'the computer it runs on')} is not available${since(p.since)}.`,
  },
  // tech: finishBy.  plain: finishBy.
  loop_finished: {
    tech: (p) => `finished: goal date${p.finishBy ? ` ${text(p.finishBy, '')}` : ''} reached`,
    plain: (p) => `Finished: the date you set${p.finishBy ? ` (${text(p.finishBy, '')})` : ''} has come.`,
  },
} satisfies Record<string, Template>;

export const LOOPS_WORDS_3 = {
  loops_not_set_up: { tech: () => 'loop start refused: the project setup_state is not ready', plain: () => 'Finish setting up this project before you start its loop. Nothing was changed.' },
  loops_no_machine: { tech: () => 'loop start refused: the project has no machine_id', plain: () => 'Choose the machine this project runs on before you start its loop. Nothing was changed.' },
  loops_no_loop_row: { tech: () => 'loops undo refused: there is no loops row to restore, and a loops row cannot be deleted by undo', plain: () => 'A loop cannot be removed on its own, so nothing was changed.' },
  // ---------- the routes for a project's loops (server/routes/project-loops.ts) ----------
  loop_gone: { tech: () => 'loop refused: no loop has this id', plain: () => 'This loop is not there any more. Nothing was changed.' },
  loop_unknown_field: { tech: () => 'loop refused: the body has a field a loop does not take', plain: () => 'This setting does not exist for a loop, so nothing was saved.' },
  loop_body_too_big: { tech: () => 'loop refused: the body is larger than 16 kB', plain: () => 'That is more than VibMngr takes at once. Use a shorter name or fewer people. Nothing was saved.' },
  loop_no_name: { tech: () => 'loop refused: name is missing, empty or not text', plain: () => 'Give the loop a name. Nothing was changed.' },
  loop_name_long: { tech: () => 'loop refused: name is longer than 60 characters', plain: () => 'Keep the name of the loop to 60 characters or fewer. Nothing was changed.' },
  loop_bad_job: { tech: () => 'loop refused: job is missing or not maintain or check', plain: () => 'Choose what this loop does. Nothing was changed.' },
  loop_second_build: { tech: () => 'loop refused: the project already has its build loop', plain: () => 'A project has only one loop that builds. Choose another job for this loop. Nothing was changed.' },
  loop_build_job_fixed: { tech: () => "loop refused: the build loop's job cannot be changed", plain: () => 'The Build loop always builds. Add another loop for other work. Nothing was changed.' },
  loop_job_running: { tech: () => 'loop refused: job cannot change while the loop is running or stopping', plain: () => 'Pause this loop before you change what it does. Nothing was changed.' },
  loop_bad_wakes: { tech: () => 'loop refused: wakes is not a known rule', plain: () => 'Choose when this loop wakes. Nothing was changed.' },
  loop_check_needs_moment: { tech: () => "loop refused: a check loop cannot have wakes 'always'", plain: () => 'A loop that checks cannot be awake all the time. Choose when it wakes. Nothing was changed.' },
  loop_only_always: { tech: () => "loop refused: a build or maintain loop takes only wakes 'always'", plain: () => 'This loop is always awake while it runs, so no other moment can be chosen for it. Nothing was changed.' },
  loop_bad_wakes_arg: { tech: () => 'loop refused: wakes_arg is not a whole number from 1 to 10000', plain: () => 'Enter how many merges or minutes pass between wakes, from 1 to 10000. Nothing was changed.' },
  loop_wakes_arg_unused: { tech: () => 'loop refused: wakes_arg sent for a wakes rule that takes no number', plain: () => 'A number only applies when the loop wakes after some merges or minutes. Nothing was changed.' },
  loop_bad_reserve: { tech: () => 'loop refused: reserve_pct is not a whole number from 0 to 50', plain: () => 'Keep from 0 to 50 percent of the usage for this loop. Nothing was changed.' },
  loop_build_reserve: { tech: () => 'loop refused: reserve_pct cannot be set on the build loop', plain: () => 'Usage is kept for the other loops, not for Build. Set it on another loop. Nothing was changed.' },
  loop_people_need_check: { tech: () => 'loop refused: a person who only looks around needs a check loop', plain: () => 'Someone who only looks around belongs in a loop that looks around and reports. Nothing was changed.' },
  loop_remove_build: { tech: () => 'loop removal refused: it is the build loop', plain: () => 'Every project keeps its Build loop. Pause it instead. Nothing was removed.' },
  loop_remove_running: { tech: () => 'loop removal refused: the loop is running or stopping', plain: () => 'Pause this loop first, and remove it once it has stopped. Nothing was removed.' },
  loop_ask_moment: { tech: () => "loop ask refused: it is not a check loop with wakes 'on_ask'", plain: () => 'This loop cannot be asked to look around. Only a loop that looks around when you ask can be. Nothing was changed.' },
  loop_ask_paused: { tech: () => 'loop ask refused: the loop is not running', plain: () => 'Start this loop first, then ask it to look around. Nothing was changed.' },
  loop_ask_nobody: { tech: () => 'loop ask refused: no working person in the loop may look around', plain: () => 'Nobody in this loop can look around. Add someone who can, then ask again. Nothing was changed.' },
} satisfies Record<string, Template>;

export const LOOPS_WORDS_4 = {
  loop_finish_hidden: { tech: () => 'loop settings refused: finish_by sent while goal is not fast', plain: () => 'A finish date only applies when the loop goes fast. Nothing was changed.' },
  loop_share_hidden: { tech: () => 'loop settings refused: week_share sent while goal is not steady', plain: () => 'A share of the week only applies when the loop goes steady. Nothing was changed.' },
  // What another preset did to the team. tech and plain: added, resting, back and counts (`SWAPPED`); tech names ids, plain
  // the people's names. Long lists and then long names are cut so that the plain text stays short enough to read.
  loop_team_swapped: {
    tech: (p) => ['preset changed', ...SWAPPED.flatMap(({ key, tech }) => {
      const all = swapped(p[key]).map(([id, , now, was]) => (key === 'counts' ? `${id} ${was}→${now}` : id));
      return all.length ? [`${tech}: ${all.join(', ')}`] : [];
    })].join(' · '),
    plain: (p) => [4, 3, 2, 1].map((most) => swappedPlain(p, most, Infinity)).find((s) => s.length < 400) ?? swappedPlain(p, 1, 40),
  },
  // The line under "Who is in this loop". n, max (plain): figures; who (plain): the person's name. A plain text starts
  // with a capital, so the figures come after the words.
  load_engineers: {
    tech: (p) => `engineers at work: ${count(p.n) ?? 'unknown'}${loadLimit(p) === undefined ? '' : ` of ${loadLimit(p)}`}`,
    plain: (p) => {
      const n = count(p.n);
      return n === undefined ? 'Engineers are at work.' : `Engineers at work: ${n}${loadLimit(p) === undefined ? '' : ` of ${loadLimit(p)}`}.`;
    },
  },
  load_look: { tech: (p) => `${who(p.who, 'unknown person')}: look-around job leased`, plain: (p) => `${who(p.who, 'Somebody')} is looking around for something to report.` },
  load_lead: { tech: (p) => `${who(p.who, 'unknown person')}: lead job leased`, plain: (p) => `${who(p.who, 'The lead')} is going through the queue.` },
  load_shaping: { tech: (p) => `${who(p.who, 'unknown person')}: shaping job leased`, plain: (p) => `${who(p.who, 'The product manager')} is shaping a task.` },
  load_split: { tech: (p) => `${who(p.who, 'unknown person')}: split job leased`, plain: (p) => `${who(p.who, 'The product manager')} is cutting a task into smaller parts.` },
  // from: 'plan' when the job plans from the plan because there is no open goal.
  load_goals: {
    tech: (p) => `${who(p.who, 'unknown person')}: ${p.from === 'plan' ? 'plan' : 'goals'} job leased`,
    plain: (p) => `${who(p.who, 'The product manager')} is planning tasks from your ${p.from === 'plan' ? 'plan' : 'goals'}.`,
  },
  load_review: {
    tech: (p) => `tasks waiting for review: ${count(p.n) ?? 'unknown'}`,
    plain: (p) => (count(p.n) === undefined ? 'Changes wait for the reviewer.' : `Changes waiting for the reviewer: ${count(p.n)}.`),
  },
} satisfies Record<string, Template>;

export const LOOP_REASON_CODES = ['loop_running', 'loop_stopping', 'loop_stopping_held', 'loop_setting_up', 'loop_stopped_ready', 'loop_no_machine', 'loop_running_no_machine', 'loop_stopped_owner', 'loop_stopped_limit', 'loop_stopped_machine', 'loop_finished', 'loop_machine_away', 'loop_stopping_away', 'loop_sample_still', 'loop_waits_release', 'loop_check_nobody', 'loop_check_open', 'loop_check_limit', 'loop_check_pace', 'loop_check_full', 'loop_check_waiting', 'loop_check_missed', 'loop_check_on_ask', 'loop_check_asked', 'loop_check_looking', 'loop_check_ask_retry', 'loop_check_retry', 'loop_check_no_machine'] as const satisfies readonly (keyof typeof LOOPS_WORDS_1 | keyof typeof LOOPS_WORDS_2 | keyof typeof LOOPS_WORDS_3 | keyof typeof LOOPS_WORDS_4)[];
/** The three reasons the loops routes refuse a start or an Undo. */
export const LOOPS_REFUSAL_CODES = ['loops_not_set_up', 'loops_no_machine', 'loops_no_loop_row'] as const satisfies readonly (keyof typeof LOOPS_WORDS_1 | keyof typeof LOOPS_WORDS_2 | keyof typeof LOOPS_WORDS_3 | keyof typeof LOOPS_WORDS_4)[];
/** The reasons the routes for a project's loops refuse (a refused limit or team carries the schema's own code, not one of these). */
export const PROJECT_LOOP_REFUSAL_CODES = ['loop_gone', 'loop_unknown_field', 'loop_body_too_big', 'loop_no_name', 'loop_name_long', 'loop_bad_job', 'loop_second_build', 'loop_build_job_fixed', 'loop_job_running', 'loop_bad_wakes', 'loop_check_needs_moment', 'loop_only_always', 'loop_bad_wakes_arg', 'loop_wakes_arg_unused', 'loop_bad_reserve', 'loop_build_reserve', 'loop_remove_build', 'loop_remove_running', 'loop_people_need_check', 'loop_ask_moment', 'loop_ask_paused', 'loop_ask_nobody'] as const satisfies readonly (keyof typeof LOOPS_WORDS_1 | keyof typeof LOOPS_WORDS_2 | keyof typeof LOOPS_WORDS_3 | keyof typeof LOOPS_WORDS_4)[];
