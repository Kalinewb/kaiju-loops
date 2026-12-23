// The app: which state it is in (starting, signed in, signed out, offline, login ran out), and when signed in the shell:
// top bar, the page, the phone's bottom bar and at most one panel (Idea, Feedback or View).
import { useEffect, useRef, useState } from 'react';
import { startState } from '../lib/connection.ts';
import { afterUnauthorized, keysOnlyForLogin } from '../lib/login-expiry.ts';
import type { AppState } from '../lib/login-expiry.ts';
import { ApiError, api, readAgain, setLoggedOutHandler, setUnauthorizedHandler } from '../lib/api.ts';
import { paintAppearance, getAppearance } from '../lib/appearance.ts';
import { openStream, closeStream, onStream } from '../lib/stream.ts';
import { reloadMe, setMe } from '../lib/me.ts';
import { useLive } from '../lib/live.ts';
import { refreshAll } from '../lib/resource.ts';
import { clearToasts } from '../lib/toast.ts';
import { useNarrow } from '../lib/narrow.ts';
import { cx } from '../lib/ui.ts';
import { Button } from '../components/Button.tsx';
import { LoadState } from '../components/LoadState.tsx';
import { ToastHost } from '../components/Toast.tsx';
import { KeepUnderLogin } from './KeepUnderLogin.tsx';
import { Login } from './Login.tsx';
import { TopBar } from './TopBar.tsx';
import type { PanelName } from './TopBar.tsx';
import { PhoneNav } from './PhoneNav.tsx';
import { ViewPanel } from './ViewPanel.tsx';
import { IdeaPanel } from './IdeaPanel.tsx';
import { FeedbackPanel } from './FeedbackPanel.tsx';
import { AppRoutes, BackGuard } from './router.tsx';

function Offline({ onRetry }: { onRetry: () => Promise<void> }) {
  const [busy, setBusy] = useState(false); const [failed, setFailed] = useState(false);
  const retry = async () => { setBusy(true); setFailed(false); await onRetry(); setBusy(false); setFailed(true); };
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="box w-full max-w-sm space-y-4 p-6">
        <h1 className="text-xl">Can't reach VibMngr</h1>
        <ul className="list-disc space-y-1 pl-5">
          <li>Check that this device is online.</li>
          <li>If VibMngr only works on your home network or a VPN, connect to that first.</li>
          <li>Check that the machine that runs it is on. After an update or restart, wait a minute.</li>
        </ul>
        <Button variant="filled" className="w-full" disabled={busy} onClick={retry}>{busy ? 'Trying…' : 'Try again'}</Button>
        <p role="status" className="text-sm text-mut">{failed && 'Still no connection. Check the points above, then try again.'}</p>
      </div>
    </main>
  );
}

function Shell() {
  const [open, setOpen] = useState<PanelName | null>(null);
  const narrow = useNarrow();
  // Only one panel is open at a time: opening one replaces another, pressing its own button closes it.
  const toggle = (p: PanelName) => setOpen((now) => (now === p ? null : p));
  const close = () => setOpen(null);
  return (
    <div className={cx('min-h-screen', narrow && 'pb-[calc(var(--spacing-bar)+var(--spacing-fab)+2rem)]')}>
      <BackGuard />
      <TopBar open={open} onToggle={toggle} />
      <main id="main" tabIndex={-1} className="mx-auto max-w-[90rem] p-4 outline-none">
        <AppRoutes />
      </main>
      {narrow && <PhoneNav ideaOpen={open === 'idea'} onIdea={() => toggle('idea')} />}
      {open === 'idea' && <IdeaPanel key="idea" onClose={close} />}
      {open === 'feedback' && <FeedbackPanel key="feedback" onClose={close} />}
      {open === 'view' && <ViewPanel key="view" onClose={close} />}
    </div>
  );
}

export function App() {
  const [state, setState] = useState<AppState>('loading');
  const live = useLive();
  const check = async () => {
    // The server answers GET /api/me with the person, or 401 when nobody is signed in.
    setState(await startState(async () => { setMe(await api.me()); return { loggedIn: true }; }));
  };
  const loggedOut = useRef(false);
  loggedOut.current = state === 'expired';
  useEffect(() => {
    paintAppearance(getAppearance());
    setUnauthorizedHandler(() => setState(afterUnauthorized));
    // Logged out on purpose: the screens go, and so do the messages about them, with their Undo.
    setLoggedOutHandler(() => { clearToasts(); setState('out'); });
    // Registered before any screen's own keys, so it runs first.
    const stop = keysOnlyForLogin(window, () => loggedOut.current);
    void check();
    return stop;
  }, []);
  // The live connection: only while signed in, and never in E-ink (which waits for "Update now").
  useEffect(() => {
    if (state !== 'in' || live !== 'live') return;
    openStream();
    return closeStream;
  }, [state, live]);
  // Switching to E-ink reads the screen once, so that "Updated" starts from now. Opening in E-ink has just read it.
  const liveBefore = useRef(live);
  useEffect(() => {
    const before = liveBefore.current;
    liveBefore.current = live;
    if (state === 'in' && before === 'live' && live === 'manual') refreshAll();
  }, [state, live]);
  // Another device changed a preference: read it again.
  useEffect(() => onStream((m) => { if (m?.topic === 'prefs') void reloadMe(); }), []);

  let body;
  if (state === 'loading') body = <div className="p-8"><LoadState error={null} /></div>;
  else if (state === 'offline') body = <Offline onRetry={check} />;
  else if (state === 'out') body = <Login onDone={() => { void check().then(readAgain); }} />;
  else {
    // The login ran out during use: the screens stay, hidden, with what was typed (KeepUnderLogin.tsx).
    const expired = state === 'expired';
    body = (
      <KeepUnderLogin out={expired} login={<Login ranOut onDone={() => { void check().then(readAgain); }} />}>
        <Shell />
      </KeepUnderLogin>
    );
  }
  return <>{body}<ToastHost /></>;
}
