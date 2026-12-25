// Wordings: projects, Insights, Now, Ask, Needs you.
import type { Template } from './words-parts.ts';
import { attempt, count, project, since, sensitive, text } from './words-parts.ts';

/** What keeps a new project from being undone, beside goals, ideas and tasks. */
const KEPT_PROJECT = {
  plan: { tech: 'project refused: kept=plan, it has rows in plan_items', plain: 'This project already has a plan, so it was kept. Nothing was changed.' },
  areas: { tech: 'project refused: kept=areas, its rows in sensitive_areas were changed', plain: 'The sensitive areas of this project were changed, so it was kept. Nothing was undone.' },
  rules: { tech: 'project refused: kept=rules, its rows in assign_rules were changed', plain: 'The rules for who gets what were changed in this project, so it was kept. Nothing was undone.' },
  work: { tech: 'project refused: kept=work, rows that cannot be removed still point at it', plain: 'VibMngr already did work for this project, so it was kept. Nothing was changed.' },
  lessons: { tech: 'project refused: kept=lessons, it has rows in lessons', plain: 'A lesson was saved for this project, so it was kept. Nothing was changed.' },
  people: { tech: 'project refused: kept=people, its rows in people were changed', plain: 'The people of this project were changed, so it was kept. Nothing was undone.' },
  setup: { tech: 'project refused: kept=setup, a setup row in jobs is leased', plain: 'A computer is still working on the setup of this project, so it was kept. Nothing was changed. Try again when it is done.' },
};
export type KeptProject = keyof typeof KEPT_PROJECT;
const keptProject = (v: unknown) => (Object.hasOwn(KEPT_PROJECT, String(v)) ? KEPT_PROJECT[String(v) as KeptProject] : undefined);

export const PROJECTS_WORDS_1 = {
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
  // tech and plain: n (how many tasks an open question holds).
  idle_needs_you: {
    tech: (p) => `no ready task in a running loop · held by an open question: ${count(p.n) ?? 'unknown'}`,
    plain: (p) => {
      const n = count(p.n);
      const waits = n === undefined ? 'Something waits' : n === 1 ? '1 task waits' : `${n} tasks wait`;
      return `No task is ready to be built. ${waits} for your answer under "Needs you".`;
    },
  },
  idle_shaping: {
    tech: () => 'no ready task in a running loop, triage: the product manager is at work',
    plain: () => 'No task is ready to be built yet. The product manager is shaping the next one.',
  },
  // tech: other.  plain: otherTitle.
  idle_shaping_stopped: {
    tech: (p) => `no ready task in a running loop, triage stopped: ${text(p.other, 'a task')}`,
    plain: (p) => `The product manager has stopped trying to shape ${p.otherTitle ? `"${text(p.otherTitle, '')}"` : 'a task'}. Open that task to see why and what to do.`,
  },
  waiting_nothing: {
    tech: () => 'nothing waiting',
    plain: () => 'Nothing is waiting.',
  },
} satisfies Record<string, Template>;

export const PROJECTS_WORDS_2 = {
  // The Needs you routes refused a change. Nothing was changed in any of these.
  question_not_there: { tech: () => 'question refused: no question has this id', plain: () => 'That question is not there any more, so nothing was changed. Reload the page to see what needs you.' },
  question_already_answered: { tech: () => "question refused: the question's state is answered, not open", plain: () => 'This question was already answered, so nothing was changed.' },
  question_already_dismissed: { tech: () => "question refused: the question's state is dismissed, not open", plain: () => 'This question was already dismissed, so nothing was changed.' },
  question_no_choice: { tech: () => 'question refused: the answer body has no choice, or the choice is not a non-empty string', plain: () => 'No answer was sent, so nothing was changed. Use one of the buttons on the question.' },
  question_wrong_choice: { tech: () => "question refused: the choice matches no label in the question's choices", plain: () => 'That is not one of the answers to this question, so nothing was changed. Use one of the buttons on the question.' },
} satisfies Record<string, Template>;

export const PROJECTS_WORDS_3 = {
  question_holds_task: { tech: () => "question refused: dismiss on a question whose task is in stage held and whose choices include retry, drop or approve", plain: () => 'A task is on hold until you answer this, so it cannot be dismissed. Nothing was changed. Choose one of the answers instead.' },
} satisfies Record<string, Template>;

export const PROJECTS_WORDS_4 = {
  insights_bad_since: { tech: () => 'insights refused: since is not a whole number of milliseconds, or is later than now', plain: () => 'VibMngr could not tell where to start counting. Choose a start again. If a program asked, it must send the start as a whole number of milliseconds, not later than now.' },
  insights_project_gone: { tech: () => 'insights refused: the project query matches no project id or key', plain: () => 'This project is not in VibMngr any more. Choose another one.' },
  insights_bad_zone: { tech: () => 'insights refused: tz is not a time zone name that Intl.DateTimeFormat accepts', plain: () => 'VibMngr does not know that time zone, so it cannot tell where each day starts. Choose a time zone from the list.' },
  now_bad_since: { tech: () => 'now refused: since is not a whole number of milliseconds within the valid date range', plain: () => 'VibMngr could not tell when your day began, so it cannot say what was merged today. Reload the page. If a program asked, it must send the start of the day as a whole number of milliseconds.' },
} satisfies Record<string, Template>;

