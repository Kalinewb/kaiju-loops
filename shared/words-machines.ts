// Wordings: computers: states, names, places, joining.
import { JOIN_CODE_MINUTES } from './machines.ts';
import type { Template } from './words-parts.ts';
import { count, plural, text } from './words-parts.ts';

export const MACHINES_WORDS_1 = {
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
      return `Run this line on ${name ? `"${name}"` : 'that computer'}, as the same user as before. It updates VibMngr there and starts it again. If it says that VibMngr is not started there, stop the old one and start it with the line it shows. The computer keeps its place and its settings. Work that is running there is cut off and starts again.`;
    },
  },
  // What a computer's row says when nothing keeps the AI inside the project folder there. tech: tech (the computer's own reason).
  machine_sandbox_refuses: {
    tech: (p) => text(p.tech, 'no sandbox: builds and checks are not started'),
    plain: () => 'This computer cannot keep the AI inside the project folder, so nothing is built or tested here. Ask whoever looks after it to set that up.',
  },
  machine_sandbox_open: {
    tech: (p) => text(p.tech, 'no sandbox: processes start directly'),
    plain: () => 'On this computer nothing keeps the AI inside the project folder. Only the AI\'s own permissions limit it.',
  },
  // A computer that cannot remove the folders of ended attempts. tech: count, attempts (names, ", " between).  plain: count.
  machine_leftovers: {
    tech: (p) => {
      const names = text(p.attempts, '').split(', ').filter(Boolean);
      const n = count(p.count) ?? names.length;
      const shown = names.slice(0, 10);
      const more = n > shown.length && shown.length ? `, and ${n - shown.length} more` : '';
      return `${plural(n, 'ended attempt', 'ended attempts')} could not be cleared${shown.length ? `: ${shown.join(', ')}${more}` : ''}. The cause is in the runner's log on that machine.`;
    },
    plain: (p) => {
      const n = count(p.count);
      return `This computer could not clear away the files of ${n === 1 ? 'a finished try' : `${n ?? 'some'} finished tries`}. No work is lost, but they take up space. The cause is in the log of VibMngr on that computer.`;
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
} satisfies Record<string, Template>;

export const MACHINES_WORDS_2 = {
  refusal_machine_gone: { tech: () => 'request refused: no machine has this id', plain: () => 'This computer is not there any more. Nothing was changed.' },
  machine_name_empty: { tech: () => 'machine change refused: name is empty after trimming', plain: () => 'A computer needs a name. Type one and try again. Nothing was changed.' },
  machine_name_long: { tech: () => 'machine change refused: name is longer than 60 characters', plain: () => 'That name is too long. Use at most 60 letters. Nothing was changed.' },
  machine_slots_invalid: { tech: () => 'machine change refused: engineer_slots must be a whole number from 0 to 16', plain: () => 'Tasks at once must be a whole number from 0 to 16. Nothing was changed.' },
  machine_test_slots_invalid: { tech: () => 'machine change refused: test_slots must be a whole number from 0 to 16', plain: () => 'Test runs at once must be a whole number from 0 to 16. Nothing was changed.' },
  machine_change_empty: { tech: () => 'machine change refused: the body has none of name, engineer_slots, test_slots', plain: () => 'There was nothing to change. Send a new name or a number of tasks at once. Nothing was changed.' },
} satisfies Record<string, Template>;

/** The refusals of PATCH /api/machines/:id (rename a machine, set its slots). */
export const MACHINE_REFUSAL_CODES = ['refusal_machine_gone', 'machine_name_empty', 'machine_name_long', 'machine_slots_invalid', 'machine_test_slots_invalid', 'machine_change_empty'] as const satisfies readonly (keyof typeof MACHINES_WORDS_1 | keyof typeof MACHINES_WORDS_2)[];
