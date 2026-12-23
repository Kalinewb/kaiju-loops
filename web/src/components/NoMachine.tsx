// What an empty "Runs on" list means and what to do about it, said the same way wherever a project's machine is chosen.
import { Link } from 'react-router-dom';

export function NoMachine() {
  return (
    <p>No machine has joined yet. Add one on <Link to="/loops" className="inline-flex min-h-target min-w-target items-center justify-center underline">Loops</Link>, then choose it under "Runs on".</p>
  );
}
