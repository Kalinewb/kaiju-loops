// Words of the start talk that the server and the screen must spell alike.

/** The most one round of questions may take. The page names it, in minutes. */
export const START_MAX_SECONDS = 180;

/**
 * The button that leaves a question to the app, and what is stored as the answer's text so that it can be read. The text
 * alone means nothing, because a person may type it: only `decide` on the answer says that the app chooses.
 */
export const DECIDE_FOR_ME = 'Decide for me';

/** One answer as the page sends it: typed text, or the choice left to the app. */
export type SentAnswer = string | { decide: true };

/** A question with its answer as it is stored. `decide` is there only when the choice was left to the app. */
export interface Answered { question: string; answer: string; decide?: true }
