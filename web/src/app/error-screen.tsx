// What a page that crashes while being drawn shows instead of a blank screen (UX: the worst moment: its cause and one fix).
import { Component } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CRASHED, WORKING, clearsCrash } from '../lib/crash.ts';
import type { CrashState } from '../lib/crash.ts';
import { Button } from '../components/Button.tsx';
import { useTabTitle } from '../lib/ui.ts';

function CrashScreen() {
  useTabTitle('Stopped working');
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="box w-full max-w-sm space-y-4 p-6">
        <div className="text-lg font-semibold">VibMngr</div>
        <div role="alert" className="space-y-2">
          <h1 className="text-xl">This page stopped working</h1>
          <p className="text-mut">Something went wrong while showing it. What you had already saved is still there.</p>
          <p>Reload the page to try again. If you were typing something that was not saved, you may need to type it again.</p>
        </div>
        <Button variant="filled" className="w-full" autoFocus onClick={() => location.reload()}>Reload page</Button>
        {/* An installed app has no Back button, so there has to be a way to another page from here. */}
        <Link to="/now" className="flex min-h-target items-center justify-center text-center underline">Still not working? Go to Now</Link>
      </div>
    </main>
  );
}

/** React only offers error boundaries as classes. `visit` is different for every move between pages. */
export class CrashCatcher extends Component<{ visit: string; children: ReactNode; fallback?: ReactNode }, CrashState> {
  state: CrashState = WORKING;
  static getDerivedStateFromError(): CrashState { return CRASHED; }
  componentDidUpdate(previous: { visit: string }, before: CrashState) {
    if (clearsCrash(before, previous.visit, this.props.visit)) this.setState(WORKING);
  }
  render() {
    if (!this.state.crashed) return this.props.children;
    return this.props.fallback === undefined ? <CrashScreen /> : this.props.fallback;
  }
}

/** Goes around the whole app, inside the router. */
export function ErrorBoundary({ children }: { children: ReactNode }) {
  return <CrashCatcher visit={useLocation().key}>{children}</CrashCatcher>;
}
