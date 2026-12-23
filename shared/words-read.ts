// Wordings: reading a project.
import type { Template } from './words-parts.ts';
import { text, project, since, sensitive } from './words-parts.ts';

export const READ_WORDS = {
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
} satisfies Record<string, Template>;
