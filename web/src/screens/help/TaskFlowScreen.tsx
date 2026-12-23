// How a task is handled: the eight steps, the ways back and two notes. UX: help in the app, not in a manual, drawn as
// the line a task moves along (Mental Model). The words never change, so the page reads nothing from the server.
import { Link } from 'react-router-dom';
import { TASK_FLOW_TITLE, TASK_NOTES, TASK_STEPS, TASK_WAYS_BACK } from '../../../../shared/task-flow.ts';
import { Page } from '../Page.tsx';

// The line from the step before: from above on a phone, from the left on a wide screen.
const JOIN = 'absolute -top-4 left-1/2 h-4 border-l border-field wide:top-1/2 wide:-left-4 wide:h-0 wide:w-4 wide:border-t wide:border-l-0';

export function TaskFlowScreen() {
  return (
    <Page title={TASK_FLOW_TITLE}>
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to Now</Link>
      <ol aria-label="Steps" className="grid gap-4 wide:grid-cols-4 min-[80rem]:grid-cols-8">
        {TASK_STEPS.map((step, i) => (
          <li key={step.name} className="box relative min-w-0 p-3 [overflow-wrap:anywhere]">
            {i > 0 && <span aria-hidden="true" className={JOIN} />}
            <strong className="block">{step.name}</strong>
            <span className="block text-sm text-mut">{step.line}</span>
          </li>
        ))}
      </ol>
      <ul aria-label="Ways back" className="grid gap-4 wide:grid-cols-3">
        {TASK_WAYS_BACK.map((way) => (
          <li key={way.text} className="box min-w-0 p-3 [overflow-wrap:anywhere]">
            <span className="block">{way.text}</span>
            <span className="block text-sm text-mut">Returns to {way.to}</span>
          </li>
        ))}
      </ul>
      {TASK_NOTES.map((note) => <p key={note} className="text-sm text-mut">{note}</p>)}
    </Page>
  );
}
