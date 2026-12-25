// Wordings: reading a project.
import type { Template } from './words-parts.ts';
import { text, count, jobGone, jobQueued } from './words-parts.ts';

const READ_GONE = jobGone('project read', 'the code was not read', { failed: 'Something went wrong while the code was read, so nothing was filled in. Try again.' });
const READ_QUEUED = jobQueued('project read', 'The code is read when it is back.', 'The code is read when one is free.');

export const READ_WORDS = {
  // The repository reader's answer was refused (KL-039). One fixed sentence each; nothing the model wrote is ever put in. No params.
  read_unreadable: { tech: () => 'setup read refused: the answer is not an object with exactly the schema keys', plain: () => 'The reading of the project could not be understood, so nothing was filled in.' },
  read_text: { tech: () => 'setup read refused: tools, how_to_test, release, activity or stage_why is not a string of 1 to 200 characters on one line', plain: () => 'The reading of the project had a description that was missing, too long or not on one line, so nothing was filled in.' },
  read_checks: { tech: () => 'setup read refused: checks is not 1 to 8 objects of exactly cmd and expect, with a one-line cmd of at most 500 characters and an expect of exit0 or contains:', plain: () => 'The reading of the project had checks that could not be used, so nothing was filled in.' },
  read_stage: { tech: () => 'setup read refused: stage is not prototype, development or maintained', plain: () => 'The reading of the project did not say how far along it is in a way that could be used, so nothing was filled in.' },
  read_areas: { tech: () => 'setup read refused: sensitive_areas is not at most 20 safe paths inside the repository', plain: () => 'The reading of the project listed sensitive files or folders that could not be used, so nothing was filled in.' },
  read_install: { tech: () => 'setup read refused: install is not a string of at most 300 characters on one line without control characters', plain: () => 'The reading of the project had a way to install its packages that could not be used, so nothing was filled in.' },
  read_team: { tech: () => 'setup read refused: preset is not the id of a built-in team', plain: () => 'The reading of the project suggested a team that does not exist, so nothing was filled in.' },
  // A line of the reading that Simple mode does not show as it is (web/src/screens/setup/ReadProject.tsx). tech: line.
  read_line_technical: { tech: (p) => text(p.line, 'no line given'), plain: () => 'This was only described in technical words.' },
  // ---------- reading a project's code for its setup (server/engine/read-job.ts, server/routes/project-read.ts) ----------
  // Why it was not asked for. No params.
  read_project_ready: { tech: () => 'project read refused: the project setup is already finished', plain: () => 'This project is already set up, so its code is not read for the setup. Nothing was changed.' },
  read_needs_repo: { tech: () => 'project read refused: repo_url is empty', plain: () => 'Say where the code is first: add its address, then try again. Nothing was changed.' },
  read_running: { tech: () => 'project read refused: a read job is leased to a machine', plain: () => 'The code is still being read. Wait for that to finish, then ask again. Nothing was changed.' },
  read_no_machine: { tech: () => 'project read refused: no usable machine is ready or running (only the project\'s own, when it names one)', plain: () => 'The computer that would read the code is not connected right now. Connect one or wake it, then try again. Nothing was spent.' },
  read_no_provider: { tech: () => 'project read refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then try again. Nothing was spent.' },
  // Using the sensitive files it found (server/engine/found-areas.ts). found_areas_added: count (how many areas were added, more than one when the usual ones came too).
  read_no_areas: { tech: () => 'areas refused: no finished reading of this address names a sensitive path', plain: () => 'No files that need extra care were found in this project. Nothing was changed.' },
  found_areas_added: { tech: (p) => `areas added from the reading: ${count(p.count) ?? 1}`, plain: (p) => `Added. These files now get extra care.${(count(p.count) ?? 1) > 1 ? ' The usual areas were added as well.' : ''}` },
  found_areas_there: { tech: () => 'areas unchanged: the project\'s areas already hold every found path', plain: () => 'These files already get extra care.' },
  found_areas_more: { tech: () => 'found paths added to the area made from an earlier reading', plain: () => 'Added. The new files now get extra care too.' },
  found_areas_full: { tech: () => 'areas unchanged: that area would hold more than 20 paths', plain: () => 'The area for these files is full, so nothing was added. Add the new files as another area under Sensitive areas on the Checks and approvals page.' },
  // Why it gave nothing. tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain.
  read_no_code: { tech: (p) => `project read job failed: ${text(p.detail, 'no detail given')}`, plain: () => 'The code could not be read on the computer. Check that the address is right and that the computer may open it, then try again.' },
  read_failed: READ_GONE.failed,
  read_machine: READ_GONE.machine,
  read_lost: READ_GONE.lost,
  read_limit: READ_GONE.limit,
  // Why a queued reading has not been picked up.  tech: machineName, since.  plain: machineName, since.
  read_wait_machine: READ_QUEUED.machine,
  read_wait_slots: READ_QUEUED.slots,
  read_wait_pickup: READ_QUEUED.pickup,
} satisfies Record<string, Template>;
