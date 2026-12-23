// Wordings: choosing a look.
import type { Template } from './words-parts.ts';
import { text, count, project, since } from './words-parts.ts';

export const LOOKS_WORDS = {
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
} satisfies Record<string, Template>;
