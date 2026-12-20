// Insights: figures that answer a question, each with how much data it rests on.
import { EmptyState } from '../../components/EmptyState.tsx';
import { Page } from '../Page.tsx';

export function InsightsScreen() {
  return (
    <Page title="Insights">
      <EmptyState title="No figures yet.">Charts will appear here once a loop has run, each titled with the question it answers: what merged, why attempts fail and where the money goes.</EmptyState>
    </Page>
  );
}
