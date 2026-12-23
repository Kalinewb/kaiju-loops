// The two wordings of everything the system records as a failure, a wait, a reason or a status.
// `plain` is for Simple mode: no ids, commands, paths or model names. `tech` is for Advanced mode: exact.
// Every code has both, so a plain text always exists before any model improves it (AGENTS.md rule 2).
// Pure: no I/O. Times and counts arrive already formatted by the caller ("01:22", 3), so this file never reads a clock.
import type { Words } from './api.ts';
import { JOIN_CODE_MINUTES } from './machines.ts';
import { boardColumnName } from './board.ts';
import { tierWord } from './setup-schema.ts';
import { STUCK_STAGES } from './stuck.ts';
import { tokenLevelTitle } from './token-levels.ts';

/** What a template may read. Plain texts use only the names and figures marked (plain) in each code's comment. */
export type WordParams = Record<string, string | number | boolean | undefined>;

interface Template { tech(p: WordParams): string; plain(p: WordParams): string }

const text = (v: unknown, fallback: string): string => {
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s === '' ? fallback : s;
};
/** The preference key a refusal names, cut to 40 characters so a long one cannot fill the screen. */
const prefKey = (p: WordParams): string => String(p.key ?? '').slice(0, 40);
const PROVIDER_KINDS = ['claude-code', 'codex-cli', 'gemini-cli', 'opencode', 'openai-compat'];
const PREFS_HELP = 'Send the preferences as an object with "mode" (simple or advanced), "setup" (guided or all), or both. Nothing was changed.';
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
/** "about 12 minutes", or nothing when it is not known. */
const aboutMinutes = (v: unknown): string => { const n = count(v); return n === undefined ? '' : n < 1 ? 'less than a minute' : `about ${plural(Math.round(n), 'minute', 'minutes')}`; };
/** How long something has lasted: "2 h 5 min" (tech) or "2 hours" (plain), or nothing when it is not known. */
const lastedTech = (v: unknown): string => {
  const n = count(v); if (n === undefined) return '';
  const m = Math.max(0, Math.floor(n)), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return m < 60 ? `${m} min` : h < 24 ? `${h} h ${m % 60} min` : `${d} d ${h % 24} h`;
};
const lastedPlain = (v: unknown): string => {
  const n = count(v); if (n === undefined) return '';
  const m = Math.floor(n), h = Math.floor(m / 60);
  return m < 1 ? 'less than a minute' : m < 60 ? plural(m, 'minute', 'minutes') : h < 24 ? plural(h, 'hour', 'hours') : plural(Math.floor(h / 24), 'day', 'days');
};
/** " · attempt 2 · 14 min", each part only when it is known. */
const progressTech = (p: WordParams) => `${count(p.n) === undefined ? '' : ` · attempt ${count(p.n)}`}${lastedTech(p.minutes) ? ` · ${lastedTech(p.minutes)}` : ''}`;
const forPlain = (p: WordParams) => (lastedPlain(p.minutes) ? ` for ${lastedPlain(p.minutes)}` : '');
/** "Attempt 2", or "This attempt". */
const attempt = (v: unknown): string => { const n = count(v); return n === undefined ? 'This attempt' : `Attempt ${n}`; };
const who = (v: unknown, fallback = 'The engineer') => text(v, fallback);
const project = (v: unknown) => text(v, 'The project');
const since = (v: unknown) => { const s = text(v, ''); return s ? ` since ${s}` : ''; };
/** What is said about an idea while the project's computer is away; reads without a name and without a time. */
const ideaAway = (p: WordParams) => {
  const name = text(p.machineName, '');
  return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The product manager shapes the idea when it is back.${p.paused ? ` ${IDEA_BUILT_LATER}` : ''}`;
};
/** A paused loop's idea is shaped, but nothing is built until the loop runs. */
const IDEA_BUILT_LATER = 'The task is built once this project\'s loop runs.';
/** The limit on shaping while a loop is paused, as a person reads it. */
const ideaTomorrow = (p: WordParams) =>
  `While the loop is paused, the product manager shapes ideas at most ${count(p.max) === undefined ? 'a few times' : plural(count(p.max)!, 'time', 'times')} a day. This one is shaped tomorrow, or when the loop runs.`;
const STAGE_NAMES: Record<string, string> = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };
/** "the Maintained stage", or "the project's stage" when it is not one of the three. */
const theStage = (v: unknown) => { const s = text(v, ''); return Object.hasOwn(STAGE_NAMES, s) ? `the ${STAGE_NAMES[s]} stage` : 'the project\'s stage'; };
/** Where a task is, said by the Now board's own column names ("in Merged today"); the stages the board does not show get plain names. */
const OFF_BOARD_PLACE: Record<string, string> = { triage: 'an idea being shaped', held: 'on hold', dropped: 'dropped' };
const taskPlace = (stage: string): string | undefined => {
  const column = boardColumnName(stage);
  return column === null ? OFF_BOARD_PLACE[stage] : `in ${column}`;
};
/** A working stage said as the Now board's column says it; any other stage is 'one stage'. */
function stuckStagePlain(stage: string): string {
  return (STUCK_STAGES as readonly string[]).includes(stage) ? (boardColumnName(stage) ?? 'one stage').toLowerCase() : 'one stage';
}
/** Why a finished change waits for the owner's OK, by the kind of approval the project asked for: [technical, plain, after "because"]. */
const OK_REASON: Record<string, [string, string]> = {
  every_change: ['the project asks for an OK on every change', 'you asked to approve every change'],
  high_risk: ['the change is high risk', 'it is a high-risk change'],
  sensitive_area: ['the change touches a sensitive area', 'it touches a sensitive area'],
};
const okTech = (v: unknown) => OK_REASON[text(v, '')]?.[0] ?? 'the project asks for an OK';
/** "This change is ready. It waits for your OK before it joins the main line, because it is a high-risk change." */
const okPlain = (v: unknown) => `This change is ready. It waits for your OK before it joins the main line${OK_REASON[text(v, '')] ? `, because ${OK_REASON[text(v, '')]![1]}` : ''}.`;
/** "a sensitive area: login and tokens". `areas` is the names already listed, `count` how many there are. */
const sensitive = (p: WordParams) => `${(count(p.count) ?? 1) === 1 ? 'a sensitive area' : 'sensitive areas'}${text(p.areas, '') ? `: ${text(p.areas, '')}` : ''}`;

/** "The product manager's part 2", or the same without a number. */
const partOf = (v: unknown) => (count(v) === undefined ? 'One of the product manager\'s parts' : `The product manager's part ${count(v)}`);
/** What can be wrong with a part of a split answer: [technical, plain after the part's name]. */
const PART_TITLE: Record<string, [string, string]> = {
  unreadable: ['it is not an object', 'could not be read'], missing: ['no title', 'has no title'],
  long: ['the title is too long', 'has a title that is too long'], body: ['no description', 'has no description'],
};
const PART_CHECKS: Record<string, [string, string]> = {
  none: ['no checks', 'has no checks'], command: ['a check has no command', 'has a check with no command'],
  expect: ['a check has no valid expect', 'has a check that does not say what a pass looks like'],
};
const PART_FILES: Record<string, [string, string]> = {
  none: ['no files', 'names no files'], unreadable: ['a file is not text', 'has a file that could not be read'],
  outside: ['a file is outside the repository or covers all of it', 'has a file that is not inside the project, or that covers the whole project'],
};

const T = {
  // ---------- why an attempt ended without a merge: the attempt's failure (attempts.outcome) ----------
  // tech: cmd, exit, n.  plain: n.
  checks_failed: {
    tech: (p) => `${attempt(p.n)} failed: ${text(p.cmd, 'a check')}${count(p.exit) === undefined ? '' : ` (exit ${count(p.exit)})`}`,
    plain: (p) => `${attempt(p.n)} built the change, but the tests did not pass. It goes back to be fixed.`,
  },
  // tech: blocking, summary.  plain: n.
  review_blocked: {
    tech: (p) => `${attempt(p.n)} review blocked: ${text(p.blocking, 'some')} blocking finding(s)${p.summary ? `: ${text(p.summary, '')}` : ''}`,
    plain: (p) => `${attempt(p.n)} was stopped by the reviewer, who found problems that must be fixed first. It goes back with what they found.`,
  },
  // tech: rule, path.  plain: n.
  guard_blocked: {
    tech: (p) => `${attempt(p.n)} refused by the change rules: ${text(p.rule, 'a rule')}${p.path ? ` (${text(p.path, '')})` : ''}`,
    plain: (p) => `${attempt(p.n)} broke one of the project's rules for changes, such as touching something it may not touch, so it was stopped. It goes back to be redone within the rules.`,
  },
  // tech: files, base.  plain: n.
  conflict: {
    tech: (p) => `${attempt(p.n)} merge conflict${p.files ? ` in ${text(p.files, '')}` : ''}${p.base ? ` against ${text(p.base, '')}` : ''}`,
    plain: (p) => `${attempt(p.n)} clashed with newer work on the main line. It will be redone on top of that work, on its own.`,
  },
  // tech: question.  plain: n.
  needs_you: {
    tech: (p) => `${attempt(p.n)} needs the owner${p.question ? `: ${text(p.question, '')}` : ''}`,
    plain: (p) => `${attempt(p.n)} cannot go on without an answer from you. The question is waiting under "Needs you".`,
  },
  // tech: by.  plain: n.
  stopped: {
    tech: (p) => `${attempt(p.n)} stopped by ${text(p.by, 'the owner')}`,
    plain: (p) => `${attempt(p.n)} was stopped by you. It does not count against the task.`,
  },
  // tech: machine, lease.  plain: machineName.
  lost: {
    tech: (p) => `lease expired${p.machine ? ` on ${text(p.machine, '')}` : ''}${p.lease ? ` (${text(p.lease, '')})` : ''}: attempt not counted`,
    plain: (p) => `${text(p.machineName, 'The computer')} stopped answering while this was being built, so the work was lost. It does not count against the task, and it starts again.`,
  },
  // tech: window, until, provider.  plain: until.
  limit: {
    tech: (p) => `provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}: attempt not counted`,
    plain: (p) => `The AI plan's usage limit was reached, so the work paused${p.until ? ` until ${text(p.until, '')}` : ' until it resets'}. It does not count against the task.`,
  },
  // tech: detail.  plain: none.
  env_failed: {
    tech: (p) => `environment failure${p.detail ? `: ${text(p.detail, '')}` : ''}: attempt not counted`,
    plain: () => 'Something on the computer went wrong, not the change itself, so this try does not count against the task. It starts again.',
  },
  // A review that hit a usage limit: the change is kept and reviewed later. tech: n, window, until.  plain: until.
  review_limit: {
    tech: (p) => `${attempt(p.n)} review hit the provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}: change kept, review queued again, not counted`,
    plain: (p) => `The AI plan's usage limit was reached during the review. The finished change is kept and will be reviewed ${p.until ? `after ${text(p.until, '')}` : 'when the limit resets'}. It does not count against the task.`,
  },
  // A review run that did not finish: the change is kept and reviewed again. tech: n, detail.  plain: none.
  review_retry: {
    tech: (p) => `${attempt(p.n)} review did not finish${p.detail ? `: ${text(p.detail, '')}` : ''}: change kept, review queued again, not counted`,
    plain: () => 'The review could not be finished. The finished change is kept and will be reviewed again. It does not count against the task.',
  },
  // tech: cmd.  plain: none.
  requeued_red: {
    tech: (p) => `requeued: the main line was red${p.cmd ? ` and fails the same command: ${text(p.cmd, '')}` : ''}: attempt not counted`,
    plain: () => 'The main line was failing its tests, so this task was put back in the queue until that is fixed. It does not count against the task.',
  },

  // The build ended without a usable change (no commit, or the engineer's run failed). Counted, like a failed check.
  // tech: why.  plain: n.
  build_failed: {
    tech: (p) => `${attempt(p.n)} build failed: ${text(p.why, 'no result')}`,
    plain: (p) => `${attempt(p.n)} did not produce a usable change, so it counts as a failed try. It goes back to be done again.`,
  },

  // ---------- what the team did (events.text) ----------
  // tech: sha, n.  plain: n, reviewed.
  merged: {
    tech: (p) => `merged${p.sha ? ` ${text(p.sha, '').slice(0, 12)}` : ''} on attempt ${count(p.n) ?? '?'}`,
    plain: (p) => `${attempt(p.n)} passed its tests${p.reviewed === false ? '' : ' and the review'}, and the change is now part of the project.`,
  },
  // The question asked when a task used up its tries. tech: n, last.  plain: n.
  question_attempts_cap: {
    tech: (p) => `attempt cap reached after ${count(p.n) ?? '?'} counted attempts${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: (p) => `The engineers tried ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} and did not get it working. Tell them what to try next, or drop the task.`,
  },

  // The question asked when the machine failed several times in a row. tech: n, last.  plain: none.
  question_env_cap: {
    tech: (p) => `environment failed ${count(p.n) ?? '?'} attempts in a row; stopped${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: () => 'Something on the computer went wrong several times in a row, so the work has stopped and is not costing any more money. Fix the cause and try again, or drop the task.',
  },

  // The question asked when a finished change needs the owner's OK before it merges. tech: kind.  plain: kind (every_change, high_risk or sensitive_area).
  question_needs_ok: {
    tech: (p) => `waiting for the owner's OK before the merge: ${okTech(p.kind)} (${text(p.kind, 'unknown')})`,
    plain: (p) => `${okPlain(p.kind)} Merge it, send it back to be done again, or drop it.`,
  },

  // ---------- why something waits (phases.cause) ----------
  // tech: ahead, minutes.  plain: ahead, minutes.
  waiting_start: {
    tech: (p) => `waiting to start${count(p.ahead) === undefined ? '' : ` · ${count(p.ahead)} ahead`}`,
    plain: (p) => `Waiting for its turn${count(p.ahead) === undefined ? '' : `: ${count(p.ahead)} ${count(p.ahead) === 1 ? 'task is' : 'tasks are'} ahead of it`}.`,
  },
  // Something on the machine failed, and the task rests before the next try. tech: until.  plain: until.
  waiting_retry: {
    tech: (p) => `retry after an environment failure${p.until ? `, not before ${text(p.until, '')}` : ''}`,
    plain: (p) => `Something on the computer went wrong, so this waits a few minutes before the next try${p.until ? ` at ${text(p.until, '')}` : ''}.`,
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
    plain: (p) => `${text(p.reason, 'The answer from the product manager could not be used, so nothing was changed.')} That has now happened ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it has stopped asking. Change the task, for example by describing it more clearly, and it will ask again.`,
  },
  // The product manager could not run on the machine too often in a row: no more tries until the task is changed. tech: n, last.  plain: n.
  triage_machine_stopped: {
    tech: (p) => `triage stopped after ${count(p.n) ?? 'several'} environment failures in a row, until the task is changed${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: (p) => `The product manager could not run on the computer ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it has stopped trying instead of trying for ever. You can sort this task by hand, or change it and the product manager will try again.`,
  },
  // ---------- the product manager's split of a task that used up its tries (docs/ARCHITECTURE.md "Retries and escalation") ----------
  // The task waits for the split. tech: n.  plain: none.
  split_waiting: {
    tech: (p) => `waiting for the product manager to split the task${count(p.n) === undefined ? '' : ` after ${plural(count(p.n)!, 'counted attempt', 'counted attempts')}`}`,
    plain: () => 'The engineers used up their tries, so the product manager is cutting this task into smaller parts. Nothing else runs on it meanwhile.',
  },
  // The product manager could not run on the machine too often in a row while splitting: no more tries until the task is changed. tech: n.  plain: n.
  split_machine_stopped: {
    tech: (p) => `split stopped after ${count(p.n) ?? 'several'} environment failures in a row, until the task is changed`,
    plain: (p) => `The product manager could not run on the computer ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row while splitting this task, so it has stopped trying instead of trying for ever. You can drop this task, or change it and put it back in the queue.`,
  },
  // The task was cut up: it is dropped and its parts are ready. One line of the task's history. tech: keys, n.  plain: parts, titles (the names of the new tasks).
  split_done: {
    tech: (p) => `split into ${text(p.keys, 'smaller tasks')}${count(p.n) === undefined ? '' : ` after ${plural(count(p.n)!, 'counted attempt', 'counted attempts')}`}; the task is dropped`,
    plain: (p) => `The product manager split this task into ${count(p.parts) === undefined ? 'smaller tasks' : plural(count(p.parts)!, 'smaller task', 'smaller tasks')}${text(p.titles, '') ? `: ${text(p.titles, '')}` : ''}. They are ready to be built, and this task is dropped.`,
  },
  // Why a split answer was refused. Each plain text is one sentence that names the part and never repeats what the model wrote.
  // The answer is not an object with a yes or no in it.
  split_unreadable: {
    tech: () => 'split answer refused: it is not an object with a can_split flag',
    plain: () => 'The answer about splitting the task could not be read, so nothing was changed.',
  },
  // The parts of a split could not be saved, so nothing was changed. tech: detail (the error's own text).
  split_failed: {
    tech: (p) => `split not written: the parts could not be saved and the split was undone${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: () => 'The product manager cut the task up, but the parts could not be saved, so nothing was changed.',
  },
  // A provider's check threw instead of answering. tech: detail (the error's own text).
  provider_check_failed: {
    tech: (p) => `provider check threw${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: () => 'This provider could not be checked.',
  },
  // The Loops screen's provider list. tech: machines.  plain: machines.
  provider_connected: {
    tech: (p) => `provider ready on ${plural(count(p.machines) ?? 0, 'machine', 'machines')}`,
    plain: (p) => `Connected on ${plural(count(p.machines) ?? 0, 'machine', 'machines')}.`,
  },
  provider_not_connected: {
    tech: () => 'provider not ready: no machine reports it ok',
    plain: () => 'Not connected: no machine has it ready.',
  },
  // The same list's state of an openai-compat provider, which needs a key and not a machine's check.
  provider_key_ready: { tech: () => 'openai-compat provider has an address and a saved key', plain: () => 'Connected: its key is saved on this server.' },
  provider_needs_key: { tech: () => 'openai-compat provider is not ready: it needs an address and a saved key', plain: () => 'Not connected: save its key to connect it.' },
  provider_needs_model: { tech: () => 'openai-compat provider has an address and a saved key, but no usable listed model', plain: () => 'Its key is saved, but it has no model yet, so it cannot do any work. Add one under "Models".' },
  provider_list_keys_unreadable: { tech: () => 'secrets.json in the data folder could not be read, so no provider key can be used', plain: () => 'The file with the saved keys could not be read, so its key cannot be used. Ask whoever set up VibMngr to check the file secrets.json in its data folder.' },
  provider_list_keys_damaged: { tech: () => 'secrets.json in the data folder is not in the documented form, so this provider key cannot be used', plain: () => 'The file with the saved keys is damaged, so its key cannot be used. Ask whoever set up VibMngr to repair or remove the file secrets.json in its data folder, then save your keys again.' },
  // Saving and removing an AI provider's key. No wording here takes a parameter, so none can ever quote a key.
  provider_key_saved: { tech: () => 'provider key saved in the secrets file, not in the database', plain: () => 'Key saved. It is kept only on this server, never in the database.' },
  provider_key_removed: { tech: () => 'no provider key is kept for this provider in the secrets file now', plain: () => 'Key removed.' },
  // Adding an OpenAI-compatible address. tech: name.  plain: name. No wording takes the address, so none can quote a key in it.
  provider_added: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} added; no key is saved for it`,
    plain: (p) => `Added ${text(p.name, 'the AI provider')}. Save its key to connect it.`,
  },
  provider_connect_no_name: { tech: () => 'provider connect refused: name is missing, not text, blank, longer than 60 characters or more than one line', plain: () => 'There is no usable name here, so nothing was added. Give it a name of up to 60 characters, on one line.' },
  provider_connect_bad_address: { tech: () => 'provider connect refused: base_url is not an http or https address of at most 500 characters with no user, password, query, fragment or space', plain: () => 'This address cannot be used, so nothing was added. Give an address that starts with http:// or https:// and holds no key or password. Leave out spaces and anything from a question mark or a # sign on.' },
  provider_connect_same_address: { tech: () => 'provider connect refused: a provider with this base_url exists already', plain: () => 'This address has been added already, so nothing was changed.' },
  provider_key_no_provider: { tech: () => 'provider key refused: no provider has this id', plain: () => 'This AI provider is not in VibMngr any more, so nothing was changed. Reload the page.' },
  provider_key_not_needed: { tech: () => 'provider key refused: only an openai-compat provider takes a key; a command-line provider signs in on its machine', plain: () => 'This AI provider takes no key here: it signs in on the machine that runs it. Nothing was changed.' },
  provider_key_empty: { tech: () => 'provider key refused: api_key is missing, not text, blank or longer than 4096 characters', plain: () => 'There is no usable key here, so nothing was changed. Paste the key from your AI provider: it can be up to 4096 characters long.' },
  // The secrets file stopped a save or a removal. No wording takes a parameter, so none can quote the file, a key or a folder.
  provider_keys_unreadable: { tech: () => 'provider key change refused: secrets.json in the data folder could not be read', plain: () => 'The file with the saved keys could not be read, so nothing was changed. Ask whoever set up VibMngr to check the file secrets.json in its data folder.' },
  provider_keys_damaged: { tech: () => 'provider key change refused: secrets.json is not JSON or not in the expected form', plain: () => 'The file with the saved keys is damaged, so nothing was changed. Ask whoever set up VibMngr to repair or remove the file secrets.json in its data folder, then save your keys again.' },
  provider_keys_not_saved: { tech: () => 'provider key change failed: secrets.json or its folder could not be written', plain: () => 'The key file could not be written, so nothing was changed. Check that the server has free space and may write in its data folder, then try again.' },
  // Correcting or removing an AI provider that was added by its address. No wording takes the address or a key.
  // tech: name, addressChanged, hasKey.  plain: name, addressChanged, hasKey.
  provider_changed: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} changed; address ${p.addressChanged ? 'changed' : 'unchanged'}; ${p.hasKey ? 'a key is saved for it' : 'no key is saved for it'}`,
    plain: (p) => `Changed ${text(p.name, 'the AI provider')}.${p.addressChanged && p.hasKey ? ' Its saved key is sent to the new address from now on.' : ''}`,
  },
  provider_change_same: { tech: () => 'provider change left nothing to do: the same name and base_url are stored already', plain: () => 'That is saved already, so nothing was changed.' },
  // tech: name, keyRemoved.  plain: name, keyRemoved.
  provider_removed: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} removed; ${p.keyRemoved ? 'its key was removed from the secrets file, and an undo does not bring it back' : 'no key was saved for it'}`,
    plain: (p) => `Removed ${text(p.name, 'the AI provider')}.${p.keyRemoved ? ' Its key was removed too: after an Undo, save the key again.' : ''}`,
  },
  provider_change_no_name: { tech: () => 'provider change refused: name is not text, blank, longer than 60 characters or more than one line', plain: () => 'There is no usable name here, so nothing was changed.' },
  provider_change_bad_address: { tech: () => 'provider change refused: base_url is not an http or https address of at most 500 characters with no user, password, query, fragment or space', plain: () => 'This address cannot be used: it has to start with http:// or https://, with no key, password, space, question mark or # sign in it, so nothing was changed.' },
  provider_change_nothing: { tech: () => 'provider change refused: the body has neither name nor base_url', plain: () => 'No new name or address was sent, so nothing was changed.' },
  provider_change_not_here: { tech: () => 'provider change refused: only an openai-compat provider is changed or removed here', plain: () => 'This AI provider is set up on the machine itself, so it cannot be changed or removed here.' },
  // tech: name, count (the people who use it; 0 when only an open job names it).  plain: name, count.
  provider_in_use: {
    tech: (p) => {
      const n = count(p.count) ?? 0;
      return `provider removal refused: ${text(p.name, 'the provider')} ${n > 0 ? `is the provider of ${plural(n, 'person', 'people')}` : 'is named by a queued or leased job'}`;
    },
    plain: (p) => {
      const n = count(p.count) ?? 0;
      return n > 0
        ? `${text(p.name, 'This AI provider')} is used by ${plural(n, 'person', 'people')}, so it was not removed. Give them another AI provider on the Loop page first.`
        : `${text(p.name, 'This AI provider')} is being used right now, so it was not removed. Try again when that work is done.`;
    },
  },
  // tech: name.  plain: name.
  provider_has_history: {
    tech: (p) => `provider removal refused: model runs or attempts are recorded for ${text(p.name, 'the provider')}`,
    plain: (p) => `${text(p.name, 'This AI provider')} has done work that Insights still counts, so it stays in the list. Remove its key if it should not be used any more.`,
  },
  // Saving the list of an openai-compat provider's models. No wording takes a parameter.
  provider_models_saved: { tech: () => 'provider model list saved', plain: () => 'Models saved.' },
  provider_models_same: { tech: () => 'provider model list unchanged: the same list is stored already', plain: () => 'These models are already saved, so nothing was changed.' },
  provider_models_not_needed: { tech: () => 'provider models refused: only an openai-compat provider takes a model list', plain: () => 'This AI provider brings its own models, so nothing was changed.' },
  provider_models_bad: {
    tech: () => 'provider models refused: models must be a list of at most 20 entries, each with a one-line id of 1 to 200 characters used once, a tier of small, standard or strong, and an optional one-line label of at most 60 characters',
    plain: () => `Each model needs a name and a strength (${tierWord('small')}, ${tierWord('standard')} or ${tierWord('strong')}), and a name only once. Nothing was changed.`,
  },
  // The product manager said it cannot be split.
  split_declined: {
    tech: () => 'split answer: can_split is false',
    plain: () => 'The product manager says the task cannot be split into separate parts.',
  },
  // Too few or too many parts. tech: n, min, max.  plain: n, min, max.
  split_count: {
    tech: (p) => `split answer refused: ${count(p.n) ?? '?'} part(s), a split has ${count(p.min) ?? 2} to ${count(p.max) ?? 5}`,
    plain: (p) => (count(p.n) ?? 0) > (count(p.max) ?? 5) ? `A split may have at most ${count(p.max) ?? 5} parts.` : `A split needs at least ${count(p.min) ?? 2} parts.`,
  },
  // A part has no usable title or description. tech: part, problem (unreadable, missing, long, body).  plain: part, problem.
  split_part_title: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_TITLE[text(p.problem, '')]?.[0] ?? 'title or description not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_TITLE[text(p.problem, '')]?.[1] ?? 'has no usable title or description'}.`,
  },
  // A part has no usable checks. tech: part, problem (none, command, expect).  plain: part, problem.
  split_part_checks: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_CHECKS[text(p.problem, '')]?.[0] ?? 'checks not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_CHECKS[text(p.problem, '')]?.[1] ?? 'has no usable checks'}.`,
  },
  // A part has no usable files. tech: part, problem (none, unreadable, outside).  plain: part, problem.
  split_part_files: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_FILES[text(p.problem, '')]?.[0] ?? 'files not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_FILES[text(p.problem, '')]?.[1] ?? 'has no usable files'}.`,
  },
  // Two parts would touch the same files, so they could not be built side by side. tech: a, b.  plain: a, b.
  split_overlap: {
    tech: (p) => `split answer refused: parts ${count(p.a) ?? '?'} and ${count(p.b) ?? '?'} have files that overlap`,
    plain: (p) => count(p.a) === undefined || count(p.b) === undefined
      ? 'Two of the product manager\'s parts would touch the same files, so they could not be built side by side.'
      : `The product manager's part ${count(p.a)} and part ${count(p.b)} would touch the same files, so they could not be built side by side.`,
  },
  // The question asked when a task used up its tries and could not be split. tech: n, last, detail.  plain: n, reason (the refusal's own plain text).
  question_cannot_split: {
    tech: (p) => `attempt cap reached after ${count(p.n) ?? '?'} counted attempts${p.last ? `; last: ${text(p.last, '')}` : ''}; split not possible${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: (p) => `The engineers tried ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} and did not get it working, and splitting it into smaller parts did not work either.${text(p.reason, '') ? ` ${text(p.reason, '')}` : ''} Tell them what to try next, or drop the task.`,
  },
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
  // plain: used (percent of the whole limit of that window), share (percent allowed by now), next.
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
      return `${five ? 'Keeping a steady pace inside the 5-hour limit' : 'Keeping a steady pace, so the AI plan lasts all week'}:${figures}${next ? `, so the next task starts at ${next}` : ''}.`;
    },
  },
  // Only the Build loop's lowered line stops it (server/engine/claim.ts). tech: reserve, job, next.  plain: job, next.
  waiting_reserve: {
    tech: (p) => `pace: line lowered by the ${text(p.reserve, '?')}% reserve of a ${text(p.job, 'running')} loop${p.next ? ` · next start ${text(p.next, '')}` : ''}`,
    plain: (p) => `Build waits: the rest is kept for ${p.job === undefined || p.job === 'maintain' ? 'the maintenance loop' : 'another loop'}.${p.next ? ` The next task starts at ${text(p.next, '')}.` : ''}`,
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
  // tech: from (stage key), n (attempt, when one was running).  plain: from (stage key, shown by its plain name).
  task_stopped: {
    tech: (p) => `stopped by the owner while in stage ${text(p.from, 'unknown')}${count(p.n) === undefined ? '' : `; attempt ${count(p.n)} ended as stopped, not counted`}; held`,
    plain: (p) => {
      const from = taskPlace(text(p.from, ''));
      return from ? `You stopped this task. It was ${from} and is now on hold.` : 'You stopped this task. It is now on hold.';
    },
  },

  // The owner started a stopped task again (POST /api/tasks/:id/start): the line in its history. tech: none.  plain: none.
  task_started: {
    tech: () => 'started again by the owner: held -> ready, waiting for its turn; no attempt was changed',
    plain: () => 'You started this task again. It is waiting for its turn.',
  },

  // ---------- what is happening to a task on the board (GET /api/now) ----------
  // tech: n, minutes.  plain: minutes.
  status_building: {
    tech: (p) => `building${progressTech(p)}`,
    plain: (p) => `Being built${forPlain(p)}.`,
  },
  status_tests: {
    tech: (p) => `tests running${progressTech(p)}`,
    plain: (p) => (forPlain(p) ? `The tests have been running${forPlain(p)}.` : 'The tests are running.'),
  },
  status_review: {
    tech: (p) => `in review${progressTech(p)}`,
    plain: (p) => `With the reviewer${forPlain(p)}.`,
  },
  status_triage: {
    tech: () => 'triage: the product manager is at work',
    plain: () => 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.',
  },
  status_merging: {
    tech: (p) => `merging${progressTech(p)}`,
    plain: (p) => `Being merged into the main line${forPlain(p)}.`,
  },
  // The board shows the time beside it. tech: sha.  plain: none.
  status_merged: {
    tech: (p) => `merged${p.sha ? ` ${text(p.sha, '').slice(0, 12)}` : ''}`,
    plain: () => 'Now part of the project.',
  },
  // A task nobody will build any more. tech: none.  plain: none.
  status_dropped: {
    tech: () => 'dropped',
    plain: () => 'This task was dropped. Nothing will be built for it.',
  },
  // Put after a wait's cause. tech: minutes.  plain: minutes.
  status_lasted: {
    tech: (p) => `for ${lastedTech(p.minutes) || 'an unknown time'}`,
    plain: (p) => `${lastedPlain(p.minutes) ? `For ${lastedPlain(p.minutes)}` : 'For some time'} so far.`,
  },

  // ---------- why nobody is at work, or nothing waits (the figures on Now) ----------
  idle_no_loop: {
    tech: () => 'no loop running',
    plain: () => 'No loop is running. Start one to get work going.',
  },
  idle_only_checks: {
    tech: () => 'no build or maintain loop running · check loops running',
    plain: () => 'No loop is building. Start one to get work going. The loops that look around and report go on.',
  },
  idle_nothing_ready: {
    tech: () => 'no ready task in a running loop',
    plain: () => 'No task is ready to be built.',
  },
  waiting_nothing: {
    tech: () => 'nothing waiting',
    plain: () => 'Nothing is waiting.',
  },

  // ---------- the red main line (projects.red) ----------
  // tech: since, failing, checks, repair.  plain: project, since, failing, repair. repair is 'merged' when a repair
  // merged that the run which found the failure did not test, and 'none' when no repair is open or waiting for that
  // test; without it one is being built.
  red_main_prototype: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · stage prototype: work continues`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}. Work goes on, because this project is only a prototype.`,
  },
  red_main_development: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · only Critical and repair tasks run${p.repair === 'merged' ? ' · a repair merged during the run, the next run decides' : p.repair === 'none' ? ' · no open repair task' : ''}`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}.${count(p.failing) === undefined ? '' : ` ${plural(count(p.failing)!, 'check fails', 'checks fail')}.`} Only Critical tasks run until it works again; ${p.repair === 'merged' ? 'a repair has just been merged and the next test run checks it' : p.repair === 'none' ? 'no repair is being built yet' : 'a repair is being built'}.`,
  },
  red_main_maintained: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · new tasks wait except Critical and repair tasks · changes already being built may merge · the culprit is reverted if it can be found`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}. New tasks wait, except Critical ones and repairs. Changes already being built can still be merged. The change that broke it is looked for, and taken out when it can be found.`,
  },

  // Behind "Why?" on the red line. tech: minutes, other.  plain: minutes, otherTitle, stage. A maintained project gets
  // no repair task from the test run, so with none it says what happens instead.
  red_main_why: {
    tech: (p) => `red for ${lastedTech(p.minutes) || 'an unknown time'} · ${p.other ? `repair ${text(p.other, '')}` : 'no open repair task'}`,
    plain: (p) => `The tests on the main line have been failing${forPlain(p)}. ${p.otherTitle ? `The task "${text(p.otherTitle, '')}" is there to repair it.` : p.stage === 'maintained' ? 'The change that broke it is looked for, and taken out when it can be found.' : 'There is no task to repair it yet.'}`,
  },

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
  // A running loop of a sample project that no computer ever works on.
  loop_sample_still: {
    tech: () => 'running · sample project on a sample machine that takes no work',
    plain: () => 'Switched on, but this is a sample project that stands still. No team works on it, so its tasks do not move.',
  },
  // A task waits for its computer, which stopped answering. tech: since (already formatted).  plain: machineName, since.
  waiting_machine_away: {
    tech: (p) => `machine asleep${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `Waits for the computer${name ? ` "${name}"` : ''}, which has not answered${since(p.since)}. Work goes on when it is back.`;
    },
  },
  loop_stopping: {
    tech: () => 'stopping · finishing started tasks',
    plain: () => 'Stopping: it finishes the tasks it has already started, and starts nothing new.',
  },
  loop_setting_up: {
    tech: () => 'setting up · not started',
    plain: () => 'Being set up. Finish the setup, then start it.',
  },
  loop_stopped_ready: {
    tech: () => 'stopped · setup complete',
    plain: () => 'Stopped: ready to start.',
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

  // ---------- how careful the loop is with one change (tasks.risk_reasons, shared/risk.ts) ----------
  // tech: stage.  plain: stage.
  risk_stage_rules: {
    tech: (p) => `stage ${text(p.stage, 'unknown')}: no sensitive area touched, its own rules apply`,
    plain: (p) => `This change follows the usual rules of ${theStage(p.stage)}.`,
  },
  // tech: stage, effective, detail.  plain: effective, areas, count.
  risk_raised: {
    tech: (p) => `stage ${text(p.stage, 'unknown')} raised to ${text(p.effective, 'the next one')}; sensitive ${text(p.detail, 'area')}`,
    plain: (p) => `This change touches ${sensitive(p)}. It is handled with more care, by the rules of ${theStage(p.effective)}.`,
  },
  // tech: stage, detail.  plain: stage, areas, count.
  risk_already_highest: {
    tech: (p) => `stage ${text(p.stage, 'unknown')}: already the highest, not raised; sensitive ${text(p.detail, 'area')}`,
    plain: (p) => { const s = theStage(p.stage); return `This change touches ${sensitive(p)}. ${s[0]!.toUpperCase()}${s.slice(1)} is already the most careful, so its rules stay.`; },
  },

  // ---------- why a task is assigned to someone (tasks.assign_reason) ----------
  // tech: person, slot.  plain: person.
  assign_free: {
    tech: (p) => `assigned to ${text(p.person, 'an engineer')}: free slot, no overlapping task`,
    plain: (p) => `${who(p.role ?? p.person)} is free, and no other task touches the same files.`,
  },
  // tech: person, from, to, after.  plain: none.
  assign_escalated: {
    tech: (p) => `assigned to ${text(p.person, 'an engineer')} on ${text(p.to, 'a stronger model')}: failed ${count(p.after) ?? 2} times on ${text(p.from, 'the first model')}`,
    plain: (p) => `It failed ${count(p.after) === 1 ? 'once' : `${count(p.after) ?? 2} times`} with the first setting, so the lead moved it to a stronger one.`,
  },
  // tech: rule.  plain: label.
  assign_rule: {
    tech: (p) => `rule matched: ${text(p.rule, 'a rule')}`,
    plain: (p) => `Your rule decided this: ${text(p.label, 'it matched a rule you set')}.`,
  },
  assign_manual: {
    tech: (p) => `assigned by the owner to ${text(p.person, 'a person')}`,
    plain: () => 'You chose who does this.',
  },
  // Nobody has the task yet (the Now card's assignee line).
  assign_none: {
    tech: () => 'not assigned: no person chosen yet',
    plain: () => 'Not assigned yet.',
  },
  // The owner handed the task back to the lead (the note of the "Assigned to" answer).
  assign_auto: {
    tech: () => 'assignment handed back to the lead',
    plain: () => 'The lead will decide who does this when it is its turn.',
  },
  assign_owner: {
    tech: () => 'assigned to the owner: the loop leaves it alone',
    plain: () => 'You said you will do this yourself, so the loop leaves it alone.',
  },

  // ---------- why a task has its priority (tasks.priority_reason) ----------
  priority_critical: {
    tech: (p) => `critical${p.by ? `, set by ${text(p.by, '')}` : ''}`,
    plain: () => 'It is Critical, so it goes before everything else.',
  },
  priority_repair: {
    tech: () => 'repair task: runs before all others',
    plain: () => 'It repairs the main line, so it goes before everything else.',
  },
  // ---------- what the whole-suite run on the main line recorded (events and the repair task's body) ----------
  // tech: since (already formatted, optional).  plain: project (a name a person gave), nothing else.
  green_main: {
    tech: (p) => `main line green again · was red${since(p.since)}`,
    plain: (p) => `${project(p.project)}: the tests pass again on its main line. Work goes on as usual.`,
  },
  // The line in a task's own history when the main line turned green and ended its red wait. plain: project.
  red_wait_ended: {
    tech: () => 'red-line wait ended: the full test run on the main line is green, waiting_red released to waiting_start',
    plain: (p) => `${project(p.project)}: the tests pass again on its main line, so this task can start.`,
  },
  // The line in a task's own history when it starts waiting for the red main line. plain: project.
  red_wait_started: {
    tech: () => 'red-line wait started: the full test run on the main line is red, the task is held in waiting_red (only Critical and repair tasks start)',
    plain: (p) => `${project(p.project)}: the tests fail on its main line, so only Critical and repair tasks start until they pass again. This task waits.`,
  },
  repair_task: {
    tech: () => 'repair: the full test run on the main line failed; this task\'s checks are the failing commands',
    plain: () => 'The tests fail on the main line. Find what broke them and make them pass again.',
  },
  red_repair_merged: {
    tech: () => 'red, no repair task: a repair merged after this run began, so the next run decides (one defect, one task)',
    plain: () => 'The tests still fail on the main line, but a repair was added while they ran, so the next run decides. Nothing needs you yet.',
  },
  red_repair_open: {
    tech: () => 'red, no new repair task: one repair task is already open',
    plain: () => 'The tests still fail on the main line. A repair is already being worked on, so no second one was added.',
  },
  // tech: goal.  plain: goalTitle.
  priority_goal: {
    tech: (p) => `serves goal ${text(p.goal, '?')}`,
    plain: (p) => p.goalTitle ? `It serves the goal "${text(p.goalTitle, '')}".` : 'It serves one of your goals.',
  },
  priority_pinned: {
    tech: () => 'queue_pin set by the owner',
    plain: () => 'You moved it to the top.',
  },
  // A machine's state on the Machines screen. tech: the state name.  plain: none.
  machine_ready: { tech: () => 'ready', plain: () => 'Ready for work.' },
  machine_running: { tech: () => 'running', plain: () => 'Working on a task.' },
  machine_asleep: { tech: () => 'asleep', plain: () => 'Asleep. Work resumes when it wakes.' },
  machine_offline: { tech: () => 'offline', plain: () => 'Not connected right now.' },
  // A computer whose installed code is not the code this server hands out. tech: version, mark.  plain: none.
  machine_outdated: {
    tech: (p) => `runner version ${text(p.version, 'unknown')} does not carry this server's code mark ${text(p.mark, 'unknown')}`,
    plain: () => 'This computer runs an older version of VibMngr. Newer fixes, safety fixes too, are missing there.',
  },
  // Shown with the line that updates such a computer.  plain: machineName.
  machine_update_note: {
    tech: () => 'running the install line again: the installer replaces the files, keeps the token, leaves the join code unused and restarts the service',
    plain: (p) => {
      const name = text(p.machineName, '');
      return `Run this line on ${name ? `"${name}"` : 'that computer'}, as the same user as before. It updates VibMngr there and starts it again. The computer keeps its place and its settings. Work that is running there is cut off and starts again.`;
    },
  },
  // Shown with the one-time line for adding a machine.
  // Refused before any join code is made: the address in the request could not be pasted safely into a shell.
  // A piece of the job log was refused by the server for good; the runner leaves this note in its place. No params.
  log_part_refused: { tech: () => 'a piece of the job log was refused by the server for good and was not saved', plain: () => 'Part of this log could not be saved: the server refused it.' },
  machine_join_address_refused: { tech: () => 'join code refused: host is not a host name or IP address with an optional port', plain: () => 'This address could not be used to make the line for adding a machine, so nothing was changed. Open VibMngr by its usual address and try again.' },
  machine_join_note: { tech: () => `join code: single use, expires after ${JOIN_CODE_MINUTES} minutes`, plain: () => `Run this on the computer you want to add. It works once, for ${JOIN_CODE_MINUTES} minutes.` },
  machine_join_run_out: { tech: () => `join code shown on Add a machine has passed its ${JOIN_CODE_MINUTES}-minute life; a new one must be requested`, plain: () => 'This code has run out. Press Add a machine for a fresh one.' },
  machine_join_lifetime: { tech: () => `join code: single use, valid for ${JOIN_CODE_MINUTES} minutes; request a new one with Add a machine`, plain: () => `The code works once and for ${JOIN_CODE_MINUTES} minutes. Press Add a machine again for a fresh one.` },
  // The repository reader's answer was refused (KL-039). One fixed sentence each; nothing the model wrote is ever put in. No params.
  read_unreadable: { tech: () => 'setup read refused: the answer is not an object with exactly the schema keys', plain: () => 'The reading of the project could not be understood, so nothing was filled in.' },
  read_text: { tech: () => 'setup read refused: tools, how_to_test, release or activity is not a string of 1 to 200 characters on one line', plain: () => 'The reading of the project had a description that was missing, too long or not on one line, so nothing was filled in.' },
  read_checks: { tech: () => 'setup read refused: checks is not 1 to 8 objects of exactly cmd and expect, with a one-line cmd of at most 500 characters and an expect of exit0 or contains:', plain: () => 'The reading of the project had checks that could not be used, so nothing was filled in.' },
  read_stage: { tech: () => 'setup read refused: stage is not prototype, development or maintained', plain: () => 'The reading of the project did not say how far along it is in a way that could be used, so nothing was filled in.' },
  read_areas: { tech: () => 'setup read refused: sensitive_areas is not at most 20 safe paths inside the repository', plain: () => 'The reading of the project listed sensitive files or folders that could not be used, so nothing was filled in.' },
  read_install: { tech: () => 'setup read refused: install is not a string of at most 300 characters on one line without control characters', plain: () => 'The reading of the project had a way to install its packages that could not be used, so nothing was filled in.' },
  // ---------- reading a project's code for its setup (server/engine/read-job.ts, server/routes/project-read.ts) ----------
  // Why it was not asked for. No params.
  read_project_ready: { tech: () => 'project read refused: the project setup is already finished', plain: () => 'This project is already set up, so its code is not read for the setup. Nothing was changed.' },
  read_needs_repo: { tech: () => 'project read refused: repo_url is empty', plain: () => 'Say where the code is first: add its address, then try again. Nothing was changed.' },
  read_running: { tech: () => 'project read refused: a read job is leased to a machine', plain: () => 'The code is still being read. Wait for that to finish, then ask again. Nothing was changed.' },
  read_no_machine: { tech: () => 'project read refused: no usable machine is ready or running (only the project\'s own, when it names one)', plain: () => 'The computer that would read the code is not connected right now. Connect one or wake it, then try again. Nothing was spent.' },
  read_no_provider: { tech: () => 'project read refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then try again. Nothing was spent.' },
  // Why it gave nothing. tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain.
  read_no_code: { tech: (p) => `project read job failed: ${text(p.detail, 'no detail given')}`, plain: () => 'The code could not be read on the computer. Check that the address is right and that the computer may open it, then try again.' },
  read_failed: { tech: (p) => `project read failed: ${text(p.detail, 'no detail given')}`, plain: () => 'Something went wrong while the code was read, so nothing was filled in. Try again.' },
  read_machine: { tech: (p) => `project read could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => 'The computer could not run the AI provider, so the code was not read. Try again.' },
  read_lost: { tech: () => 'project read lost: the lease ran out before the machine answered', plain: () => 'The computer stopped answering, so the code was not read. Try again.' },
  read_limit: {
    tech: (p) => `project read failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p) => `The AI provider reached its usage limit, so the code was not read. Try again after ${text(p.until, 'it lifts')}.`,
  },
  // Why a queued reading has not been picked up.  tech: machineName, since.  plain: machineName, since.
  read_wait_machine: {
    tech: (p) => `project read queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The code is read when it is back.`;
    },
  },
  read_wait_slots: {
    tech: (p) => `project read queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. The code is read when one is free.`;
    },
  },
  read_wait_pickup: { tech: () => 'project read queued: the machine has not claimed the job yet', plain: () => 'The computer picks this up within a few seconds.' },
  // Undo was refused. The optional param `table` (the kind of record, never shown in plain) is read by the technical wording only.
  undo_not_found: { tech: (p) => `undo refused: change ${text(p.table, 'unknown')} was not found in the change log`, plain: () => 'There is nothing to undo here. It may be older than VibMngr keeps, or it was never made.' },
  undo_already: { tech: (p) => `undo refused: change ${text(p.table, 'unknown')} was already undone`, plain: () => 'This was already undone, so nothing was changed.' },
  undo_changed_since: { tech: (p) => `undo refused: row of ${text(p.table, 'unknown')} was changed after the change, so undoing it would lose the newer change`, plain: () => 'This was changed again after that, so undoing it now would lose the newer change. Nothing was changed.' },
  // A change to a task was taken back (or put back again). tech: from, to (stage keys), change (the change id).  plain: from, to (stage keys, shown by their plain names).
  task_undone: {
    tech: (p) => `undo: change ${text(p.change, 'unknown')} to the task taken back, stage ${text(p.from, 'unknown')} -> ${text(p.to, 'unknown')}`,
    plain: (p) => {
      const from = taskPlace(text(p.from, '')), to = taskPlace(text(p.to, ''));
      return from && to && from !== to ? `A change to this task was taken back. It was ${from} and is now ${to}.`
        : to ? `A change to this task was taken back. It is ${to}.` : 'A change to this task was taken back.';
    },
  },
  restore_newer_work: { tech: () => 'undo refused: the row could not be written back, a newer row has taken its place', plain: () => 'This cannot be put back, because newer work has taken its place. Nothing was changed.' },
  restore_person_gone: { tech: () => 'undo refused: the row could not be written back, the person it names no longer exists', plain: () => 'This cannot be put back, because the person it names is not there any more. Nothing was changed.' },
  restore_team_gone: { tech: () => 'undo refused: the loop setting could not be written back, the preset it names no longer exists', plain: () => 'This cannot be put back, because the team it names is not there any more. Nothing was changed.' },
  restore_need_gone: { tech: () => 'undo refused: the row could not be written back, a row it references no longer exists', plain: () => 'This cannot be put back, because something it needs is not there any more. Nothing was changed.' },
  restore_circle: { tech: () => 'undo refused: the old dependencies would close a dependency cycle between tasks', plain: () => 'Putting back what this task waited for would make tasks wait for each other in a circle, so it was left as it is. Nothing was changed.' },
  refusal_project_gone: { tech: () => 'request refused: no project has this id', plain: () => 'This project is not in VibMngr any more. Choose another one. Nothing was changed.' },
  refusal_person_gone: { tech: () => 'request refused: no person has this id', plain: () => 'This person is not there any more. Nothing was changed.' },
  refusal_person_in_use: { tech: () => 'delete refused: the person is still referenced by tasks, rules or runs', plain: () => 'This person already has tasks, rules or past work, so they cannot be taken away. Nothing was changed.' },
  refusal_rule_gone: { tech: () => 'request refused: no rule has this id', plain: () => 'This rule is not there any more. Nothing was changed.' },
  refusal_machine_gone: { tech: () => 'request refused: no machine has this id', plain: () => 'This computer is not there any more. Nothing was changed.' },
  machine_name_empty: { tech: () => 'machine change refused: name is empty after trimming', plain: () => 'A computer needs a name. Type one and try again. Nothing was changed.' },
  machine_name_long: { tech: () => 'machine change refused: name is longer than 60 characters', plain: () => 'That name is too long. Use at most 60 letters. Nothing was changed.' },
  machine_slots_invalid: { tech: () => 'machine change refused: engineer_slots must be a whole number from 0 to 16', plain: () => 'Tasks at once must be a whole number from 0 to 16. Nothing was changed.' },
  machine_test_slots_invalid: { tech: () => 'machine change refused: test_slots must be a whole number from 0 to 16', plain: () => 'Test runs at once must be a whole number from 0 to 16. Nothing was changed.' },
  machine_change_empty: { tech: () => 'machine change refused: the body has none of name, engineer_slots, test_slots', plain: () => 'There was nothing to change. Send a new name or a number of tasks at once. Nothing was changed.' },
  undo_unknown_table: { tech: (p) => `undo refused: ${text(p.table, 'unknown')} is not registered as undoable`, plain: () => 'This kind of change cannot be undone, so nothing was changed.' },
  undo_needs_full: { tech: (p) => `undo refused: a change of ${text(p.table, 'unknown')} needs a full token`, plain: (p) => {
    const onThePlan = p.table === 'plan_item_state' ? 'drop something from the plan'
      : p.table === 'plan_item_edit' ? 'change what the plan says'
      : p.table === 'plan_item_adds' ? 'take this out of the plan or put it back'
      : undefined;
    return onThePlan
      ? `This token cannot undo that. Only you, or a "full" access token, can ${onThePlan}. Nothing was changed.`
      : 'This token cannot undo that. Changing which AI providers there are needs a token for "Everything", or you in the app. Nothing was changed.';
  } },
  // The Plan's routes refused a change. Nothing was changed in any of these.
  plan_no_goal: { tech: () => 'plan refused: the goal does not exist or is no longer open', plain: () => 'This goal is no longer on the plan. Nothing was changed.' },
  plan_no_idea: { tech: () => 'plan refused: the idea does not exist', plain: () => 'This idea is no longer there. Nothing was changed.' },
  plan_idea_done: { tech: () => "plan refused: the idea's state is not new (already shaping, shaped or dropped)", plain: () => 'This idea was already shaped or dropped, so nothing was changed.' },
  plan_not_queued: { tech: () => 'plan refused: the task is not in stage ready in the queue order, so it cannot be pinned to the top', plain: () => 'Only a task that is waiting in the queue can be moved to the top. Nothing was changed.' },
  plan_needs_project: { tech: () => 'plan refused: the idea has no project, none was sent, and more than one project exists', plain: () => 'Choose which project this idea is for, then press "Shape it" again. Nothing was changed.' },
  plan_no_projects: { tech: () => 'plan refused: the idea has no project, none was sent, and no project exists', plain: () => 'Add a project first, then press "Shape it" again. Nothing was changed.' },
  plan_goal_in_use: { tech: () => 'plan refused: tasks reference the goal, so it cannot be deleted', plain: () => 'Tasks already serve this goal, so it was left on the plan. Nothing was changed.' },
  plan_work_started: { tech: () => 'plan refused: the task made from the idea has dependencies, jobs or history, so undoing the shaping would lose work', plain: () => 'Work has already started on this idea, so it was left as it is. Nothing was changed.' },
  plan_goal_no_title: { tech: () => 'goal refused: the title is empty', plain: () => 'Write what the goal is. Nothing was changed.' },
  plan_goal_title_long: { tech: (p) => `goal refused: the title is longer than ${count(p.limit) ?? 200} characters`, plain: (p) => `A goal can be at most ${count(p.limit) ?? 200} characters. Make it shorter. Nothing was changed.` },
  plan_bad_direction: { tech: () => 'goal move refused: "dir" was neither up nor down', plain: () => 'Choose whether the goal goes up or down. Nothing was changed.' },
  undo_task_was_made: { tech: () => 'undo refused: the line has no earlier row because the change made the task, and undoing would delete it', plain: () => 'This task was made by that change, so taking the change back would remove the task and everything it holds. It was left as it is. Nothing was changed.' },
  // The runner's join route and its token and events refusals.
  runner_join_needs_https: { tech: () => 'join refused: plain http from outside the home network would send the machine token in the clear', plain: () => 'A machine can only join over HTTPS when it is not on your home network. Use the https:// address of VibMngr.' },
  runner_join_too_many: { tech: (p) => `join refused: this address is locked out after too many wrong join codes${count(p.minutes) === undefined ? '' : `; retry in ${Math.ceil(count(p.minutes)!)} min`} (429)`, plain: (p) => `Too many wrong join codes came from this address. Try again in ${count(p.minutes) === undefined ? 'a few minutes' : `${Math.ceil(count(p.minutes)!)} minute(s)`}.` },
  runner_join_wrong_code: { tech: () => `join refused: the join code is unknown, already spent, or older than ${JOIN_CODE_MINUTES} minutes (401); the failure counts toward the lockout`, plain: () => `This join code is not valid. It may have been used already, or it is older than ${JOIN_CODE_MINUTES} minutes. Make a new one with "Add a machine".` },
  runner_token_no_machine: { tech: () => 'runner request refused: the bearer token is not bound to a machine (403)', plain: () => 'This token does not belong to a machine.' },
  runner_events_bad_list: { tech: () => 'events refused: "events" was not an array or held more than 500 entries (400)', plain: () => 'Send "events" as a list of at most 500.' },
  runner_join_bad_body: { tech: (p) => `join refused: the request body could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => 'The request to add this machine could not be read. Nothing was changed.' },
  runner_hello_bad_body: { tech: (p) => `hello refused: the request body could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => 'The machine\'s report about itself could not be read. Nothing was changed.' },
  runner_heartbeat_bad_body: { tech: (p) => `heartbeat refused: the request body could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => 'The machine\'s sign of life could not be read. Nothing was changed.' },
  runner_claim_bad_body: { tech: (p) => `claim refused: the request body could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => 'The machine\'s request for work could not be read. Nothing was changed.' },
  runner_worktrees_bad_body: { tech: (p) => `worktree question refused: the request body could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => 'The machine\'s list of kept work could not be read. Nothing was changed.' },
  // The Needs you routes refused a change. Nothing was changed in any of these.
  runner_job_not_yours: { tech: () => 'runner request refused: no job with this id is leased to this machine', plain: () => "This job is not one of this machine's jobs. It may have been handed back." },
  runner_job_not_handed: { tech: () => 'finish refused: the job is still queued and was never leased', plain: () => 'This job was never handed to the machine, so it cannot be finished.' },
  runner_result_bad: { tech: (p) => `finish refused: the result could not be read (400): ${text(p.problem, 'no detail')}`, plain: () => "The machine's result could not be read. Nothing was changed." },
  runner_event_bad: { tech: (p) => `events refused: an event could not be read (400), none were stored: ${text(p.problem, 'no detail')}`, plain: () => "One of the machine's events could not be read. Nothing was stored." },
  runner_job_task_gone: { tech: () => 'claim refused: the job names a task or attempt row that no longer exists (404)', plain: () => 'That job belongs to a task or attempt that is not there any more.' },
  runner_error_not_text: { tech: () => 'finish refused: the error field is not a string', plain: () => 'The error must be text.' },
  runner_log_no_place: { tech: () => 'log refused: the server has no data directory for job logs', plain: () => 'VibMngr was started without a place for job logs, so this log was not kept.' },
  job_log_no_job: { tech: () => 'job log refused: no job has this id, so no log can be read (404)', plain: () => 'That log is not there any more. Go back to the card and open it again to see the latest.' },
  runner_log_bad_offset: { tech: () => 'log refused: the offset is not a non-negative integer', plain: () => 'The offset must be a whole number of bytes, 0 or more.' },
  runner_log_too_big: { tech: () => 'log refused: the body is over the 1 MB chunk limit', plain: () => 'This piece of log is too big. Send it in pieces of at most 1 MB.' },
  runner_log_gap: { tech: () => 'log refused: the offset is past the end of the stored log (409 carries size)', plain: () => 'The log on the server is shorter than that. Send the missing part first.' },
  runner_log_full: { tech: () => 'log refused: appending would pass the 20 MB per-job log limit (413 carries size)', plain: () => "This job's log is full, so nothing more was kept." },
  question_not_there: { tech: () => 'question refused: no question has this id', plain: () => 'That question is not there any more, so nothing was changed. Reload the page to see what needs you.' },
  question_already_answered: { tech: () => "question refused: the question's state is answered, not open", plain: () => 'This question was already answered, so nothing was changed.' },
  question_already_dismissed: { tech: () => "question refused: the question's state is dismissed, not open", plain: () => 'This question was already dismissed, so nothing was changed.' },
  question_no_choice: { tech: () => 'question refused: the answer body has no choice, or the choice is not a non-empty string', plain: () => 'No answer was sent, so nothing was changed. Use one of the buttons on the question.' },
  question_wrong_choice: { tech: () => "question refused: the choice matches no label in the question's choices", plain: () => 'That is not one of the answers to this question, so nothing was changed. Use one of the buttons on the question.' },
  prefs_bad_body: { tech: () => 'prefs refused: the body is not a JSON object', plain: () => PREFS_HELP },
  prefs_unknown_key: { tech: (p) => `prefs refused: unknown key "${prefKey(p)}"`, plain: (p) => `"${prefKey(p)}" is not a preference VibMngr keeps. ${PREFS_HELP}` },
  prefs_bad_mode: { tech: () => 'prefs refused: mode is not one of simple, advanced', plain: () => 'The mode must be "simple" or "advanced". Nothing was changed.' },
  prefs_bad_setup: { tech: () => 'prefs refused: setup is not one of guided, all', plain: () => 'The setup view must be "guided" or "all". Nothing was changed.' },
  question_holds_task: { tech: () => "question refused: dismiss on a question whose task is in stage held and whose choices include retry, drop or approve", plain: () => 'A task is on hold until you answer this, so it cannot be dismissed. Nothing was changed. Choose one of the answers instead.' },
  // The token routes and a body that is not a JSON object.
  token_text_needed: { tech: () => 'token refused: "name" or "scope" was present but not a string (400)', plain: () => 'Write the token name and power level as text, then send them again.' },
  token_level_low: {
    tech: (p) => `token refused: its level is ${text(p.scope, 'unknown')}, this call needs ${text(p.need, 'a higher one')} (403)`,
    plain: (p) => {
      const has = tokenLevelTitle(p.scope);
      const need = tokenLevelTitle(p.need);
      return `This token cannot do that.${has && need ? ` It is for "${has}", and this needs "${need}".` : ''} Make another token on the Account page, or do it in the app yourself. Nothing was changed.`;
    },
  },
  token_machine_only: { tech: () => "token refused: a machine's token was used outside the machine addresses (403)", plain: () => "This token belongs to a machine, so it can only be used for the machine's own jobs. Nothing was changed." },
  token_not_machine: { tech: () => "token refused: a person's token was used on a machine address (403)", plain: () => "This token cannot do that. This address is for machines that run jobs, and only a machine's own token can use it. Nothing was changed." },
  token_bad_scope: { tech: (p) => `token refused: "scope" was not one of ${text(p.levels, 'the person levels')} (400); a machine token is made by the join flow`, plain: (p) => `Unknown token power level. Use one of: ${text(p.levels, 'read, operate, full')}. A machine's token is made by adding a machine.` },
  token_revoke_self: { tech: () => 'token revoke refused: a token cannot revoke the token making the request (409)', plain: () => 'This is the token making this request, so it cannot revoke itself. Revoke it in the app.' },
  json_not_object: { tech: () => 'request refused: the body was not valid JSON, or was JSON but not an object (400)', plain: () => 'The request was not valid JSON. Send a JSON object.' },
  // Safety copies: the copy made on request (server/app.ts, server/backup.ts) and the daily one (server/daily-copies.ts).
  backup_no_place: { tech: () => 'safety copy refused: the server was started with no copy folder given, so there is nowhere to write a copy (503)', plain: () => 'VibMngr was started without a place for safety copies, so no copy was made. Ask whoever set up VibMngr to start it the usual way.' },
  backup_not_copied: { tech: () => 'safety copy failed: the copy could not be written to the manual-copies folder; the unfinished file was removed and the cause is in the server log (500)', plain: () => 'VibMngr could not make a safety copy of its data. Ask whoever set up VibMngr to check the free disk space on the server, then try again.' },
  backup_daily_failed: { tech: () => 'daily safety copy failed: the copy could not be written to the daily-copies folder; the unfinished file was removed, no earlier copy was deleted, and the cause is in the server log', plain: () => "Today's safety copy could not be made, so the copies from earlier days were kept. The disk may be full: ask whoever set up VibMngr to free some space." },
  // ---------- sample data (server/routes/sample.ts); tech: n (projects), count (tasks).  plain: the same numbers ----------
  sample_present: { tech: () => 'fill refused: the sample_data marker is already there (409)', plain: () => 'Sample data is already there, so nothing was added.' },
  sample_owner_only: { tech: () => 'sample data refused: the token is not a full token (403)', plain: () => 'Only you, or an access token for "Everything", can add or remove sample data. Nothing was changed.' },
  sample_filled: {
    tech: (p) => `sample data added: ${count(p.n) ?? '?'} projects, ${count(p.count) ?? '?'} tasks`,
    plain: (p) => (count(p.n) === undefined || count(p.count) === undefined ? 'Sample data was added.' : `Sample data was added: ${count(p.n)} projects and ${count(p.count)} tasks.`),
  },
  // ---------- task detail and "Assigned to" refusals (server/routes/tasks.ts, task-assign.ts) ----------
  // tech: none.  plain: none.
  refusal_task_gone: { tech: () => 'task refused: no task has that id', plain: () => 'That task is not there any more. Go back to Now and pick another one.' },
  assign_task_ended: { tech: () => 'assign refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so nobody can be given it. Nothing was changed.' },
  assign_person_elsewhere: { tech: () => "assign refused: the person is not working on the task's project", plain: () => "That person does not work on this task's project. Choose someone from this project. Nothing was changed." },
  assign_no_choice: { tech: () => 'assign refused: to is missing, empty, or names no person', plain: () => 'Choose who has this task: the lead, you, or a person from its project. Nothing was changed.' },
  // ---------- the owner's Stop on a task (server/routes/task-stop.ts); a task that is not there is refusal_task_gone ----------
  stop_task_ended: { tech: () => 'stop refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so there is nothing to stop. Nothing was changed.' },
  stop_task_held: { tech: () => 'stop refused: the task is already held', plain: () => 'This task is already on hold, so there is nothing to stop. Nothing was changed.' },
  stop_task_shaping: { tech: () => 'stop refused: the task is in triage, nothing runs on it', plain: () => 'This task is still being shaped, so nothing is running on it. Change it or drop it instead. Nothing was changed.' },
  stop_task_merging: { tech: () => 'stop refused: the task stage is merging and its merge job is leased, so a push to the main line may be under way', plain: () => 'This task is being added to the project right now, so it cannot be stopped. It will be finished in a moment. Nothing was changed.' },
  // ---------- the owner's Start on a stopped task (server/routes/task-start.ts); a task that is not there is refusal_task_gone ----------
  start_task_not_stopped: { tech: () => "start refused: the task is not held for the owner's stop (it is not held, or it is held for a question)", plain: () => 'This task was not stopped by you, so there is nothing to start. If it is waiting for your answer, answer it instead. Nothing was changed.' },
  // ---------- "Give a hint" (server/routes/task-hint.ts) ----------
  hint_no_text: { tech: () => 'hint refused: text is missing, not text, or empty after trimming', plain: () => 'Write the hint first. Nothing was changed.' },
  hint_too_long: { tech: () => 'hint refused: text is longer than 1000 characters', plain: () => 'That hint is too long. Keep it under 1000 characters. Nothing was changed.' },
  hint_task_ended: { tech: () => 'hint refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so a hint would never be read. Nothing was changed.' },
  hint_saved: { tech: () => 'hint saved on the task; read by the next attempt, not by one already running', plain: () => 'Hint saved. The next attempt at this task will read it. An attempt already at work does not see it.' },
  hint_same: { tech: () => 'hint unchanged: the task already holds this text', plain: () => 'This hint is already saved. The next attempt at this task will read it.' },
  // The line in a task's story when a build is sent the owner's hint (server/engine/apply.ts). tech: n.  plain: n (the attempt number).
  hint_read: {
    tech: (p) => `hint read: sent to the build of ${attempt(p.n).toLowerCase()} in the job payload`,
    plain: (p) => `Your hint was read before ${count(p.n) === undefined ? 'this attempt' : `attempt ${count(p.n)}`} started.`,
  },
  // The line in a task's story when a build started with the unfinished work of a cut-off attempt (server/engine/apply.ts). tech: n.  plain: none.
  work_resumed: {
    tech: (p) => `${attempt(p.n)} went on from the unfinished work kept from the attempt before it, on top of the main line`,
    plain: () => 'It goes on from where the last try was cut off.',
  },
  // ---------- feedback and idea refusals (server/routes/feedback.ts) ----------
  // tech: none.  plain: max for the two limits.
  feedback_no_idea: { tech: () => 'idea refused: text is missing or empty', plain: () => 'Write what should be built or fixed, then press "Add" again. Nothing was saved.' },
  feedback_idea_too_long: { tech: (p) => `idea refused: text is longer than ${count(p.max) ?? 4000} characters`, plain: (p) => `This idea is too long. Keep it under ${count(p.max) ?? 4000} characters, or send it as several ideas. Nothing was saved.` },
  feedback_project_gone: { tech: () => 'idea refused: the named project is not in the database', plain: () => 'This project is not in VibMngr any more. Choose another one. Nothing was saved.' },
  feedback_no_verdict: { tech: () => 'feedback refused: verdict is not good or bad', plain: () => 'Choose Good or Bad, then press "Send" again. Nothing was saved.' },
  feedback_no_about: { tech: () => 'feedback refused: about.kind is not last, task or screen', plain: () => 'Choose what your feedback is about, then press "Send" again. Nothing was saved.' },
  feedback_no_task: { tech: () => 'feedback refused: about.id names no task', plain: () => 'That task is not there any more. Choose another one. Nothing was saved.' },
  feedback_no_task_picked: { tech: () => 'feedback refused: about.kind is task and about.id is missing', plain: () => 'No task was picked. Pick one, or choose something else under "About", then press "Send" again. Nothing was saved.' },
  feedback_no_pick: { tech: () => 'feedback refused: about.kind is screen and about.name is missing or empty', plain: () => 'Pick what you mean on the screen, then press "Send" again. Nothing was saved.' },
  feedback_name_too_long: { tech: () => 'feedback refused: about.name is longer than 200 characters', plain: () => 'What you picked has too long a name to save. Pick something smaller on the screen. Nothing was saved.' },
  feedback_note_not_text: { tech: () => 'feedback refused: note is not a string', plain: () => 'What you wrote under "Say more" could not be read. Type it again. Nothing was saved.' },
  feedback_note_too_long: { tech: (p) => `feedback refused: note is longer than ${count(p.max) ?? 1000} characters`, plain: (p) => `What you wrote under "Say more" is too long. Keep it under ${count(p.max) ?? 1000} characters. Nothing was saved.` },
  feedback_saved_good: { tech: () => 'feedback stored; a lesson was made from it (verdict good)', plain: () => 'Saved as a lesson: the team keeps doing this.' },
  feedback_saved_bad: { tech: () => 'feedback stored (verdict bad, outcome task); an idea was made from it and shaped into a task in triage', plain: () => 'Saved. The product manager turns it into a task or a rule, and tells you which.' },
  feedback_saved_bad_no_project: { tech: () => 'feedback stored (verdict bad, outcome null); it names no project, so an idea with no project was made from it (state new)', plain: () => 'Saved as an idea on Plan. Choose a project for it there and press "Shape it".' },
  idea_saved_shaping: { tech: (p) => `idea ${String(p.id ?? '')} saved and shaping as ${String(p.taskId ?? '')} (triage)`, plain: () => 'Saved. The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.' },
  idea_saved_no_project: { tech: (p) => `idea ${String(p.id ?? '')} saved with no project (state new)`, plain: () => 'Saved. It has no project yet: choose one on Plan, under Ideas, and press "Shape it".' },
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
  insights_bad_since: { tech: () => 'insights refused: since is not a whole number of milliseconds, or is later than now', plain: () => 'VibMngr could not tell where to start counting. Choose a start again. If a program asked, it must send the start as a whole number of milliseconds, not later than now.' },
  insights_project_gone: { tech: () => 'insights refused: the project query matches no project id or key', plain: () => 'This project is not in VibMngr any more. Choose another one.' },
  insights_bad_zone: { tech: () => 'insights refused: tz is not a time zone name that Intl.DateTimeFormat accepts', plain: () => 'VibMngr does not know that time zone, so it cannot tell where each day starts. Choose a time zone from the list.' },
  now_bad_since: { tech: () => 'now refused: since is not a whole number of milliseconds within the valid date range', plain: () => 'VibMngr could not tell when your day began, so it cannot say what was merged today. Reload the page. If a program asked, it must send the start of the day as a whole number of milliseconds.' },
  rule_no_wording: { tech: () => 'rule refused: labelTech or labelPlain is missing or empty', plain: () => 'Write the rule in both ways: a short technical line and a plain sentence. Nothing was changed.' },
  rule_person_elsewhere: { tech: () => 'rule refused: personId or thenPersonId names a person who is not in this project', plain: () => 'That person does not work on this project. Choose someone from this project. Nothing was changed.' },
  rule_bad_match: { tech: () => 'rule refused: match is not an object, or holds a key or value other than area, kind, failedMin, size or words', plain: () => 'The "match" must be an object that may hold area, kind, failedMin, size and words. Nothing was changed.' },
  rule_no_person: { tech: () => 'rule refused: personId is missing or empty', plain: () => 'Choose who gets the task. Nothing was changed.' },
  rule_bad_tier: { tech: () => 'rule refused: tier is not small, standard or strong', plain: () => 'The model level must be small, standard or strong. Nothing was changed.' },
  rule_bad_place: { tech: (p) => `rule move refused: to is not an integer from 1 to ${count(p.n) ?? 0}`, plain: (p) => `Send "to" as a place in the list, from 1 to ${count(p.n) ?? 0}. Nothing was changed.` },
  rule_added: { tech: (p) => `rule ${String(p.id ?? '')} added at ${count(p.n) ?? 0}`, plain: () => 'Rule added at the end of the list.' },
  rule_same: { tech: (p) => `rule ${String(p.id ?? '')} already looks like that`, plain: () => 'The rule already looks like that.' },
  rule_changed: { tech: (p) => `rule ${String(p.id ?? '')} changed`, plain: () => 'Rule changed.' },
  rule_at_place: { tech: (p) => `rule ${String(p.id ?? '')} is already at ${count(p.place) ?? 0}`, plain: () => 'This rule is already there.' },
  rule_moved: { tech: (p) => `rule ${String(p.id ?? '')} moved to ${count(p.place) ?? 0}`, plain: (p) => `Rule moved to place ${count(p.place) ?? 0}.` },
  rule_removed: { tech: (p) => `rule ${String(p.id ?? '')} removed`, plain: () => 'Rule removed.' },
  preset_name_taken: { tech: (p) => `preset refused: a preset is already called "${String(p.name ?? '')}" (letter case ignored)`, plain: () => 'There is already a preset with this name. Choose another name. Nothing was changed.' },
  preset_nobody: { tech: () => 'preset refused: the project has no working person made from a ready-made job', plain: () => 'There is nobody to save. A preset needs at least one working person with a ready-made job. Nothing was changed.' },
  preset_unknown_field: { tech: () => 'preset refused: the body holds a key other than name and line', plain: () => 'Only a name and a short line can be sent. Nothing was changed.' },
  preset_gone: { tech: () => 'request refused: no preset has this id', plain: () => 'This preset is not there any more. Nothing was changed.' },
  preset_builtin: { tech: () => 'preset removal refused: it is a built-in one', plain: () => 'This team comes with VibMngr, so it cannot be removed. Nothing was changed.' },
  preset_in_use: { tech: (p) => `preset removal refused: a loop uses it (${text(p.projects, 'project not named')})`, plain: (p) => `This preset is in use by ${text(p.projects, 'a project')}. Choose another preset there first. Nothing was changed.` },
  preset_saved: { tech: (p) => `preset ${String(p.id ?? '')} saved; left out: ${text(p.left, 'nobody')}`, plain: (p) => `Preset saved. It keeps who is in the team and how many.${text(p.left, '') ? ` Left out, because their job is your own: ${text(p.left, '')}.` : ''}` },
  preset_removed: { tech: (p) => `preset ${String(p.id ?? '')} removed`, plain: () => 'Preset removed.' },
  area_no_name: { tech: () => 'area refused: name is missing, longer than 60 characters, or on more than one line', plain: () => 'Give the area a short name, on one line, of up to 60 letters. Nothing was changed.' },
  area_bad_paths: { tech: () => 'area refused: globs is not a list of 1 to 20 safe paths inside the repository', plain: () => 'List one to twenty files or folders inside the project, with no more than twenty in all. Nothing was changed.' },
  refusal_area_gone: { tech: () => 'request refused: no sensitive area has this id', plain: () => 'This area is not there any more. Nothing was changed.' },
  approvals_bad_kinds: { tech: () => 'approvals refused: approvals is not a list of every_change, high_risk, sensitive_area', plain: () => 'Choose from: every change, high-risk changes, changes in a sensitive area. Nothing was changed.' },
  checks_bad: { tech: () => 'checks refused: static and full must be lists of up to 20 {cmd, expect}, timeout_s a whole number from 30 to 21600', plain: () => 'Give each check a command on one line and what it should show: that it ends without an error, or a text its output contains. Up to 20 in each list. Nothing was changed.' },
  install_bad: { tech: () => 'install command refused: it must be text on one line of at most 300 characters', plain: () => 'Write how the packages are installed on one line, with at most 300 characters. Nothing was changed.' },
  area_added: { tech: (p) => `area ${String(p.id ?? '')} added`, plain: () => 'Area added. It now gets extra care.' },
  area_same: { tech: (p) => `area ${String(p.id ?? '')} already has that name`, plain: () => 'There is already an area with this name.' },
  area_removed: { tech: (p) => `area ${String(p.id ?? '')} removed`, plain: () => 'Area removed. It no longer gets extra care.' },
  goal_added: { tech: (p) => `goal ${String(p.id ?? '')} added`, plain: () => 'Goal added.' },
  goal_same_name: { tech: (p) => `goal ${String(p.id ?? '')} already has that title`, plain: () => 'The goal already has that name.' },
  goal_renamed: { tech: (p) => `goal ${String(p.id ?? '')} renamed`, plain: () => 'Goal renamed.' },
  goal_finished: { tech: (p) => `goal ${String(p.id ?? '')} marked done`, plain: () => 'Goal marked done.' },
  goal_dropped: { tech: (p) => `goal ${String(p.id ?? '')} dropped`, plain: () => 'Goal dropped.' },
  goal_reopened: { tech: (p) => `goal ${String(p.id ?? '')} opened again`, plain: () => 'Goal opened again.' },
  goal_at_end: { tech: (p) => `goal ${String(p.id ?? '')} is already ${String(p.end ?? '')}`, plain: (p) => `This goal is already ${String(p.end ?? '')}.` },
  goal_moved: { tech: (p) => `goal ${String(p.id ?? '')} moved ${String(p.dir ?? '')}`, plain: (p) => `Goal moved ${String(p.dir ?? '')}.` },
  task_already_top: { tech: (p) => `${String(p.id ?? '')} already has the highest queue_pin`, plain: () => 'You already moved this one ahead. Repairs, Critical tasks, your goals and priority still come first.' },
  task_top: { tech: (p) => `${String(p.id ?? '')} queue_pin ${count(p.pin) ?? 0}: now first`, plain: () => 'It is now first in the queue.' },
  task_top_of_group: { tech: (p) => `${String(p.id ?? '')} queue_pin ${count(p.pin) ?? 0}: place ${count(p.place) ?? 0}, behind repair, critical, goal rank or priority`, plain: (p) => `It is now number ${count(p.place) ?? 0} in the queue. Repairs, Critical tasks, your goals and priority still come first.` },
  idea_shaping: { tech: (p) => `idea ${String(p.id ?? '')} shaping as ${String(p.taskId ?? '')} (triage)`, plain: () => 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.' },
  // The same while nobody can shape it: the project's loop is not running. The loop's own reason follows as a second sentence.
  idea_saved_waiting: { tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): the loop is not running`, plain: () => 'Saved. The product manager shapes it once this project\'s loop is running.' },
  idea_shape_waiting: { tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): the loop is not running`, plain: () => 'The product manager shapes it once this project\'s loop is running.' },
  // The loop runs but the project's computer is asleep. tech: id, taskId, since.  plain: machineName, since.
  idea_saved_away: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): machine asleep${since(p.since)}${p.paused ? '; the loop is paused' : ''}`,
    plain: (p) => `Saved. ${ideaAway(p)}`,
  },
  idea_shape_away: {
    tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): machine asleep${since(p.since)}${p.paused ? '; the loop is paused' : ''}`,
    plain: (p) => ideaAway(p),
  },
  // The loop is paused: the idea is shaped all the same, and its task waits for the loop.
  idea_saved_paused: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and shaping as ${String(p.taskId ?? '')} (triage): the loop is paused, so nothing is built`,
    plain: () => `Saved. The product manager is shaping it. ${IDEA_BUILT_LATER}`,
  },
  idea_shape_paused: {
    tech: (p) => `idea ${String(p.id ?? '')} shaping as ${String(p.taskId ?? '')} (triage): the loop is paused, so nothing is built`,
    plain: () => `The product manager is shaping it. ${IDEA_BUILT_LATER}`,
  },
  // The loop is paused and the day's shaping runs are used up, or older ideas will take the rest. tech and plain: max.
  idea_saved_tomorrow: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): the loop is paused and the limit of ${count(p.max) ?? 'its'} shaping runs in 24 hours is reached`,
    plain: (p) => `Saved. ${ideaTomorrow(p)}`,
  },
  idea_shape_tomorrow: {
    tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): the loop is paused and the limit of ${count(p.max) ?? 'its'} shaping runs in 24 hours is reached`,
    plain: (p) => ideaTomorrow(p),
  },
  idea_dropped: { tech: (p) => `idea ${String(p.id ?? '')} dropped`, plain: () => 'Idea dropped.' },
  // ---------- the items of a project's plan (server/routes/plan-items.ts) ----------
  plan_item_gone: { tech: () => 'plan item refused: no plan item has this id', plain: () => 'This is not in the plan any more. Nothing was changed.' },
  plan_item_no_text: { tech: () => 'plan item refused: the text is missing or empty', plain: () => 'Write what it should say. Nothing was changed.' },
  plan_item_text_long: { tech: (p) => `plan item refused: the text is longer than ${count(p.limit) ?? 300} characters`, plain: (p) => `One line in the plan can be at most ${count(p.limit) ?? 300} characters. Make it shorter. Nothing was changed.` },
  plan_item_bad_kind: { tech: () => 'plan item refused: "kind" is not part, promise or not_included', plain: () => 'Choose whether this is something the app has, a promise, or something not included. Nothing was changed.' },
  plan_item_bad_slice: { tech: () => 'plan item refused: "slice" must be a whole number from 1; a part needs one, not_included takes none', plain: () => 'Something the app has needs its slice, as a whole number from 1. A promise may have one, and something not included has none. Nothing was changed.' },
  plan_items_full: { tech: (p) => `plan item refused: the project would hold more than ${count(p.limit) ?? 200} open items`, plain: (p) => `A project's plan holds at most ${count(p.limit) ?? 200} open items, and this would go over that. Drop some first. Nothing was changed.` },
  plan_item_bad_direction: { tech: () => 'plan item move refused: "dir" was neither up nor down', plain: () => 'Choose whether this goes up or down. Nothing was changed.' },
  plan_item_is_dropped: { tech: () => 'plan item move refused: the item is dropped', plain: () => 'This was dropped from the plan. Open it again before you move it. Nothing was changed.' },
  plan_item_drop_owner_only: { tech: () => 'plan item drop refused: needs a login or a full token (403)', plain: () => 'Only you, or a full access token, can drop something from the plan. Nothing was changed.' },
  plan_item_text_owner_only: { tech: () => 'plan item text change refused: needs a login or a full token (403)', plain: () => 'Only you, or a full access token, can change what the plan says. Nothing was changed.' },
  plan_item_added: { tech: (p) => `plan item ${String(p.id ?? '')} added`, plain: () => 'Added to the plan.' },
  plan_item_changed: { tech: (p) => `plan item ${String(p.id ?? '')} changed`, plain: () => 'The plan is changed.' },
  plan_item_same: { tech: (p) => `plan item ${String(p.id ?? '')} already has that text and slice`, plain: () => 'It already reads like that.' },
  plan_item_moved: { tech: (p) => `plan item ${String(p.id ?? '')} moved ${String(p.dir ?? '')}`, plain: (p) => `Moved ${p.dir === 'down' ? 'down' : 'up'}.` },
  plan_item_at_end: { tech: (p) => `plan item ${String(p.id ?? '')} is already ${String(p.end ?? '')} in its group`, plain: (p) => `This is already the ${p.end === 'last' ? 'last' : 'first'} one.` },
  plan_item_dropped: { tech: (p) => `plan item ${String(p.id ?? '')} dropped`, plain: () => 'Dropped from the plan.' },
  plan_item_already_dropped: { tech: (p) => `plan item ${String(p.id ?? '')} is already dropped`, plain: () => 'This was already dropped.' },
  plan_item_opened: { tech: (p) => `plan item ${String(p.id ?? '')} opened again`, plain: () => 'Back in the plan.' },
  plan_item_already_open: { tech: (p) => `plan item ${String(p.id ?? '')} is already open`, plain: () => 'This is already open.' },
  ask_bad_question: { tech: () => 'ask refused: q is not waiting, merged or failed', plain: () => 'VibMngr can answer three questions so far: why tasks are waiting, what merged today and what failed today. Nothing was changed.' },
  loop_finish_hidden: { tech: () => 'loop settings refused: finish_by sent while goal is not fast', plain: () => 'A finish date only applies when the loop goes fast. Nothing was changed.' },
  loop_share_hidden: { tech: () => 'loop settings refused: week_share sent while goal is not steady', plain: () => 'A share of the week only applies when the loop goes steady. Nothing was changed.' },
  project_has_work: { tech: () => 'project refused: it holds goals, ideas, tasks, people or sensitive areas, or its rows cannot be removed', plain: () => 'This project already has goals, ideas or tasks, so it was kept. Nothing was changed.' },
  project_has_loop: { tech: () => 'project refused: it has a loop the owner added or changed', plain: () => 'You added or changed a loop in this project, so it was kept. Nothing was changed.' },
  project_needs_repo: { tech: () => 'project finish refused: repo_url is empty', plain: () => 'Say where the code is before you finish: add the web address of the repository, or the folder on the machine. Nothing was changed.' },
  project_needs_name: { tech: () => 'project finish refused: name is empty or still the draft name', plain: () => 'Give the project a name before you finish. Nothing was changed.' },
  project_move_busy: { tech: () => 'project change refused: machine_id, repo_url or main_branch while an attempt is open', plain: () => 'A task of this project is being worked on, or waits for your OK. Stop the loop on Loops, let the started tasks finish and answer any question, then change this. Nothing was changed.' },
  project_move_testing: { tech: () => 'project change refused: machine_id, repo_url or main_branch while a batch, bisect or deploy job is leased', plain: () => 'The tests of this project are running, or it is being deployed. Wait until that is done, then change this. Nothing was changed.' },
  project_key_taken: { tech: () => 'project undo refused: another project holds the key of the row to write back', plain: () => 'Another project now uses the short name that this one had, so this cannot be undone. Nothing was changed.' },
  project_sample_machine: { tech: () => 'project change refused: machine_id is a sample machine and the project is not a sample project', plain: () => 'This is a sample machine. It only does made-up work, so your project cannot run on it. Choose a computer of your own, or add one on Loops. Nothing was changed.' },
  // ---------- how a bisect of a red main line ends (runner/bisect.ts) ----------
  // tech: detail.  plain: none.
  no_green: { tech: (p) => text(p.detail, 'no_green'), plain: () => 'There is no earlier point where all tests passed, so the change that broke them cannot be found automatically. Nothing was taken back out.' },
  moved_by_hand: { tech: (p) => text(p.detail, 'moved_by_hand'), plain: () => 'The main line was changed outside the team since the tests last passed, so the change that broke them cannot be found safely. Nothing was taken back out.' },
  flaky: { tech: (p) => text(p.detail, 'flaky'), plain: () => 'The tests failed and then passed on the same work, so they are not reliable. No task is blamed and nothing was taken back out.' },
  could_not_run: { tech: (p) => text(p.detail, 'could_not_run'), plain: () => 'The tests could not be run, so no task is blamed and nothing was taken back out.' },
  outside_code: { tech: (p) => text(p.detail, 'outside_code'), plain: () => 'The tests now fail even on work that passed before, so the cause is outside the project\'s code, such as a tool or the computer. Nothing was taken back out.' },
  several_suspects: { tech: (p) => text(p.detail, 'several_suspects'), plain: () => 'More than one task could have broken the tests, so none was taken back out by guesswork.' },
  not_a_task: { tech: (p) => text(p.detail, 'not_a_task'), plain: () => 'The tests broke with a change to the main line that no task made. Nothing was taken back out.' },
  culprit_found: { tech: (p) => text(p.detail, 'culprit_found'), plain: () => 'Found the task whose change broke the tests.' },
  reverted: { tech: (p) => text(p.detail, 'reverted'), plain: () => 'The change that broke the tests was taken back out of the main line. Its task needs to be done again.' },
  revert_conflict: { tech: (p) => text(p.detail, 'revert_conflict'), plain: () => 'The change that broke the tests could not be taken back out cleanly, because later work builds on it. The main line was left as it is and needs a repair.' },
  already_gone: { tech: (p) => text(p.detail, 'already_gone'), plain: () => 'The change that broke the tests is no longer on the main line, so there was nothing to take back out.' },
  main_rewritten: { tech: (p) => text(p.detail, 'main_rewritten'), plain: () => 'The main line was rewritten while the tests were being checked, so nothing was taken back out.' },
  push_failed: { tech: (p) => text(p.detail, 'push_failed'), plain: () => 'The change that broke the tests could not be taken back out, because the main line did not accept the update. It is still there.' },
  error: { tech: (p) => text(p.detail, 'error'), plain: () => 'Something on the computer went wrong while looking for the change that broke the tests. Nothing was taken back out.' },
  bisect_given_up: { tech: () => 'red main line: the bisect of this commit was lost or failed 3 times, no more jobs are made', plain: () => 'The main line is red. VibMngr tried three times to find the change that broke it and could not, so it has stopped trying. You can look at the machine that runs the work.' },
  bisect_no_command: { tech: () => 'red main line: the red run names no failing command and the project has no whole-suite commands, so no bisect job is made', plain: () => 'The main line is red, but VibMngr does not know which tests to run to find the change that broke it, so it is not looking. Add the whole-suite checks in the project\'s settings.' },
  // The stuck detector's two verdicts (shared/stuck.ts). Neither is a wait: the task is not moving and will not move by itself.
  // tech: times, fail (a failure code).  plain: times.
  stuck_same_failure: {
    tech: (p) => `stuck: same failure ${text(p.fail, 'unknown')} ${count(p.times) === undefined ? 'several' : Math.floor(count(p.times)!)} times in a row`,
    plain: (p) => `Stuck: it failed the same way ${count(p.times) === undefined ? 'several' : Math.floor(count(p.times)!)} times in a row.`,
  },
  // tech: stage, hours.  plain: stage (by the Now board's column names), hours (whole, floored).
  stuck_long_stage: {
    tech: (p) => `stuck: ${count(p.hours) === undefined ? 'many' : Math.max(0, Math.floor(count(p.hours)!))} h in ${text(p.stage, 'unknown stage')}`,
    plain: (p) => `Stuck: it has been in ${stuckStagePlain(text(p.stage, ''))} for ${count(p.hours) === undefined ? 'hours' : plural(Math.max(0, Math.floor(count(p.hours)!)), 'hour', 'hours')}.`,
  },
  // ---------- start talk refusals (server/engine/roles/start.ts) ----------
  // tech: none.  plain: none. Nothing the model wrote is ever put in.
  start_unreadable: { tech: () => 'start talk answer refused: not an object with exactly the asked questions or summary', plain: () => 'The answer about your idea could not be read.' },
  start_questions: { tech: () => 'start talk answer refused: questions are missing, more than 3, or not one line each', plain: () => 'The questions about your idea were missing, too many or badly written, so they were not used.' },
  start_summary: { tech: () => 'start talk answer refused: the summary is missing or incomplete', plain: () => 'The summary of your idea was missing or incomplete, so it was not used.' },
  start_repeated: { tech: () => 'start talk answer refused: every question was already answered', plain: () => 'The questions were ones you had already answered, so they were not used.' },
  // ---------- example screens refused (server/engine/roles/looks.ts) ----------
  // tech: none.  plain: none. Nothing the model wrote is ever put in.
  looks_unreadable: { tech: () => 'looks answer refused: not three complete example screens, or a screen holds something that is not allowed', plain: () => 'The example screens that came back could not be used. Try again.' },
  // ---------- example screens that did not come (server/engine/looks-job.ts) ----------
  // tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain.
  looks_failed: { tech: (p) => `looks failed: ${text(p.detail, 'no detail given')}`, plain: () => 'Something went wrong, so no example screens were drawn. Try again.' },
  looks_machine: { tech: (p) => `looks could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => 'The computer could not run the AI provider, so no example screens were drawn. Try again.' },
  looks_lost: { tech: () => 'looks lost: the lease ran out before the machine answered', plain: () => 'The computer stopped answering, so no example screens were drawn. Try again.' },
  looks_limit: {
    tech: (p) => `looks failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p) => `The AI provider reached its usage limit, so no example screens were drawn. Try again after ${text(p.until, 'it lifts')}.`,
  },
  // ---------- why queued example screens have not been picked up (server/engine/looks-job.ts) ----------
  // tech: machineName, since.  plain: machineName, since.
  looks_wait_machine: {
    tech: (p) => `looks queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The example screens are drawn when it is back.`;
    },
  },
  looks_wait_slots: {
    tech: (p) => `looks queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. The example screens are drawn when one is free.`;
    },
  },
  looks_wait_pickup: { tech: () => 'looks queued: the machine has not claimed the job yet', plain: () => 'The computer picks this up within a few seconds.' },
  // ---------- asking for example screens, or choosing one, was refused (server/routes/project-looks.ts) ----------
  // tech: max.  plain: max.
  looks_project_ready: { tech: () => 'looks refused: the project setup is already finished', plain: () => 'This project is already set up, so there is no look to choose. Nothing was changed.' },
  looks_no_summary: { tech: () => 'looks refused: the newest start talk round has no summary', plain: () => 'There is no summary of your idea yet, so there is nothing to draw from. Nothing was spent.' },
  looks_running: { tech: () => 'looks refused: a looks job is leased to a machine', plain: () => 'Example screens are still being drawn. Wait for that to finish, then ask again. Nothing was changed.' },
  looks_no_machine: { tech: () => 'looks refused: no machine is ready or running', plain: () => 'No computer is connected right now, so no example screens can be drawn. Connect one or wake it, then try again. Nothing was spent.' },
  looks_no_provider: { tech: () => 'looks refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then try again. Nothing was spent.' },
  looks_not_done: { tech: () => 'looks refused: there are no drawn screens to choose from or to have an opinion on', plain: () => 'There are no example screens to pick from right now. Nothing was changed.' },
  looks_bad_request: { tech: () => 'looks refused: the body is not {}, { opinion: { liked, disliked, note } } with places 0 to 2 in at most one list, or { look: 0, 1, 2 or null }', plain: () => 'That could not be read. Ask for new screens, or choose one of those shown. Nothing was changed.' },
  looks_note_long: {
    tech: (p) => `looks refused: note is longer than ${count(p.max) ?? 'the allowed'} characters`,
    plain: (p) => `Your note is too long. ${count(p.max) === undefined ? 'Make it shorter.' : `Use at most ${count(p.max)} characters.`} Nothing was spent.`,
  },
  // ---------- the owner's choice of a look (server/routes/project-looks.ts) ----------
  // tech: name.  plain: name (the look's own name).
  look_chosen: {
    tech: (p) => `look chosen: ${text(p.name, 'no name given')}`,
    plain: (p) => (text(p.name, '') ? `You chose the look "${text(p.name, '')}".` : 'You chose a look.'),
  },
  look_cleared: { tech: () => 'look choice cleared', plain: () => 'No look is chosen now.' },
  look_same: { tech: () => 'look already chosen: no change', plain: () => 'That was your choice already, so nothing was changed.' },
  // ---------- a mock refused (server/engine/roles/mock.ts) ----------
  // tech: none.  plain: none. Nothing the model wrote is ever put in.
  mock_unreadable: { tech: () => 'mock answer refused: not a complete set of screens, or a screen holds something that is not allowed', plain: () => 'The mock that came back could not be used. Try again.' },
  // ---------- a mock that did not come (server/engine/mock-job.ts) ----------
  // tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain.
  mock_failed: { tech: (p) => `mock failed: ${text(p.detail, 'no detail given')}`, plain: () => 'Something went wrong, so no mock was made. Try again.' },
  mock_machine: { tech: (p) => `mock could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => 'The computer could not run the AI provider, so no mock was made. Try again.' },
  mock_lost: { tech: () => 'mock lost: the lease ran out before the machine answered', plain: () => 'The computer stopped answering, so no mock was made. Try again.' },
  mock_limit: {
    tech: (p) => `mock failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p) => `The AI provider reached its usage limit, so no mock was made. Try again after ${text(p.until, 'it lifts')}.`,
  },
  // ---------- why a queued mock has not been picked up (server/engine/mock-job.ts) ----------
  // tech: machineName, since.  plain: machineName, since.
  mock_wait_machine: {
    tech: (p) => `mock queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The mock is made when it is back.`;
    },
  },
  mock_wait_slots: {
    tech: (p) => `mock queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. The mock is made when one is free.`;
    },
  },
  mock_wait_pickup: { tech: () => 'mock queued: the machine has not claimed the job yet', plain: () => 'The computer picks this up within a few seconds.' },
  // ---------- asking for a mock, or choosing on a part of it, was refused (server/routes/project-mock.ts) ----------
  mock_project_ready: { tech: () => 'mock refused: the project setup is already finished', plain: () => 'This project is already set up, so there is no mock to try. Nothing was changed.' },
  mock_no_look: { tech: () => 'mock refused: no look is chosen for the newest start talk round', plain: () => 'Choose a look first. The mock is drawn in the look you choose. Nothing was spent.' },
  mock_running: { tech: () => 'mock refused: a mock job is leased to a machine', plain: () => 'The mock is still being made. Wait for that to finish, then ask again. Nothing was changed.' },
  mock_no_machine: { tech: () => 'mock refused: no machine is ready or running', plain: () => 'No computer is connected right now, so no mock can be made. Connect one or wake it, then try again. Nothing was spent.' },
  mock_no_provider: { tech: () => 'mock refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then try again. Nothing was spent.' },
  mock_not_done: { tech: () => 'mock refused: there is no finished mock to keep or remove parts of', plain: () => 'There is no mock to change right now. Nothing was changed.' },
  mock_no_part: { tech: () => 'mock refused: the mock lists no added part with that id', plain: () => 'That is not one of the things the mock added. Nothing was changed.' },
  mock_bad_request: { tech: () => 'mock refused: the body is not {}, { part, kept: true, false or null } or { earlier, kept: true, false or null }', plain: () => 'That could not be read. Try again from the mock. Nothing was changed.' },
  // ---------- the owner's choice on a part of the mock (server/routes/project-mock.ts) ----------
  // tech: part.  plain: none. What the model wrote about the part is never put in.
  mock_part_kept: { tech: (p) => `mock part kept: ${text(p.part, 'no part given')}`, plain: () => 'You kept that in your app.' },
  mock_part_removed: { tech: (p) => `mock part removed: ${text(p.part, 'no part given')}`, plain: () => 'You removed that from your app.' },
  mock_part_cleared: { tech: (p) => `mock part choice cleared: ${text(p.part, 'no part given')}`, plain: () => 'You have not decided about that now.' },
  mock_part_same: { tech: () => 'mock part already chosen that way: no change', plain: () => 'That was your choice already, so nothing was changed.' },
  // ---------- a list of promises refused (server/engine/roles/promises.ts) ----------
  // tech: none.  plain: none. Nothing the model wrote is ever put in.
  promises_unreadable: { tech: () => 'promises answer refused: not 3 to 12 promises and 0 to 8 left-out lines that are all plain sentences', plain: () => 'The list of promises that came back could not be used. Try again.' },
  // ---------- a list of promises that did not come (server/engine/promises-job.ts) ----------
  // tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain.
  promises_failed: { tech: (p) => `promises failed: ${text(p.detail, 'no detail given')}`, plain: () => 'Something went wrong, so no list of promises was written. Try again.' },
  promises_machine: { tech: (p) => `promises could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => 'The computer could not run the AI provider, so no list of promises was written. Try again.' },
  promises_lost: { tech: () => 'promises lost: the lease ran out before the machine answered', plain: () => 'The computer stopped answering, so no list of promises was written. Try again.' },
  promises_limit: {
    tech: (p) => `promises failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p) => `The AI provider reached its usage limit, so no list of promises was written. Try again after ${text(p.until, 'it lifts')}.`,
  },
  // ---------- why a queued list of promises has not been picked up (server/engine/promises-job.ts) ----------
  // tech: machineName, since.  plain: machineName, since.
  promises_wait_machine: {
    tech: (p) => `promises queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The list is written when it is back.`;
    },
  },
  promises_wait_slots: {
    tech: (p) => `promises queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. The list is written when one is free.`;
    },
  },
  promises_wait_pickup: { tech: () => 'promises queued: the machine has not claimed the job yet', plain: () => 'The computer picks this up within a few seconds.' },
  promises_wait_changed: { tech: () => 'promises queued: the mock or a choice on it changed, so the job is not handed out', plain: () => 'You changed the mock or a choice since you asked. Ask for the list again.' },
  // ---------- asking for the promises, or changing a line of them, was refused (server/routes/project-promises.ts) ----------
  // tech: none.  plain: max (a number). What the owner typed is never put in.
  promises_project_ready: { tech: () => 'promises refused: the project setup is already finished', plain: () => 'This project is already set up, so its promises cannot be changed here. Nothing was changed.' },
  promises_no_mock: { tech: () => 'promises refused: there is no finished mock of the chosen look', plain: () => 'Try the mock first. The promises are written from what you tried. Nothing was spent.' },
  promises_undecided: { tech: () => 'promises refused: an added part of the mock has no keep or remove choice', plain: () => 'First choose Keep or Remove for each thing the mock added. Nothing was spent.' },
  promises_running: { tech: () => 'promises refused: a promises job is leased to a machine', plain: () => 'The list is still being written. Wait for that to finish, then ask again. Nothing was changed.' },
  promises_no_machine: { tech: () => 'promises refused: no machine is ready or running', plain: () => 'No computer is connected right now, so no list can be written. Connect one or wake it, then try again. Nothing was spent.' },
  promises_no_provider: { tech: () => 'promises refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then try again. Nothing was spent.' },
  promises_not_done: { tech: () => 'promises line refused: there is no finished list to change', plain: () => 'There is no list to change right now. Nothing was changed.' },
  promises_no_line: { tech: () => 'promises line refused: the list has no line with that id', plain: () => 'That sentence is no longer in the list. Nothing was changed.' },
  promises_text_empty: { tech: () => 'promises line refused: the text is empty', plain: () => 'Type a sentence first. Nothing was changed.' },
  promises_text_long: { tech: (p) => `promises line refused: the text is over ${text(p.max, 'the allowed number of')} characters`, plain: (p) => `That sentence is too long. Use at most ${text(p.max, '160')} characters. Nothing was changed.` },
  promises_text_lines: { tech: () => 'promises line refused: the text holds a line break or a control character', plain: () => 'Keep the sentence on one line. Nothing was changed.' },
  promises_text_repeated: { tech: () => 'promises line refused: another line has the same text', plain: () => 'The list says that already. Nothing was changed.' },
  promises_many: { tech: (p) => `promises line refused: the list holds ${text(p.max, 'the most')} promises`, plain: (p) => `The list holds at most ${text(p.max, '20')} promises. Remove one first. Nothing was changed.` },
  promises_many_left_out: { tech: (p) => `promises line refused: the list holds ${text(p.max, 'the most')} not-included lines`, plain: (p) => `The list holds at most ${text(p.max, '12')} sentences about what is not included. Remove one first. Nothing was changed.` },
  promises_bad_request: { tech: () => 'promises refused: the body is not {}, { kind, text } or { text } as the route asks', plain: () => 'That could not be read. Try again from the list. Nothing was changed.' },
  promises_undo_repeated: { tech: () => 'promises undo refused: the line would repeat another line', plain: () => 'That cannot be taken back, because the list would say the same thing twice. Nothing was changed.' },
  promises_undo_full: { tech: () => 'promises undo refused: the list is full', plain: () => 'That cannot be taken back, because the list is full. Remove a sentence first. Nothing was changed.' },
  // ---------- the owner's changes to the list of promises (server/routes/project-promises.ts) ----------
  // tech: none.  plain: none. What the owner typed is never put in.
  promises_line_added: { tech: () => 'promises line added', plain: () => 'The sentence was added to the list.' },
  promises_line_changed: { tech: () => 'promises line changed', plain: () => 'The sentence was changed.' },
  promises_line_removed: { tech: () => 'promises line removed', plain: () => 'The sentence was removed from the list.' },
  promises_line_same: { tech: () => 'promises line already reads that way: no change', plain: () => 'The sentence says that already, so nothing was changed.' },
  // ---------- going back to the finished examples, mock or promises (server/routes/project-back.ts) ----------
  // tech: none.  plain: none.
  setup_nothing_before: { tech: () => 'going back refused: no earlier finished job fits what the project has now', plain: () => 'There is no earlier one to go back to. Nothing was changed.' },
  // ---------- confirming the plan (server/routes/project-confirm.ts) ----------
  // tech: n.  plain: n. No text of an item is put in.
  confirm_usage_unknown: { tech: () => 'no usage estimate: nothing has been built for this project', plain: () => 'Usage: not known yet.' },
  confirm_project_ready: { tech: () => 'confirm refused: the project setup is already finished', plain: () => 'This project is already set up. Change what it has on Plan. Nothing was changed.' },
  confirm_no_promises: { tech: () => 'confirm refused: there is no finished list of promises', plain: () => 'Check the promises first. The plan is made from them and from the mock. Nothing was changed.' },
  confirm_outdated: { tech: () => 'confirm refused: the mock or a choice on it changed after the promises were written', plain: () => 'You changed the mock after the promises were written. Write them again first. Nothing was changed.' },
  confirm_bad_request: { tech: () => 'confirm refused: the body is not {}', plain: () => 'That could not be read. Try again. Nothing was changed.' },
  confirm_added: {
    tech: (p) => `plan confirmed: ${count(p.n) ?? 'some'} plan items added from the mock and the promises`,
    plain: (p) => { const n = count(p.n); return n === undefined ? 'Added to the plan.' : `Added ${plural(n, 'thing', 'things')} to the plan.`; },
  },
  confirm_nothing: { tech: () => 'confirm: every item is in the plan already, nothing added', plain: () => 'The plan has all of this already, so nothing was added.' },
  // ---------- a round of the start talk that got no answer (server/engine/start-job.ts) ----------
  // tech: detail, window.  plain: until (the time of day the limit lifts). The error text is never in the plain wording.
  start_talk_failed: { tech: (p) => `start talk failed: ${text(p.detail, 'no detail given')}`, plain: () => 'Something went wrong, so your idea got no answer. Try again.' },
  start_talk_machine: { tech: (p) => `start talk could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => 'The machine could not run the AI provider, so your idea got no answer. Try again.' },
  start_talk_lost: { tech: () => 'start talk lost: the lease ran out before the machine answered', plain: () => 'The machine stopped answering, so your idea got no answer. Try again.' },
  start_talk_limit: {
    tech: (p) => `start talk failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p) => `The AI provider reached its usage limit, so your idea got no answer. Try again after ${text(p.until, 'it lifts')}.`,
  },
  // ---------- why a queued round of the start talk has not been picked up (server/engine/start-job.ts) ----------
  // tech: machineName, since.  plain: machineName, since (the time of day the machine was last heard from).
  start_wait_machine: {
    tech: (p) => `start talk queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. Your idea is asked as soon as it, or another computer with an AI provider, is ready.`;
    },
  },
  // tech: machineName.  plain: machineName.
  start_wait_slots: {
    tech: (p) => `start talk queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. Your idea is next when one is free.`;
    },
  },
  start_wait_pickup: { tech: () => 'start talk queued: the machine has not claimed the job yet', plain: () => 'The computer picks this up within a few seconds.' },
  // ---------- a message of the start talk that was refused (server/routes/project-start.ts) ----------
  // tech: max.  plain: max.
  start_talk_project_ready: { tech: () => 'start talk refused: the project setup is already finished', plain: () => 'This project is already set up, so there are no questions about starting it. Nothing was changed.' },
  start_talk_running: { tech: () => 'start talk refused: a round is already queued or running', plain: () => 'Your last message is still being answered. Wait for the reply, then send this. Nothing was changed.' },
  start_talk_no_question: { tech: () => 'start talk refused: answers were sent while no questions are open', plain: () => 'There are no questions waiting for an answer. Nothing was changed.' },
  start_talk_not_answered: { tech: () => 'start talk change refused: the question is not one that was answered', plain: () => 'That question has no answer to change. Nothing was changed.' },
  start_talk_no_retry: { tech: () => 'start talk refused: again was sent while the last round has not failed', plain: () => 'There is nothing to try again. Nothing was changed.' },
  start_talk_bad_request: { tech: () => 'start talk refused: the body is not exactly one of idea (text), answers (list of texts or { decide: true }), change (question and answer), again (true) or stop (true)', plain: () => 'That could not be read. Send your idea or your answers, or ask to try again. Nothing was changed.' },
  start_talk_not_waiting: { tech: () => 'start talk stop refused: the newest round is not queued', plain: () => 'This is no longer waiting, so it cannot be taken back. Nothing was changed.' },
  start_talk_idea_empty: { tech: () => 'start talk refused: idea is empty after trimming', plain: () => 'Say what you want to build first. Nothing was changed.' },
  start_talk_idea_long: {
    tech: (p) => `start talk refused: idea is longer than ${count(p.max) ?? 'the allowed'} characters`,
    plain: (p) => `Your idea is too long. ${count(p.max) === undefined ? 'Make it shorter.' : `Use at most ${count(p.max)} characters.`} Nothing was asked, and nothing was spent.`,
  },
  start_talk_answer_count: { tech: () => 'start talk refused: the number of answers is not the number of open questions', plain: () => 'Send one answer for each question. Nothing was changed.' },
  start_talk_answer_empty: { tech: () => 'start talk refused: an answer is empty after trimming', plain: () => 'Answer every question before you send. Nothing was changed.' },
  start_talk_answer_long: {
    tech: (p) => `start talk refused: an answer is longer than ${count(p.max) ?? 'the allowed'} characters`,
    plain: (p) => `One of your answers is too long. ${count(p.max) === undefined ? 'Make it shorter.' : `Use at most ${count(p.max)} characters.`} Nothing was changed.`,
  },
  start_talk_no_machine: { tech: () => 'start talk refused: no machine is ready or running', plain: () => 'No computer is connected right now, so your idea cannot be answered. Connect one or wake it, then send this again. Nothing was asked, and nothing was spent.' },
  start_talk_no_provider: { tech: () => 'start talk refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then send this again. Nothing was asked, and nothing was spent.' },
  // ---------- finishing the setup while a round of the start talk is still waiting (server/routes/projects.ts) ----------
  start_talk_not_asked: {
    tech: () => 'setup finished while a start talk round was queued: the round is not handed out',
    plain: () => 'Your idea was not asked, because the setup was finished first. Nothing was spent. To have it built, send it with "+ Idea".',
  },
  // ---------- using the summary of the start talk (server/routes/project-start.ts) ----------
  // tech: goals, added, kept.  plain: goals (how many first steps are on Plan), kept (the owner's own name stays).
  start_talk_no_summary: { tech: () => 'start talk use refused: the talk has no summary', plain: () => 'There is no summary to use yet. Nothing was changed.' },
  start_talk_used: {
    tech: (p) => `start talk summary used: ${count(p.added) ?? 0} goals added for ${count(p.goals) ?? 0} first steps, name ${p.kept ? 'kept' : 'from the summary'}`,
    plain: (p) => `The summary is filled in, and ${count(p.goals) === 1 ? 'its first step is a goal' : `its ${count(p.goals) === undefined ? '' : `${count(p.goals)} `}first steps are goals`} on Plan. Nothing was started.${p.kept ? ' The name you gave the project stays.' : ''}`,
  },
  start_talk_used_same: { tech: () => 'start talk summary already used: no change', plain: () => 'The summary is already filled in, so nothing was changed.' },
  // ---------- tasks planned from the goals (server/engine/roles/goals.ts) ----------
  // tech: n, left_out, detail.  plain: n (how many tasks were made). Nothing the model wrote is repeated.
  pm_goals_made: {
    tech: (p) => `goals answer: ${count(p.n) ?? 0} task(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `The product manager planned ${count(p.n) === undefined ? 'new tasks' : plural(count(p.n)!, 'new task', 'new tasks')} from your goals.`,
  },
  pm_goals_none: {
    tech: (p) => `goals answer: no task made, ${count(p.left_out) ?? 0} left out`,
    plain: () => 'The product manager looked at your goals and found nothing new to add for now.',
  },
  pm_goals_refused: {
    tech: (p) => `goals answer refused: ${text(p.detail, 'no reason given')}`,
    plain: () => 'The product manager looked at your goals, but the answer could not be used, so no task was added.',
  },
  // Written by goals-job.ts when runs keep failing. tech: n, detail.  plain: n (the failures in a row).
  pm_goals_failed: {
    tech: (p) => `planning from the goals failed ${count(p.n) ?? 'several'} time(s) in a row, resting: ${text(p.detail, 'no detail given')}`,
    plain: (p) => `Planning from the goals failed ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it rests. It is tried again when a goal changes, when a task is merged, or after a day.`,
  },
  // ---------- what the people who look around report (server/engine/roles/findings.ts) ----------
  // tech: n, left_out, detail.  plain: who (the person's name), n. Nothing the model wrote is repeated.
  findings_tasks: {
    tech: (p) => `findings answer: ${count(p.n) ?? 0} task(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and added ${count(p.n) === undefined ? 'new tasks' : plural(count(p.n)!, 'new task', 'new tasks')}.`,
  },
  findings_ideas: {
    tech: (p) => `findings answer: ${count(p.n) ?? 0} idea(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and added ${count(p.n) === undefined ? 'new ideas' : plural(count(p.n)!, 'new idea', 'new ideas')}.`,
  },
  findings_none: {
    tech: (p) => `findings answer: nothing made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and found nothing new to report.`,
  },
  findings_refused: {
    tech: (p) => `findings answer refused: ${text(p.detail, 'no reason given')}`,
    plain: (p) => `${who(p.who, 'A team member')} had a look, but the answer could not be used, so nothing was added.`,
  },
  findings_work_started: {
    tech: () => 'undo refused: the task made from a finding has dependencies, jobs or history, so removing it would lose work',
    plain: () => 'Work has already started on this task, so it was left as it is. Nothing was changed.',
  },
} satisfies Record<string, Template>;

export type WordCode = keyof typeof T;
const TEMPLATES: Record<string, Template> = T;

/** Every code, in the order above. */
export const WORD_CODES = Object.keys(T) as WordCode[];

/** The codes that explain why an attempt did not merge: the same names as `attempts.outcome`, without `merged`. */
export const ATTEMPT_FAILURE_CODES = ['checks_failed', 'review_blocked', 'guard_blocked', 'conflict', 'needs_you', 'stopped', 'lost', 'limit', 'env_failed', 'requeued_red'] as const satisfies readonly WordCode[];
/** The codes that say why something waits: the same names as the waiting phases, plus asleep and held, plus the five that name their own reason. */
export const WAIT_CODES = ['waiting_start', 'waiting_tests', 'waiting_review', 'waiting_red', 'waiting_slot', 'ramp_growing', 'waiting_overlap', 'waiting_limit', 'waiting_deps', 'asleep', 'held', 'held_stopped', 'held_for_ok', 'waiting_pace', 'waiting_machine', 'waiting_reader', 'waiting_retry', 'waiting_pm', 'waiting_triage', 'triage_stopped', 'triage_machine_stopped', 'split_waiting', 'split_machine_stopped', 'waiting_reserve', 'waiting_build_loop'] as const satisfies readonly WordCode[];
/** The codes of the split step: the wait, the event, why an answer was refused, and the question when it cannot be split. */
export const SPLIT_CODES = ['split_waiting', 'split_machine_stopped', 'split_done', 'split_unreadable', 'split_declined', 'split_count', 'split_part_title', 'split_part_checks', 'split_part_files', 'split_overlap', 'split_failed', 'question_cannot_split'] as const satisfies readonly WordCode[];
export const LOOP_REASON_CODES = ['loop_running', 'loop_stopping', 'loop_setting_up', 'loop_stopped_ready', 'loop_stopped_owner', 'loop_stopped_limit', 'loop_stopped_machine', 'loop_finished', 'loop_machine_away', 'loop_sample_still', 'loop_waits_release'] as const satisfies readonly WordCode[];
export const RED_MAIN_CODES = ['red_main_prototype', 'red_main_development', 'red_main_maintained'] as const satisfies readonly WordCode[];
export const BISECT_CODES = ['no_green', 'moved_by_hand', 'flaky', 'could_not_run', 'outside_code', 'several_suspects', 'not_a_task', 'culprit_found', 'reverted', 'revert_conflict', 'already_gone', 'main_rewritten', 'push_failed', 'error'] as const satisfies readonly WordCode[];
/** The four reasons Undo is refused. */
export const UNDO_CODES = ['undo_not_found', 'undo_already', 'undo_changed_since', 'undo_unknown_table'] as const satisfies readonly WordCode[];

/** The eight reasons the Plan's routes refuse a change. */
export const PLAN_REFUSAL_CODES = ['plan_no_goal', 'plan_no_idea', 'plan_idea_done', 'plan_not_queued', 'plan_needs_project', 'plan_no_projects', 'plan_goal_in_use', 'plan_work_started'] as const satisfies readonly WordCode[];
/** The refusals of the goal form, the sort direction and the Undo of a made task. */
export const PLAN_FORM_REFUSAL_CODES = ['plan_goal_no_title', 'plan_goal_title_long', 'plan_bad_direction'] as const satisfies readonly WordCode[];

/** The reasons the plan item routes refuse a change. */
export const PLAN_ITEM_REFUSAL_CODES = ['plan_item_gone', 'plan_item_no_text', 'plan_item_text_long', 'plan_item_bad_kind', 'plan_item_bad_slice', 'plan_items_full', 'plan_item_bad_direction', 'plan_item_is_dropped', 'plan_item_drop_owner_only', 'plan_item_text_owner_only'] as const satisfies readonly WordCode[];

/** The four reasons the preferences route refuses a change. */
export const PREFS_REFUSAL_CODES = ['prefs_bad_body', 'prefs_unknown_key', 'prefs_bad_mode', 'prefs_bad_setup'] as const satisfies readonly WordCode[];

/** The eight reasons the runner's job report routes refuse a request. */
export const RUNNER_REFUSAL_CODES = ['runner_job_not_yours', 'runner_job_not_handed', 'runner_error_not_text', 'runner_log_no_place', 'runner_log_bad_offset', 'runner_log_too_big', 'runner_log_gap', 'runner_log_full'] as const satisfies readonly WordCode[];

/** The one reason the read of a job's log refuses for the job (the missing place for logs is `runner_log_no_place`, listed in RUNNER_REFUSAL_CODES). */
export const JOB_LOG_REFUSAL_CODES = ['job_log_no_job'] as const satisfies readonly WordCode[];

/** The refusals of a result or an event the machine sent that cannot be read, and of a job whose task is gone. */
export const RUNNER_PARSE_REFUSAL_CODES = ['runner_result_bad', 'runner_event_bad', 'runner_job_task_gone'] as const satisfies readonly WordCode[];

/** The five static refusals of the runner's join route, its token check and its events route. */
export const RUNNER_ROUTE_REFUSAL_CODES = ['runner_join_needs_https', 'runner_join_too_many', 'runner_join_wrong_code', 'runner_token_no_machine', 'runner_events_bad_list'] as const satisfies readonly WordCode[];

/** The four refusals of a badly shaped body on the runner's join, hello, heartbeat and claim routes. */
export const RUNNER_BODY_REFUSAL_CODES = ['runner_join_bad_body', 'runner_hello_bad_body', 'runner_heartbeat_bad_body', 'runner_claim_bad_body'] as const satisfies readonly WordCode[];

/** The six reasons the Needs you routes refuse a change. */
export const QUESTION_REFUSAL_CODES = ['question_not_there', 'question_already_answered', 'question_already_dismissed', 'question_no_choice', 'question_wrong_choice', 'question_holds_task'] as const satisfies readonly WordCode[];

/** The refusals of the token routes and of a body that is not a JSON object. */
export const TOKEN_REFUSAL_CODES = ['token_text_needed', 'token_bad_scope', 'token_revoke_self', 'json_not_object'] as const satisfies readonly WordCode[];

/** The three refusals of an access token that may not make a call (server/http/guard.ts). */
export const TOKEN_LEVEL_REFUSAL_CODES = ['token_level_low', 'token_machine_only', 'token_not_machine'] as const satisfies readonly WordCode[];

/** The two reasons a safety copy asked for is not made. */
export const BACKUP_REFUSAL_CODES = ['backup_no_place', 'backup_not_copied'] as const satisfies readonly WordCode[];

/** The five reasons an Undo cannot put a row back. */
export const RESTORE_CODES = ['restore_newer_work', 'restore_person_gone', 'restore_team_gone', 'restore_need_gone', 'restore_circle'] as const satisfies readonly WordCode[];

/** The refusals of PATCH /api/machines/:id (rename a machine, set its slots). */
export const MACHINE_REFUSAL_CODES = ['refusal_machine_gone', 'machine_name_empty', 'machine_name_long', 'machine_slots_invalid', 'machine_test_slots_invalid', 'machine_change_empty'] as const satisfies readonly WordCode[];

/** The refusals of the people and 'Who gets what' routes. */
export const PEOPLE_RULES_REFUSAL_CODES = ['refusal_project_gone', 'refusal_person_gone', 'refusal_person_in_use', 'refusal_rule_gone'] as const satisfies readonly WordCode[];

export function isWordCode(code: string): code is WordCode { return Object.hasOwn(T, code); }

/** What to show for a code nobody wrote words for yet. Never an empty text, never a crash on a screen. */
const UNKNOWN_PLAIN = 'Something stopped this. Switch to Advanced mode to see exactly what happened.';

/**
 * The text for a recorded code, in both wordings. An unknown code (data from a newer version) still gets a plain
 * text, and its code as the technical one.
 */
export function words(code: string, params: WordParams = {}): Words & { code: string } {
  const t = isWordCode(code) ? TEMPLATES[code] : undefined;
  return t ? { code, tech: t.tech(params), plain: t.plain(params) } : { code, tech: code, plain: UNKNOWN_PLAIN };
}

/** The eleven reasons the idea and feedback routes refuse what was sent. */
export const FEEDBACK_REFUSAL_CODES = ['feedback_no_idea', 'feedback_idea_too_long', 'feedback_project_gone', 'feedback_no_verdict', 'feedback_no_about', 'feedback_no_task', 'feedback_no_task_picked', 'feedback_no_pick', 'feedback_name_too_long', 'feedback_note_not_text', 'feedback_note_too_long'] as const satisfies readonly WordCode[];

/** The four reasons the task detail and "Assigned to" routes refuse. */
export const ASSIGN_REFUSAL_CODES = ['refusal_task_gone', 'assign_task_ended', 'assign_person_elsewhere', 'assign_no_choice'] as const satisfies readonly WordCode[];

/** The four reasons the owner's Stop on a task refuses. */
export const STOP_REFUSAL_CODES = ['refusal_task_gone', 'stop_task_ended', 'stop_task_held', 'stop_task_shaping'] as const satisfies readonly WordCode[];
/** The reason the owner's Stop refuses while the task's merge is being pushed (kept apart: the stop route test answers every code in STOP_REFUSAL_CODES). */
export const STOP_MERGING_REFUSAL_CODES = ['stop_task_merging'] as const satisfies readonly WordCode[];
/** The two reasons the owner's Start on a stopped task refuses. */
/** The reason taking back a waiting round of the start talk is refused. */
export const START_TALK_STOP_REFUSAL_CODES = ['start_talk_not_waiting'] as const satisfies readonly WordCode[];
/** The reason only a change of an earlier answer in the start talk is refused. */
export const START_TALK_CHANGE_REFUSAL_CODES = ['start_talk_not_answered'] as const satisfies readonly WordCode[];
export const START_REFUSAL_CODES = ['refusal_task_gone', 'start_task_not_stopped'] as const satisfies readonly WordCode[];
/** The four reasons "Give a hint" refuses. */
export const HINT_REFUSAL_CODES = ['hint_no_text', 'hint_too_long', 'refusal_task_gone', 'hint_task_ended'] as const satisfies readonly WordCode[];

/** The three reasons the loops routes refuse a start or an Undo. */
export const LOOPS_REFUSAL_CODES = ['loops_not_set_up', 'loops_no_machine', 'loops_no_loop_row'] as const satisfies readonly WordCode[];

/** The reasons the routes for a project's loops refuse (a refused limit or team carries the schema's own code, not one of these). */
export const PROJECT_LOOP_REFUSAL_CODES = ['loop_gone', 'loop_unknown_field', 'loop_body_too_big', 'loop_no_name', 'loop_name_long', 'loop_bad_job', 'loop_second_build', 'loop_build_job_fixed', 'loop_job_running', 'loop_bad_wakes', 'loop_check_needs_moment', 'loop_only_always', 'loop_bad_wakes_arg', 'loop_wakes_arg_unused', 'loop_bad_reserve', 'loop_build_reserve', 'loop_remove_build', 'loop_remove_running', 'loop_people_need_check'] as const satisfies readonly WordCode[];

/** The four reasons the Insights and Now routes refuse what was asked. */
export const INSIGHTS_NOW_REFUSAL_CODES = ['insights_bad_since', 'insights_project_gone', 'insights_bad_zone', 'now_bad_since'] as const satisfies readonly WordCode[];

/** The notes the 'Who gets what' routes answer with when a rule is added, changed, moved or removed. */
export const RULE_NOTE_CODES = ['rule_added', 'rule_same', 'rule_changed', 'rule_at_place', 'rule_moved', 'rule_removed'] as const satisfies readonly WordCode[];

/** The reasons the routes that save and remove an AI provider's key refuse or fail. */
export const PROVIDER_KEY_REFUSAL_CODES = ['provider_key_no_provider', 'provider_key_not_needed', 'provider_key_empty', 'provider_keys_unreadable', 'provider_keys_damaged', 'provider_keys_not_saved'] as const satisfies readonly WordCode[];

/** The reasons the route that adds an OpenAI-compatible address refuses. */
export const PROVIDER_CONNECT_REFUSAL_CODES = ['provider_connect_no_name', 'provider_connect_bad_address', 'provider_connect_same_address'] as const satisfies readonly WordCode[];

/** The reasons the routes that correct and remove an AI provider refuse (besides the unknown id and the taken address). */
export const PROVIDER_CHANGE_REFUSAL_CODES = ['provider_change_no_name', 'provider_change_bad_address', 'provider_change_nothing', 'provider_change_not_here', 'provider_in_use', 'provider_has_history'] as const satisfies readonly WordCode[];

/** The answers for a sent or shaped idea whose project's loop is not running, or whose computer is away. */
export const IDEA_WAIT_CODES = ['idea_saved_waiting', 'idea_shape_waiting', 'idea_saved_away', 'idea_shape_away', 'idea_saved_paused', 'idea_shape_paused', 'idea_saved_tomorrow', 'idea_shape_tomorrow'] as const satisfies readonly WordCode[];

/** The notes the Plan routes answer with when a goal is added, renamed or moved, a task goes to the top, or an idea is shaped or dropped. */
export const PLAN_NOTE_CODES = ['goal_added', 'goal_same_name', 'goal_renamed', 'goal_at_end', 'goal_moved', 'task_already_top', 'task_top', 'task_top_of_group', 'idea_shaping', 'idea_dropped', 'goal_finished', 'goal_dropped'] as const satisfies readonly WordCode[];

/** The six reasons the "Who gets what" rule form refuses what was sent. */
export const RULES_FORM_REFUSAL_CODES = ['rule_no_wording', 'rule_person_elsewhere', 'rule_bad_match', 'rule_no_person', 'rule_bad_tier', 'rule_bad_place'] as const satisfies readonly WordCode[];

/** The reasons the Ask box and the loop settings routes refuse (a refused change carries the schema's own code, not one of these). */
export const ASK_SETTINGS_REFUSAL_CODES = ['ask_bad_question', 'loop_finish_hidden', 'loop_share_hidden'] as const satisfies readonly WordCode[];

/** The reasons the project routes refuse (a refused change carries the schema's own code, not one of these). */
export const PROJECT_REFUSAL_CODES = ['project_has_work', 'project_needs_repo', 'project_needs_name'] as const satisfies readonly WordCode[];

/** The reasons the routes that save and remove the owner's presets refuse (a refused name carries the schema's own code). */
export const PRESET_REFUSAL_CODES = ['preset_name_taken', 'preset_nobody', 'preset_unknown_field', 'preset_gone', 'preset_builtin', 'preset_in_use'] as const satisfies readonly WordCode[];

/** The three things an answer about the goals can come to. */
export const GOALS_CODES = ['pm_goals_made', 'pm_goals_none', 'pm_goals_refused'] as const satisfies readonly WordCode[];

/** What an answer of a person who looks around can come to, and why its Undo can be refused. */
export const FINDINGS_CODES = ['findings_tasks', 'findings_ideas', 'findings_none', 'findings_refused', 'findings_work_started'] as const satisfies readonly WordCode[];
