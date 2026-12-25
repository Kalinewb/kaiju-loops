// Account, opened from the View panel: links to the password, the safety copies and the access tokens, each on a page
// of its own, and Log out. Not one of the four places.
import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/Button.tsx';
import { PageLinks } from '../../components/PageLinks.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { Said } from '../../components/Words.tsx';
import { api, bothWords, rereadIfUnanswered } from '../../lib/api.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';
import { Page } from '../Page.tsx';
import { AccessTokens } from './AccessTokens.tsx';
import { PasswordForm } from './PasswordForm.tsx';
import { SafetyCopies } from './SafetyCopies.tsx';
import type { Backups } from './SafetyCopies.tsx';

const TOPICS = ['loops'] as const;

/** No dialog: logging in again is all it takes to come back. When it works, App takes the screens away. */
function LogOut() {
  const [failed, setFailed] = useState<ReturnType<typeof bothWords> | null>(null);
  const [busy, once] = useOnce();
  const savingId = useId();
  const logOut = () => once(async () => {
    setFailed(null);
    // Without an answer the login may have ended: reading again then brings the login page.
    try { await api.logout(); } catch (x) { setFailed(bothWords(x)); rereadIfUnanswered(x); }
  });
  return (
    <section aria-labelledby="account-log-out" className="space-y-3">
      <h2 id="account-log-out" className="text-xl">Log out</h2>
      <p>You need your password to come back. The loops keep working.</p>
      {failed && <p role="alert" className="text-bad"><Said {...failed} /></p>}
      {busy && <Saving id={savingId} />}
      <Button {...offWhile(busy, savingId)} onClick={() => void logOut()}>Log out</Button>
    </section>
  );
}

export function AccountScreen() {
  const { data, reload } = useResource<Backups>('/api/backups', TOPICS);
  // A message may have been missed since an earlier visit, so an answer kept from then is read again.
  useEffect(() => { if (data) reload(); }, []);
  // The one thing that is wrong is said where the way to it is (Von Restorff); until then the ordinary line stands.
  const failed = !!data?.last_error;
  return (
    <Page title="Account">
      <div className="space-y-8">
        <PageLinks label="More about your account" links={[
          { to: '/account/password', title: 'Password', line: 'Change the password you log in with.' },
          { to: '/account/copies', title: 'Safety copies', line: failed ? 'The last daily copy did not work.' : 'Copies of your data, made every day.', warn: failed },
          { to: '/account/tokens', title: 'Access tokens', line: 'Let another program or a script work with VibMngr for you.' },
        ]} />
        <LogOut />
      </div>
    </Page>
  );
}

/** One of the three pages behind Account: the way back and one section. */
function SubPage({ children }: { children: ReactNode }) {
  // The link that led here may have been far down its page; this one starts at its heading.
  useEffect(() => { window.scrollTo(0, 0); }, []);
  return (
    <Page title="Account">
      <Link to="/account" className="inline-flex min-h-target items-center underline">Back to Account</Link>
      {children}
    </Page>
  );
}

export function AccountPasswordScreen() {
  return (
    <SubPage>
      <section aria-labelledby="account-password" className="space-y-3">
        <h2 id="account-password" className="text-xl">Password</h2>
        <PasswordForm />
      </section>
    </SubPage>
  );
}

export function AccountCopiesScreen() {
  return <SubPage><SafetyCopies /></SubPage>;
}

export function AccountTokensScreen() {
  return <SubPage><AccessTokens /></SubPage>;
}
