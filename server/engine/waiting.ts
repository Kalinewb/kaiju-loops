import type { PhaseSpec } from '../../shared/flow.ts';

/** A new task in triage waits for the product manager; the wait ends when the product manager takes it. */
export const WAITING_PM: PhaseSpec = { phase: 'waiting_start', cause: { code: 'waiting_pm', params: {} } };
