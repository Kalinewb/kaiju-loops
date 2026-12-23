// How a task is handled: the eight steps, the ways back and two notes. UX: help in the app, not in a manual, drawn as
// the line a task moves along (Mental Model). The words never change, so the page reads nothing from the server.
import { Link } from 'react-router-dom';
import { TASK_FLOW_TITLE, TASK_NOTES, TASK_STEPS, TASK_WAYS_BACK } from '../../../../shared/task-flow.ts';
import { Page } from '../Page.tsx';

// The line from the step before: from above while the steps are one column, from the left once all eight stand beside
// each other, at 80rem. It is one border width longer than the gap, so it reaches the box before and not only its edge.
const JOIN = 'absolute -top-[calc(1rem+var(--bw))] left-1/2 h-[calc(1rem+var(--bw))] border-l border-field min-[80rem]:top-1/2 min-[80rem]:-left-[calc(1rem+var(--bw))] min-[80rem]:h-0 min-[80rem]:w-[calc(1rem+var(--bw))] min-[80rem]:border-t min-[80rem]:border-l-0';

// The ways back, from 80rem on: the same eight columns as the steps, each box with a line to the step it returns to.
// The gap above them is --back-gap, and the lines are measured from it. A box is two columns and one gap wide, so the
// middle of one of its columns is a quarter of the box less a quarter of the 1rem column gap in from that side.
const UP = 'absolute hidden border-l border-field min-[80rem]:block -top-[calc(var(--back-gap)+var(--bw))] h-[calc(var(--back-gap)+var(--bw))]';
const HEAD = 'absolute hidden size-2 rotate-45 border-l border-t border-field min-[80rem]:block -top-[calc(var(--back-gap)+var(--bw)-0.1rem)]';
// Half the gap up from column 6, then left over two columns to the arrow into Build.
const ELBOW = 'absolute hidden border-r border-t border-field min-[80rem]:block -top-[calc(var(--back-gap)/2+var(--bw))] h-[calc(var(--back-gap)/2+var(--bw))] right-[calc(75%+0.25rem)] w-[calc(100%+1rem+3*var(--bw))]';

// In the order of TASK_WAYS_BACK: where each box stands, and its lines.
const WAY_PLACES = [
  // Failed: under columns 4 and 5, up to Build in column 4.
  { box: 'min-[80rem]:col-start-4', lines: [`${UP} left-[calc(25%-0.25rem-var(--bw))]`, `${HEAD} left-[calc(25%-0.5rem-var(--bw)/2)]`] },
  // Still failing: under columns 6 and 7, joining the arrow into Build.
  { box: 'min-[80rem]:col-start-6', lines: [ELBOW] },
  // Unclear or risky: under columns 2 and 3, up to Queue in column 3.
  { box: 'min-[80rem]:col-start-2', lines: [`${UP} right-[calc(25%-0.25rem-var(--bw))]`, `${HEAD} right-[calc(25%-0.5rem-var(--bw)/2)]`] },
];

export function TaskFlowScreen() {
  return (
    <Page title={TASK_FLOW_TITLE}>
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to Now</Link>
      <ol aria-label="Steps" className="grid gap-4 wide:max-w-[40rem] min-[80rem]:max-w-none min-[80rem]:grid-cols-8">
        {TASK_STEPS.map((step, i) => (
          <li key={step.name} className="box relative min-w-0 p-3 [overflow-wrap:anywhere]">
            {i > 0 && <span aria-hidden="true" className={JOIN} />}
            <strong className="block">{step.name}</strong>
            <span className="block text-sm text-mut">{step.line}</span>
          </li>
        ))}
      </ol>
      <ul aria-label="Ways back" className="grid gap-4 wide:grid-cols-3 min-[80rem]:mt-(--back-gap) min-[80rem]:grid-cols-8 min-[80rem]:[--back-gap:2rem]">
        {TASK_WAYS_BACK.map((way, i) => (
          <li key={way.text} className={`box relative min-w-0 p-3 [overflow-wrap:anywhere] min-[80rem]:col-span-2 min-[80rem]:row-start-1 ${WAY_PLACES[i].box}`}>
            {WAY_PLACES[i].lines.map((line) => <span key={line} aria-hidden="true" className={line} />)}
            <span className="block">{way.text}</span>
            <span className="block text-sm text-mut">Returns to {way.to}</span>
          </li>
        ))}
      </ul>
      {TASK_NOTES.map((note) => <p key={note} className="text-sm text-mut">{note}</p>)}
    </Page>
  );
}
