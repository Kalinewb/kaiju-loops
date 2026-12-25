// Wordings: what the routes for a computer doing the work refuse.
import { JOIN_CODE_MINUTES } from './machines.ts';
import type { Template } from './words-parts.ts';
import { text, count, attempt } from './words-parts.ts';

export const RUNNER_WORDS = {
  // What the runner prints in its computer's journal when the server refuses its token.
  runner_token_refused: { tech: () => "the server refused the runner's token (401); the runner keeps asking", plain: () => 'VibMngr does not accept the key of this computer any more, so it gets no work. Open Loops in VibMngr, then Machines, press "Add a machine" and run the new line on this computer.' },
  // What the runner prints when the server has not answered for a long time, and when it does again. `address` (plain) is
  // the server's address as the computer was given it, without any sign-in.
  runner_server_away: { tech: (p) => `no request to ${text(p.address, 'the server')} has been answered for 5 min (no connection, or 502, 503 or 504); the runner keeps trying`, plain: (p) => `VibMngr has not answered at ${text(p.address, 'the address it was given')} for 5 minutes. Check that this address is right, that VibMngr is running, and that this computer can reach it over the network. This computer keeps trying.` },
  runner_server_back: { tech: (p) => `${text(p.address, 'the server')} answers requests again`, plain: (p) => `VibMngr answers again at ${text(p.address, 'the address it was given')}.` },
  // What the runner says when something that is not VibMngr answers: a 404, or (`page`) a 2xx that is not VibMngr's data.
  // `address` as above.
  runner_wrong_address: { tech: (p) => `${text(p.address, 'the address')} ${p.page ? "answered with something that is not VibMngr's data" : "answered 404 to the runner's hello"}, so no VibMngr server is at this address or path`, plain: (p) => `Something answers at ${text(p.address, 'the address it was given')}, but it is not VibMngr. Check the address this computer was given.` },
  // What the runner says, before it sends anything, when the address it was given holds a user name or password.
  runner_address_sign_in: { tech: () => "the server address holds a user name or password, which fetch refuses; nothing was sent", plain: () => 'The address of VibMngr has a sign-in in it (a name or password before the "@"), and that cannot be used here. Take that part out, so that the address starts with http:// or https:// and goes straight on to the name of the computer, then run this again.' },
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
} satisfies Record<string, Template>;

/** The eight reasons the runner's job report routes refuse a request. */
export const RUNNER_REFUSAL_CODES = ['runner_job_not_yours', 'runner_job_not_handed', 'runner_error_not_text', 'runner_log_no_place', 'runner_log_bad_offset', 'runner_log_too_big', 'runner_log_gap', 'runner_log_full'] as const satisfies readonly (keyof typeof RUNNER_WORDS)[];
/** The one reason the read of a job's log refuses for the job (the missing place for logs is `runner_log_no_place`, listed in RUNNER_REFUSAL_CODES). */
export const JOB_LOG_REFUSAL_CODES = ['job_log_no_job'] as const satisfies readonly (keyof typeof RUNNER_WORDS)[];
/** The refusals of a result or an event the machine sent that cannot be read, and of a job whose task is gone. */
export const RUNNER_PARSE_REFUSAL_CODES = ['runner_result_bad', 'runner_event_bad', 'runner_job_task_gone'] as const satisfies readonly (keyof typeof RUNNER_WORDS)[];
/** The five static refusals of the runner's join route, its token check and its events route. */
export const RUNNER_ROUTE_REFUSAL_CODES = ['runner_join_needs_https', 'runner_join_too_many', 'runner_join_wrong_code', 'runner_token_no_machine', 'runner_events_bad_list'] as const satisfies readonly (keyof typeof RUNNER_WORDS)[];
/** The four refusals of a badly shaped body on the runner's join, hello, heartbeat and claim routes. */
export const RUNNER_BODY_REFUSAL_CODES = ['runner_join_bad_body', 'runner_hello_bad_body', 'runner_heartbeat_bad_body', 'runner_claim_bad_body'] as const satisfies readonly (keyof typeof RUNNER_WORDS)[];
