// Account, opened from the View panel: change the password, and log out. Not one of the four places.
import { useId, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { Saving, offWhile } from '../../components/Saving.tsx';
import { Said } from '../../components/Words.tsx';
import { api, bothWords, rereadIfUnanswered } from '../../lib/api.ts';
import { useOnce } from '../../lib/ui.ts';
import { Page } from '../Page.tsx';
import { AccessTokens } from './AccessTokens.tsx';
import { PasswordForm } from './PasswordForm.tsx';
import { SafetyCopies } from './SafetyCopies.tsx';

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
  return (
    <Page title="Account">
      <div className="space-y-8">
        <section aria-labelledby="account-password" className="space-y-3">
          <h2 id="account-password" className="text-xl">Password</h2>
          <PasswordForm />
        </section>
        <SafetyCopies />
        <AccessTokens />
        <LogOut />
      </div>
    </Page>
  );
}
