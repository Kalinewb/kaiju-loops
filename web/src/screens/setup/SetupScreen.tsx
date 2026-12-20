// Add a project. Only the heading and the Guided / All settings switch exist so far.
import { Link } from 'react-router-dom';
import { SetupViewSwitch } from '../../components/SetupViewSwitch.tsx';
import { Page } from '../Page.tsx';

export function SetupScreen() {
  return (
    <Page title="Add a project">
      <Link to="/now" className="inline-flex min-h-target items-center underline">Back to the app</Link>
      <SetupViewSwitch />
    </Page>
  );
}
