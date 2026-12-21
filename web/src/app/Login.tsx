// The login screen (lifted from Kaiju Planner, restyled with the tokens). A 401 from GET /api/me shows it; when the login
// runs out during use it comes up over the app and the screens under it keep what was typed.
import { useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { api } from '../lib/api.ts';
import { useTabTitle } from '../lib/ui.ts';
import * as help from '../../../shared/passwordHelp.ts';

/** What the login screen says when the login ran out during use. */
export const RAN_OUT = 'Your login has run out, so the app is hidden until you log in again. Then you are back where you were.';

export function Login({ onDone, ranOut }: { onDone: () => void; ranOut?: boolean }) {
  const [pw, setPw] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useTabTitle('Log in');
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <form className="box w-full max-w-sm space-y-4 p-6"
        onSubmit={async (e) => { e.preventDefault(); setBusy(true); setErr(''); try { await api.login(pw); onDone(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); } }}>
        <div><h1 className="text-xl">VibMngr</h1><p className="text-mut">Log in to continue</p></div>
        {ranOut && <p id="ran-out" className="rounded-ui border border-warn bg-warns px-3 py-2 text-warn">{RAN_OUT}</p>}
        <Field label="Password" error={err}>
          {(c) => <input {...c} type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />}
        </Field>
        <Button type="submit" variant="filled" className="w-full" disabled={busy || !pw}>{busy ? 'Logging in…' : 'Log in'}</Button>
        <details>
          <summary className="flex min-h-target cursor-pointer select-none items-center text-mut">Forgot your password?</summary>
          <div className="space-y-2 pt-1 text-sm">
            {help.PASSWORD_STEPS.map((step) => (
              <div key={step.command} className="space-y-1">
                <p>{step.when}</p>
                <code className="block font-semibold">{step.command}</code>
              </div>
            ))}
            <p>{help.PASSWORD_ASK}</p>
          </div>
        </details>
      </form>
    </main>
  );
}
