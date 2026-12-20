/// <reference types="vite/client" />
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/index.css';
import { RouterShell } from './app/router.tsx';
import { App } from './app/App.tsx';
import { ErrorBoundary } from './app/error-screen.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode><RouterShell><ErrorBoundary><App /></ErrorBoundary></RouterShell></StrictMode>,
);

// Lets the installed app open without a connection (web/public/sw.js). Only in real builds: during development it would
// keep old files around. Browsers allow it only over HTTPS or on localhost.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