export const PROJECTS_WORDS_5 = {
  ask_bad_question: { tech: () => 'ask refused: q is not waiting, merged or failed', plain: () => 'VibMngr can answer three questions so far: why tasks are waiting, what merged today and what failed today. Nothing was changed.' },
} satisfies Record<string, Template>;

export const PROJECTS_WORDS_6 = {
  // Said in a setting's own note while its box holds text whose save failed.
  setting_not_saved: { tech: () => 'not saved: the box holds typed text, the stored value is unchanged', plain: () => 'This is not saved. What you typed is still here, so you can change it or try again.' },
  // The guided steps stayed on a step and were told no reason. again: a choice went back; button: what to press (plain).
  setup_not_saved: {
    tech: (p) => `not saved: a save got no answer or was refused without a reason, ${p.again ? 'make the change again and ' : ''}press ${text(p.button, 'Next')}`,
    plain: (p) => `That could not be saved. Check the connection${p.again ? ', make the change again' : ''} and press ${text(p.button, 'Next')}.`,
  },
  // kept: what kept the project (a key of KEPT_PROJECT). Without it: goals, ideas or tasks.
  project_has_work: {
    tech: (p) => keptProject(p.kept)?.tech ?? 'project refused: it holds goals, ideas, tasks, people or sensitive areas, or its rows cannot be removed',
    plain: (p) => keptProject(p.kept)?.plain ?? 'This project already has goals, ideas or tasks, so it was kept. Nothing was changed.',
  },
  // plain: name (the first such loop).
  project_has_loop: {
    tech: () => 'project refused: it has a loop the owner added or changed',
    plain: (p) => `You added or changed ${text(p.name, '') ? `the loop "${text(p.name, '')}"` : 'a loop'} in this project, so it was kept. Nothing was changed.`,
  },
  project_needs_repo: { tech: () => 'project finish refused: repo_url is empty', plain: () => 'Say where the code is before you finish: add the web address of the repository, or the folder on the machine. Nothing was changed.' },
  project_needs_name: { tech: () => 'project finish refused: name is empty or still the draft name', plain: () => 'Give the project a name before you finish. Nothing was changed.' },
  // The page says it before anything is sent, when there is no draft yet.
  project_nothing_to_finish: { tech: () => 'not finished: there is no draft project to finish yet', plain: () => 'Fill in where the code is and a name first.' },
  project_move_busy: { tech: () => 'project change refused: machine_id, repo_url or main_branch while an attempt is open', plain: () => 'A task of this project is being worked on, or waits for your OK. Stop the loop on Loops, let the started tasks finish and answer any question, then change this. Nothing was changed.' },
  project_move_testing: { tech: () => 'project change refused: machine_id, repo_url or main_branch while a batch, bisect or deploy job is leased', plain: () => 'The tests of this project are running, or it is being deployed. Wait until that is done, then change this. Nothing was changed.' },
  project_key_taken: { tech: () => 'project undo refused: another project holds the key of the row to write back', plain: () => 'Another project now uses the short name that this one had, so this cannot be undone. Nothing was changed.' },
  project_sample_machine: { tech: () => 'project change refused: machine_id is a sample machine and the project is not a sample project', plain: () => 'This is a sample machine. It only does made-up work, so your project cannot run on it. Choose a computer of your own, or add one on the Machines page. Nothing was changed.' },
} satisfies Record<string, Template>;

/** The six reasons the Needs you routes refuse a change. */
export const QUESTION_REFUSAL_CODES = ['question_not_there', 'question_already_answered', 'question_already_dismissed', 'question_no_choice', 'question_wrong_choice', 'question_holds_task'] as const satisfies readonly (keyof typeof PROJECTS_WORDS_1 | keyof typeof PROJECTS_WORDS_2 | keyof typeof PROJECTS_WORDS_3 | keyof typeof PROJECTS_WORDS_4 | keyof typeof PROJECTS_WORDS_5 | keyof typeof PROJECTS_WORDS_6)[];
/** The four reasons the Insights and Now routes refuse what was asked. */
export const INSIGHTS_NOW_REFUSAL_CODES = ['insights_bad_since', 'insights_project_gone', 'insights_bad_zone', 'now_bad_since'] as const satisfies readonly (keyof typeof PROJECTS_WORDS_1 | keyof typeof PROJECTS_WORDS_2 | keyof typeof PROJECTS_WORDS_3 | keyof typeof PROJECTS_WORDS_4 | keyof typeof PROJECTS_WORDS_5 | keyof typeof PROJECTS_WORDS_6)[];
/** The reasons the project routes refuse (a refused change carries the schema's own code, not one of these). */
export const PROJECT_REFUSAL_CODES = ['project_has_work', 'project_needs_repo', 'project_needs_name'] as const satisfies readonly (keyof typeof PROJECTS_WORDS_1 | keyof typeof PROJECTS_WORDS_2 | keyof typeof PROJECTS_WORDS_3 | keyof typeof PROJECTS_WORDS_4 | keyof typeof PROJECTS_WORDS_5 | keyof typeof PROJECTS_WORDS_6)[];
