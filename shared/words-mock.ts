// Wordings: the mock.
import type { Template } from './words-parts.ts';
import { text, project, since } from './words-parts.ts';

export const MOCK_WORDS = {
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
} satisfies Record<string, Template>;
