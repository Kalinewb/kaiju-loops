// Now: is it working, what is stuck, what needs me. Until a project exists it says so, and offers the one next step.
import { LinkButton } from '../../components/Button.tsx';
import { Button } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { clock, updateNow, useLive, useUpdated } from '../../lib/live.ts';
import { Page } from '../Page.tsx';

/** E-ink only: nothing refreshes by itself, so the screen says when it last did and offers "Update now". */
function UpdatedLine() {
  const at = useUpdated();
  return <p className="figures flex flex-wrap items-center gap-2">Updated {clock(at)} · <Button variant="plain" onClick={() => { void updateNow(); }}>Update now</Button></p>;
}

export function NowScreen() {
  const live = useLive();
  return (
    <Page title="Now">
      {live === 'manual' && <UpdatedLine />}
      <EmptyState title="No project yet." action={<LinkButton variant="filled" to="/setup">Add a project</LinkButton>}>
        Add a project and a team starts on it. What is stuck and what needs you will show here.
      </EmptyState>
    </Page>
  );
}
