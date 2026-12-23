// What "Confirm" shows (docs/PRODUCT.md "From idea to a working app", step 5): what would go into the plan from the mock
// and the promises, what of it is there already, and what is known about the usage (GET /api/projects/:id/confirm). Types only.
import type { AskedBy, PlanItemKind } from './plan.ts';

export interface ConfirmState {
  /** The project is still being set up and something is not in the plan yet. */
  can_confirm: boolean;
  /** 'not_ready' until the list of promises is written and still fits the mock. */
  state: 'not_ready' | 'ready' | 'confirmed';
  /** Empty while the state is 'not_ready'. `there` when the plan holds an item of this kind and text, or once a confirmation has put it in, also when it was changed or dropped since. */
  items: { kind: PlanItemKind; text: string; asked_by: AskedBy; there: boolean }[];
  /** How many of the items are not there yet. */
  missing: number;
  /** The estimate of the usage, or that there is none yet. */
  usage: { code: string; tech: string; plain: string };
}
