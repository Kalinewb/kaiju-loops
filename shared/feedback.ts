// What the Idea and Feedback panels may choose from: GET /api/feedback/choices. Types only.

/** The most tasks the "A task I pick" list holds. */
export const CHOICE_TASKS_MAX = 50;

export interface ChoiceProject { id: string; name: string }
/** `id` is the task's own id (for example "N-12"), which is what the panel sends back. */
export interface ChoiceTask { id: string; title: string }

export interface FeedbackChoices {
  projects: ChoiceProject[];
  /** Ready, building, in tests, in review, merging or merged tasks, newest change first. */
  tasks: ChoiceTask[];
  /** The task "The last change" means, or null while nothing has merged. */
  last: ChoiceTask | null;
}
