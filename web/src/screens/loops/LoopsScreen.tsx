// Loops: one card per project, then AI providers and machines.
import { LinkButton } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { Page } from '../Page.tsx';

export function LoopsScreen() {
  return (
    <Page title="Loops">
      <EmptyState title="No loops yet." action={<LinkButton variant="filled" to="/setup">Add a project</LinkButton>}>
        A loop is a team working on one project. Each project you add gets one.
      </EmptyState>
    </Page>
  );
}
