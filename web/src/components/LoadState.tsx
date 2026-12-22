// Shown while something has nothing to draw yet, or its last read failed: "Loading…", then what happened and the one fix.
// A page with several sections gives each a name ('the rules'), so it says which one is meant. UX: a failure says its cause and offers one fix.
import type { ReactNode } from 'react';
import { Button } from './Button.tsx';

export function LoadState({ error, onRetry, what, children }: { error: string | null; onRetry?: () => void; what?: string; children?: ReactNode }) {
  if (!error) return <div role="status" className="text-mut">{what ? `Loading ${what}…` : 'Loading…'}</div>;
  return (
    <div role="alert" className="box p-5">
      {what && <p className="font-medium">{`${what[0]!.toUpperCase()}${what.slice(1)} cannot be read.`}</p>}
      <p>{error}</p>
      {onRetry && <Button variant="plain" className="mt-3" onClick={onRetry}>Try again</Button>}
      {children}
    </div>
  );
}
