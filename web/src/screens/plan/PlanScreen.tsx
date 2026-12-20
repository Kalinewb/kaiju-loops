// Plan: steering by goals and ideas, not by single tasks.
import { EmptyState } from '../../components/EmptyState.tsx';
import { Page } from '../Page.tsx';

export function PlanScreen() {
  return (
    <Page title="Plan">
      <EmptyState title="Nothing to plan yet.">Your goals in order, the queue of next tasks and the ideas you typed will appear here.</EmptyState>
    </Page>
  );
}
