import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFileSync, existsSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Auth, LoginLimiter } from './auth.ts';
import { createGuard } from './http/guard.ts';
import type { Env } from './http/guard.ts';
import { jsonObject } from './http/errors.ts';
import { refusal } from './http/refusal.ts';
import { undo, undoableAlso, undoableTopic } from './changes.ts';
import { getMe, patchPrefs } from './prefs.ts';
import { Hub, streamHandler } from './stream.ts';
import type { DailyCopies } from './daily-copies.ts';
import { COPY_FOLDER } from './backup.ts';
import type { ManualCopy } from './backup.ts';
import { putCopyBack } from './copy-back.ts';
import { engineContext } from './engine/context.ts';
import type { EngineContext } from './engine/context.ts';
import { feedbackRoutes } from './routes/feedback.ts';
import { askRoutes } from './routes/ask.ts';
import { insightsRoutes } from './routes/insights.ts';
import { meterRoutes } from './routes/meters.ts';
import { providerRoutes } from './routes/providers.ts';
import { providerModelRoutes } from './routes/provider-models.ts';
import { sampleRoutes } from './routes/sample.ts';
import { nowRoutes } from './routes/now.ts';
import { planRoutes } from './routes/plan.ts';
import { planItemRoutes } from './routes/plan-items.ts';
import './engine/task-undo.ts'; // the one Undo for the tasks table: a pin, and what the product manager and the lead changed
import { peopleRoutes } from './routes/people.ts';
import { areaRoutes } from './routes/areas.ts';
import { lessonRoutes } from './routes/lessons.ts';
import { approvalRoutes } from './routes/approvals.ts';
import { projectCheckRoutes } from './routes/project-checks.ts';
import { ruleRoutes } from './routes/rules.ts';
import { loopRoutes } from './routes/loops.ts';
import { projectLoopRoutes } from './routes/project-loops.ts';
import { loopSettingsRoutes } from './routes/loop-settings.ts';
import { presetRoutes } from './routes/presets.ts';
import { taskRoutes } from './routes/tasks.ts';
import { jobLogRoutes } from './routes/job-log.ts';
import { taskAssignRoutes } from './routes/task-assign.ts';
import { taskStopRoutes } from './routes/task-stop.ts';
import { taskStartRoutes } from './routes/task-start.ts';
import { taskHintRoutes } from './routes/task-hint.ts';
import { projectRoutes } from './routes/projects.ts';
import { projectStartRoutes } from './routes/project-start.ts';
import { projectReadRoutes } from './routes/project-read.ts';
import { projectLooksRoutes } from './routes/project-looks.ts';
import { projectMockRoutes } from './routes/project-mock.ts';
import { projectPromisesRoutes } from './routes/project-promises.ts';
import { projectConfirmRoutes } from './routes/project-confirm.ts';
import { projectBackRoutes } from './routes/project-back.ts';
import { questionRoutes } from './routes/questions.ts';
import { machineRoutes } from './routes/machines.ts';
import { runnerJoinRoute, runnerRoutes } from './routes/runner.ts';
import { installScriptRoute } from './routes/install-script.ts';
import { runnerPackageRoute } from './routes/runner-package.ts';

export interface AppOptions {
  db: DatabaseSync;
  auth: Auth;
  /** Tells the open screens what changed. Whatever changes data publishes here. */
  hub?: Hub;
  trustProxy?: boolean;        // trust forwarded headers from everyone (tests only)
  trustedProxies?: string[];   // trust forwarded headers only when the connection comes from one of these addresses
  webDir?: string;
  limiter?: LoginLimiter;
  copyNow?: () => string;      // makes a safety copy of the data now and returns its path
  manualCopies?: () => ManualCopy[]; // the copies made on request, newest first
  dailyCopies?: DailyCopies;   // the copy made every day
  version?: string;            // app version shown by /api/health
  commit?: string;             // the code commit that is running, shown by /api/health
  dataDir?: string;            // where job logs are kept (`logs/<job>/`); the runner routes need it
  now?: () => number;          // the clock the engine uses (tests only)
}

