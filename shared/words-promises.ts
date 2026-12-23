// Wordings: the promises, going back and confirming.
import type { Template } from './words-parts.ts';
import { text, count, plural, project, since } from './words-parts.ts';

export const PROMISES_WORDS = {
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
} satisfies Record<string, Template>;
