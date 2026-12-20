// One project's loop. Only the heading and the Guided / All settings switch exist so far.
import { Link, useParams } from 'react-router-dom';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { Page } from '../Page.tsx';

export function LoopScreen() {
  const { project = '' } = useParams();
  return (
    <Page title={`${project} · loop`}>
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
    </Page>
  );
}
