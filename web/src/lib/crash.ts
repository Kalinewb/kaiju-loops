// What the app remembers when a page crashes while being drawn. error-screen.tsx shows the screen.

/** Only that it happened: the error itself is not kept, so it can never end up on screen. */
export interface CrashState { crashed: boolean }

export const WORKING: CrashState = { crashed: false };
export const CRASHED: CrashState = { crashed: true };

/**
 * Moving to another page clears an error that was already showing. It must have been showing before the
 * move: when the move itself opens a page that crashes, clearing would only draw that page again.
 */
export const clearsCrash = (before: CrashState, fromVisit: string, toVisit: string) => before.crashed && fromVisit !== toVisit;
