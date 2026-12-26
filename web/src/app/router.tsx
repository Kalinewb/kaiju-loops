// Routes and the router. The four places are Now, Plan, Insights and Loops (UX: few choices at a time); /setup,
// /loop/:project and the pages for AI providers and machines open from Loops, /loop/:project/team, /checks, /settings and
// /lessons from the project's page, /account from the View panel, /account/password, /copies and /tokens from Account, /how from
// Now. One catch-all data route holds the app, so Back can close a panel instead of leaving the page.
import { createContext, useContext, useEffect } from 'react';
import type { ReactNode } from 'react';
import { Navigate, Route, RouterProvider, Routes, createBrowserRouter, useBlocker } from 'react-router-dom';
import { holdBack, takeBack } from '../lib/layers.ts';
import { useStartAtTop } from './start-at-top.ts';
import { LinkButton } from '../components/Button.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { Page } from '../screens/Page.tsx';
import { NowScreen } from '../screens/now/NowScreen.tsx';
import { PlanScreen } from '../screens/plan/PlanScreen.tsx';
import { InsightsScreen } from '../screens/insights/InsightsScreen.tsx';
import { LoopsScreen, MachinesScreen, ProvidersScreen } from '../screens/loops/LoopsScreen.tsx';
import { LoopChecksScreen, LoopLessonsScreen, LoopScreen, LoopSettingsScreen, LoopTeamScreen } from '../screens/loop/LoopScreen.tsx';
import { SetupScreen } from '../screens/setup/SetupScreen.tsx';
import { AccountCopiesScreen, AccountPasswordScreen, AccountScreen, AccountTokensScreen } from '../screens/account/AccountScreen.tsx';
import { TaskFlowScreen } from '../screens/help/TaskFlowScreen.tsx';

export const TABS = [
  { to: '/now', label: 'Now' }, { to: '/plan', label: 'Plan' }, { to: '/insights', label: 'Insights' }, { to: '/loops', label: 'Loops' },
] as const;

function NotFound() {
  return <Page title="Not found"><EmptyState title="There is nothing at this address." action={<LinkButton variant="filled" to="/now">Go to Now</LinkButton>} /></Page>;
}

export function AppRoutes() {
  useStartAtTop();
  return (
    <Routes>
      <Route index element={<Navigate to="/now" replace />} />
      <Route path="now" element={<NowScreen />} />
      <Route path="plan" element={<PlanScreen />} />
      <Route path="insights" element={<InsightsScreen />} />
      <Route path="loops" element={<LoopsScreen />} />
      <Route path="loops/providers" element={<ProvidersScreen />} />
      <Route path="loops/machines" element={<MachinesScreen />} />
      <Route path="setup" element={<SetupScreen />} />
      <Route path="loop/:project" element={<LoopScreen />} />
      <Route path="loop/:project/team" element={<LoopTeamScreen />} />
      <Route path="loop/:project/checks" element={<LoopChecksScreen />} />
      <Route path="loop/:project/settings" element={<LoopSettingsScreen />} />
      <Route path="loop/:project/lessons" element={<LoopLessonsScreen />} />
      <Route path="account" element={<AccountScreen />} />
      <Route path="account/password" element={<AccountPasswordScreen />} />
      <Route path="account/copies" element={<AccountCopiesScreen />} />
      <Route path="account/tokens" element={<AccountTokensScreen />} />
      <Route path="how" element={<TaskFlowScreen />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

const Holder = createContext<ReactNode>(null);
function Everything() { return useContext(Holder); }
export const CATCH_ALL = [{ path: '*', element: <Everything /> }];

let browser: ReturnType<typeof createBrowserRouter> | undefined;
/** The router of the real app, or of a test (`given`, made with `CATCH_ALL`). */
export function RouterShell({ children, router: given }: { children: ReactNode; router?: ReturnType<typeof createBrowserRouter> }) {
  const router = given ?? (browser ??= createBrowserRouter(CATCH_ALL));
  return <Holder.Provider value={children}><RouterProvider router={router} /></Holder.Provider>;
}

/** The browser's Back button closes the panel on top, and leaves the page where it was (layers.ts). */
export function BackGuard() {
  const blocker = useBlocker(({ historyAction }) => holdBack(historyAction === 'POP'));
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    const close = takeBack();
    blocker.reset();
    close?.();
  }, [blocker]);
  return null;
}
