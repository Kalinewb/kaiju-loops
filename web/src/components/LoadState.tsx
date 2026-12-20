// Shown while a page has nothing yet: "Loading…", then what happened and the one fix. UX: a failure says its cause and offers one fix.
import type { ReactNode } from 'react';
import { Button } from './Button.tsx';

export function LoadState({ error, onRetry, children }: { error: string | null; onRetry?: () => void; children?: ReactNode }) {
  if (!error) return <div role="status" className="text-mut">Loading…</div>;
  return (
    <div role="alert" className="box p-5">
      <p>{error}</p>
      {onRetry && <Button variant="plain" className="mt-3" onClick={onRetry}>Try again</Button>}
      {children}
    </div>
  );
}
