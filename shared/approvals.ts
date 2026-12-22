// What waits for the owner's OK in a project: the owner's choice of kinds, and the rule that says
// whether one change holds one of them. Pure: no I/O, no words (the words come with the wiring).
import type { Risk } from './risk.ts';

export const APPROVAL_KINDS = ['every_change', 'high_risk', 'sensitive_area'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/** What a project starts with: only high-risk changes wait. */
export const DEFAULT_APPROVALS: readonly ApprovalKind[] = ['high_risk'];

/**
 * Reads the stored choice (JSON text or an already parsed value). Known kinds come back in the order of
 * APPROVAL_KINDS, once each. Damage (not JSON, not a list, only unknown words) gives the default, so a
 * broken choice never switches approvals off; an empty list is the owner's choice of "off".
 */
export function readApprovals(stored: unknown): ApprovalKind[] {
  let value = stored;
  if (typeof stored === 'string') {
    try {
      value = JSON.parse(stored);
    } catch {
      return [...DEFAULT_APPROVALS];
    }
  }
  if (!Array.isArray(value)) return [...DEFAULT_APPROVALS];
  if (value.length === 0) return [];
  const known = APPROVAL_KINDS.filter((k) => value.includes(k));
  return known.length > 0 ? known : [...DEFAULT_APPROVALS];
}

/** The first chosen kind that holds for this change, or null when the change needs no OK. */
export function needsApproval(
  kinds: readonly ApprovalKind[],
  change: { risk: Risk; sensitive: boolean },
): ApprovalKind | null {
  if (kinds.includes('every_change')) return 'every_change';
  if (kinds.includes('high_risk') && change.risk === 'high') return 'high_risk';
  if (kinds.includes('sensitive_area') && change.sensitive) return 'sensitive_area';
  return null;
}
