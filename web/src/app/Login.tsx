// The login screen (lifted from Kaiju Planner, restyled with the tokens). A 401 from GET /api/me shows it; when the login
// runs out during use it comes up over the app and the screens under it keep what was typed. Where no password exists yet,
// as the status says or a refused login attempt does, it shows how to set one in place of a field that cannot work.
import { useEffect, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useTabTitle } from '../lib/ui.ts';
import * as help from '../../../shared/passwordHelp.ts';

/** What the login screen says when the login ran out during use. */
export const RAN_OUT = 'Your login has run out, so the app is hidden until you log in again. Then you are back where you were.';

/** How to set a password, for each way of installing VibMngr. */
function PasswordSteps() {
  return (
    <>
      {help.PASSWORD_STEPS.map((step) => (
        <div key={step.command} className="space-y-1">
          <p>{step.when}</p>
          <code className="block font-semibold">{step.command}</code>
        </div>
      ))}
      <p>{help.PASSWORD_ASK}</p>
    </>
  );
}

/** Shown where no password exists yet: the steps, open, and one button that looks again. */
function NoPassword({ onSet }: { onSet: () => void }) {
  const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  const look = async () => {
    // Emptied first, so that the same answer is read out again.
    setBusy(true); setNote('');
    try { if ((await api.authStatus()).passwordSet) onSet(); else setNote('There is still no password.'); }
    catch (x) { setNote((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="box w-full max-w-sm space-y-4 p-6">
      <div><h1 className="text-xl">VibMngr</h1><p>No password has been set yet.</p><p className="text-mut">Choose one on the computer that runs VibMngr:</p></div>
      <div className="space-y-2 text-sm"><PasswordSteps /></div>
      {/* Not disabled while it looks: a disabled button would drop the keyboard. */}
      <Button variant="filled" className="w-full" autoFocus aria-busy={busy} onClick={() => { if (!busy) void look(); }}>I have set it</Button>
      <p role="status" className="text-mut">{note}</p>
    </div>
  );
}

export function Login({ onDone, ranOut }: { onDone: () => void; ranOut?: boolean }) {
  const [pw, setPw] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [unset, setUnset] = useState(false);
  useTabTitle('Log in');
  // Read once. Until it answers, and when it cannot, the usual form stays. A login that ran out had a password, so it
  // is not read there. An answer that comes late never takes the steps away from a refused attempt.
  useEffect(() => {
    if (!ranOut) api.authStatus().then((s) => { if (s.passwordSet === false) setUnset(true); }, () => {});
  }, []);
  if (unset) return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <NoPassword onSet={() => { setPw(''); setErr(''); setUnset(false); }} />
    </main>
  );
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <form className="box w-full max-w-sm space-y-4 p-6"
        onSubmit={async (e) => {
          e.preventDefault(); setBusy(true); setErr('');
          try { await api.login(pw); onDone(); }
          catch (x) {
            // No password is stored: the form cannot work, whatever the status said or did not say.
            if (x instanceof ApiError && (x.body as { code?: unknown } | null)?.code === 'login_no_password') setUnset(true);
            else setErr((x as Error).message);
          }
          finally { setBusy(false); }
        }}>
        <div><h1 className="text-xl">VibMngr</h1><p className="text-mut">Log in to continue</p></div>
        {ranOut && <p id="ran-out" className="rounded-ui border border-warn bg-warns px-3 py-2 text-warn">{RAN_OUT}</p>}
        <Field label="Password" error={err}>
          {(c) => <input {...c} type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />}
        </Field>
        <Button type="submit" variant="filled" className="w-full" disabled={busy || !pw}>{busy ? 'Logging in…' : 'Log in'}</Button>
        <details>
          <summary className="flex min-h-target cursor-pointer select-none items-center text-mut">Forgot your password?</summary>
          <div className="space-y-2 pt-1 text-sm">
            <PasswordSteps />
          </div>
        </details>
      </form>
    </main>
  );
}