export function createApp(o: AppOptions) {
  const { db } = o;
  const hub = o.hub ?? new Hub();
  const app = new Hono<Env>();
  // The engine's way into the data: decisions run in server/engine/, and every change tells the screens through the hub.
  const engine: EngineContext = engineContext({ db, dataDir: o.dataDir ?? '', publish: (m) => hub.publish(m), ...(o.now ? { now: o.now } : {}) });
  createGuard(app, { ...o, publicRoutes: (a, tools) => { runnerJoinRoute(a, engine, tools); installScriptRoute(a); runnerPackageRoute(a, tools); } });
  runnerRoutes(app, engine);

  // ---------- the shell ----------
  app.get('/api/me', (c) => c.json(getMe(db)));
  // The answer is the same shape as GET /api/me. When something changed, X-Change-Id names the line in the undo log.
  app.patch('/api/me/prefs', async (c) => {
    const { me, changeId } = patchPrefs(db, await jsonObject(c), { actor: c.get('actor'), via: c.get('via') });
    if (changeId) { hub.publish({ topic: 'prefs' }); c.header('X-Change-Id', changeId); }
    return c.json(me);
  });
  app.get('/api/stream', streamHandler(hub));
  app.post('/api/undo/:changeId', (c) => {
    const done = undo(db, c.req.param('changeId'), { actor: c.get('actor'), via: c.get('via'), scope: c.get('scope') }, o.dataDir);
    const topic = undoableTopic(done.table);
    if (topic) hub.publish({ topic });
    for (const also of undoableAlso(done.table)) hub.publish({ topic: also });
    // The new line can itself be undone, which does it again.
    c.header('X-Change-Id', done.changeId);
    return c.json({ ok: true, changeId: done.changeId });
  });

  // ---------- backups and copies (full tokens and you; they hold logins, so no copy is ever sent) ----------
  app.get('/api/backups', (c) => {
    // The list first: reading the folder is what finds that it cannot be read.
    const daily = o.dailyCopies?.list() ?? [];
    const manual = o.manualCopies?.() ?? [];
    const failure = o.dailyCopies?.lastFailure();
    return c.json({ daily, manual, last_error: failure?.plain ?? null, ...(failure ? { last_failure: failure } : {}) });
  });
  app.post('/api/backups', (c) => {
    if (!o.copyNow) throw refusal(503, 'backup_no_place');
    return c.json({ ok: true, name: basename(o.copyNow()) }, 201);
  });
  // Puts a copy back (copy-back.ts). No path is built from the request: the name has to be one the list of its kind gives.
  app.post('/api/backups/:kind/:name/restore', (c) => {
    if (!o.copyNow || !o.dataDir) throw refusal(503, 'backup_no_place');
    const { kind, name } = c.req.param();
    const folder = kind === 'daily' ? o.dailyCopies?.dir : kind === 'manual' ? join(o.dataDir, COPY_FOLDER) : undefined;
    const listed = kind === 'daily' ? o.dailyCopies?.list() : kind === 'manual' ? o.manualCopies?.() : undefined;
    const copy = listed?.find((x) => x.name === name);
    if (!folder || !copy) throw refusal(404, 'copy_back_gone');
    const { kept, note } = putCopyBack(engine, join(folder, copy.name));
    return c.json({ ok: true, kept, note });
  });

  // ---------- what the owner sends: ideas and feedback ----------
  feedbackRoutes(app, engine);

  // ---------- the Now screen ----------
  nowRoutes(app, engine);
  insightsRoutes(app, engine); // the figures of the Insights charts
  meterRoutes(app, engine); // the top bar's Week and 5-hour meters
  providerRoutes(app, engine); // the AI providers the server knows
  providerModelRoutes(app, engine); // the models of an OpenAI-compatible one
  sampleRoutes(app, engine); // the sample data: fill it, or take all of it away
  askRoutes(app, engine); // its Ask box
  questionRoutes(app, engine); // "Needs you" on it
  taskRoutes(app, engine); // a card's detail
  jobLogRoutes(app, engine); // its "Open the log"
  taskAssignRoutes(app, engine); // its "Assigned to"
  taskStopRoutes(app, engine); // its "Stop"
  taskStartRoutes(app, engine); // its "Start", after a Stop
  taskHintRoutes(app, engine); // its "Give a hint"

  // ---------- the Plan screen: goals in order, the queue, ideas ----------
  planRoutes(app, engine);
  planItemRoutes(app, engine); // what a project's plan holds, item by item
  ruleRoutes(app, engine);
  areaRoutes(app, engine);
  lessonRoutes(app, engine); // what every build and review is told
  approvalRoutes(app, engine);
  projectCheckRoutes(app, engine);
  peopleRoutes(app, engine);
  projectRoutes(app, engine);
  projectStartRoutes(app, engine); // the start talk: "What do you want to build?"
  projectReadRoutes(app, engine); // "Reading the project"
  projectLooksRoutes(app, engine); // "Choose a look": three example screens, and the one the owner chose
  projectMockRoutes(app, engine); // "Try the mock": the clickable mock in that look, and what the owner keeps of it
  projectPromisesRoutes(app, engine); // "Check the promises": the sentences the app must keep, and the owner's changes to them
  projectConfirmRoutes(app, engine); // "Confirm": the mock's parts and the promises become plan items
  projectBackRoutes(app, engine); // back to the finished examples, mock or promises, when making them again failed
  loopRoutes(app, engine);
  projectLoopRoutes(app, engine); // every loop of a project: add, change, start, stop, remove
  loopSettingsRoutes(app, engine); // a loop's preset, goal and pace
  presetRoutes(app, engine); // the owner's own presets
  machineRoutes(app, engine); // "Where the loops run": the machines, and the one-time line that adds one

  app.all('/api/*', (c) => c.json({ error: 'This address is not part of VibMngr. If a program sent it, update that program or check the address it uses.' }, 404));

  // ---------- web app ----------
  if (o.webDir && existsSync(o.webDir)) {
    const rel = relative(process.cwd(), o.webDir) || '.';
    // Registered after every /api/ route, which answer first: only the web app's files pass here.
    app.use('/*', compress());
    app.use('/*', async (c, next) => {
      await next();
      if (!c.res.ok) return;
      // A built file's name changes whenever its content does, so the browser may keep it for good.
      if (c.req.path.startsWith('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable');
      // The page names those files, so the browser must ask for it again to see a new deploy.
      else if (c.res.headers.get('content-type')?.startsWith('text/html')) c.header('Cache-Control', 'no-cache');
    });
    app.use('/*', serveStatic({ root: rel }));
    // A built file that is gone (an old page after an update) must not be answered with the app's page.
    app.get('/assets/*', (c) => c.text('This file is no longer on the server. Reload the page to get the newest version.', 404));
    // Any other address is a screen of the app: the browser's router shows it.
    const index = readFileSync(join(o.webDir, 'index.html'), 'utf8');
    app.get('*', (c) => c.html(index));
  }
  return Object.assign(app, { engine });
}

