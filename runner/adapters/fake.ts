// A provider that does exactly what a script says. For tests and for trying VibMngr without paying for a model.
// It is a real ProviderAdapter: it writes files and commits through the Spawner it is given, returns a structured
// verdict when asked, and can report cost and tokens or simulate a limit, an error or a timeout.
//
// The script is JSON, found (first match wins) in the run's environment (`VIBMNGR_FAKE_SCRIPT`), then in the prompt
// as a line `FAKE-SCRIPT: {...}`. It is either one script, or `{ "build": {...}, "review": {...}, "triage": {...}, "split": {...}, "lead": {...}, "goals": {...}, "start": {...}, "looks": {...}, "mock": {...}, "plain": {...}, "look": {...}, "read": {...} }` to script the
// roles. A triage run (recognised by the `decision` property of its schema), a split run (by `can_split`), a lead run (by `updates`), a goals run (by `new_tasks`), a start run (by `questions` and `summary`), an example-screens run (by `looks`, its only property), a mock run (by `mock`, its only property), a plain-words run (by `plain`, its only property), a look-around (by `findings_found`) and a reading of a project (by `how_to_test`) answer without writing anything. With no script a build writes one file and commits it, and a review passes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { ModelInfo, ProviderAdapter, RoleResult, RoleRun, RunState, Usage } from './types.ts';

export interface FakeScript {
  /** Files to write (relative to the working folder) before committing. */
  files?: { path: string; content: string }[];
  /** The commit message, or false to leave the files uncommitted. */
  commit?: string | false;
  /** What a review says. */
  verdict?: { pass: boolean; summary?: string; findings?: { severity: 'blocking' | 'follow_up'; text: string; path?: string }[] };
  /** What a triage run (the product manager's answer) says. Without it, a triage answers "now" with one check. */
  triage?: Record<string, unknown>;
  /** What a split run (the product manager cutting a task into parts) says. Without it, a split answers with two parts on different files. */
  split?: Record<string, unknown>;
  /** What a lead run (the lead's moves on the tasks) says. Without it, a lead answers with no updates. */
  lead?: Record<string, unknown>;
  /** What a goals run (the product manager planning from the goals) says. Without it, it answers with no new tasks. */
  goals?: Record<string, unknown>;
  /** What a start run (the question agent) says. Without it, it answers with no questions and no summary. */
  start?: Record<string, unknown>;
  /** What a plain-words run says. Without it, it answers with a fixed sentence. */
  plain?: Record<string, unknown>;
  /** What an example-screens run says. Without it, it answers with three short screens that pass the server's check. */
  looks?: Record<string, unknown>;
  /** What a mock run says. Without it, it answers with a mock of two screens that passes the server's check. */
  mock?: Record<string, unknown>;
  /** The answer of the promises job; two lists that pass the check when not given. */
  promises?: Record<string, unknown>;
  /** What a look-around says. Without it, it answers with an empty list. */
  look?: Record<string, unknown>;
  /** What a reading of a project says. Without it, it answers with a setup that passes the server's check. */
  read?: Record<string, unknown>;
  /** A build that cannot go on without the owner. */
  needsYou?: string;
  /** End in this state instead of ok. `limit` uses `limit`. */
  state?: RunState;
  limit?: { window: 'five_hour' | 'week' | 'rate' | 'quota'; resetsAt?: number; tech?: string };
  usage?: Partial<Usage>;
  text?: string;
  /** Wait this long before answering. */
  delayMs?: number;
}
interface Scripts { build?: FakeScript; review?: FakeScript; triage?: FakeScript; split?: FakeScript; lead?: FakeScript; goals?: FakeScript; start?: FakeScript; looks?: FakeScript; mock?: FakeScript; promises?: FakeScript; plain?: FakeScript; look?: FakeScript; read?: FakeScript }

const MARK = 'FAKE-SCRIPT:';
const DEFAULT_USAGE: Usage = { tokensIn: 1200, tokensOut: 340, tokensCache: 80, costUsd: 0.0123, costEstimated: false };

/** The product manager's schema is the only one with a `decision` property. */
function isTriage(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'decision' in props;
}

/** The split schema is the only one with a `can_split` property. */
function isSplit(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'can_split' in props;
}

/** The lead's schema is the only one with an `updates` property. */
function isLead(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'updates' in props;
}

/** The goals schema is the only one with a `new_tasks` property. */
function isGoals(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'new_tasks' in props;
}

/** The question agent's schema is the only one with both a `questions` and a `summary` property. */
function isStart(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'questions' in props && 'summary' in props;
}

/** A look-around's schema is the only one with a `findings_found` property. */
function isLook(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'findings_found' in props;
}

/** The project reader's schema is the only one with a `how_to_test` property. */
function isRead(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && 'how_to_test' in props;
}

/** The example screens' schema's only property is `looks`. */
function isLooks(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && Object.keys(props).join() === 'looks';
}

/** The mock's schema's only property is `mock`. */
function isMock(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && Object.keys(props).join() === 'mock';
}

/** The promises' schema's only property is `promises`. */
function isPromises(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && Object.keys(props).join() === 'promises';
}

/** The plain-words schema's only property is `plain`. */
function isPlain(schema: unknown): boolean {
  const props = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
  return !!props && typeof props === 'object' && Object.keys(props).join() === 'plain';
}

const DEFAULT_PLAIN = { plain: 'Something went wrong, so this is tried again.' };

const DEFAULT_LOOKS = {
  looks: [
    { name: 'Calm list', line: 'One quiet list, one thing per line.', css: 'body{padding:16px}li{padding:12px 0;border-bottom:1px solid}', html: '<main><h1>Today</h1><ul><li>Water the plants</li><li>Call the bakery</li></ul></main>' },
    { name: 'Big cards', line: 'Large cards that are easy to hit.', css: 'body{padding:16px}article{padding:24px;margin-bottom:16px;border:2px solid;border-radius:16px}', html: '<main><article><h2>Water the plants</h2><button type="button">Done</button></article></main>' },
    { name: 'Dense table', line: 'Everything on one screen, in rows.', css: 'body{padding:8px;font-size:14px}table{width:100%}td{padding:8px}', html: '<main><table><tbody><tr><td>Water the plants</td><td>Today</td></tr></tbody></table></main>' },
  ],
};

const DEFAULT_MOCK = {
  mock: {
    css: 'body{padding:16px}li{padding:12px 0;border-bottom:1px solid}main label{display:inline-block;padding:12px 16px;border:2px solid;border-radius:12px}',
    screens: [
      { id: 'today', title: 'Today', html: '<main><h1>Today</h1><ul><li>Water the plants</li><li>Call the bakery</li></ul><label for="vm-go-add">Add a task</label></main>' },
      { id: 'add', title: 'Add a task', html: '<main><h1>Add a task</h1><input type="text" aria-label="What to do"><p id="reminder">Remind me in the morning</p><label for="vm-go-today">Save</label></main>' },
    ],
    added: [{ screen: 'add', part: 'reminder', text: 'A reminder in the morning.' }],
  },
};

const DEFAULT_PROMISES = {
  promises: {
    promises: ['You can see the tasks for today in one list.', 'You can add a task with a few words.', 'A task you marked as done stays done.'],
    not_included: ['Other people cannot see your tasks.'],
  },
};

const DEFAULT_READ = {
  tools: 'Plain files, as far as the practice provider can tell.',
  how_to_test: 'No tests were looked for.',
  release: 'No way of releasing was looked for.',
  activity: 'The practice provider does not judge activity.',
  checks: [{ cmd: 'true', expect: 'exit0' }], stage: 'development', sensitive_areas: [], install: '',
  stage_why: 'The practice provider does not judge how far along it is.', preset: 'product-team',
};

const DEFAULT_SPLIT = {
  can_split: true, reason: 'The fake provider cuts every task into two parts on different files.',
  children: [
    { title: 'First part', body: 'The first part of the task, made by the fake provider.', checks: [{ cmd: 'true', expect: 'exit0' }], files: ['fake-split-a.txt'] },
    { title: 'Second part', body: 'The second part of the task, made by the fake provider.', checks: [{ cmd: 'true', expect: 'exit0' }], files: ['fake-split-b.txt'] },
  ],
};

const DEFAULT_TRIAGE = {
  decision: 'now', size: 'S', risk: 'low', priority: 'medium',
  priority_reason: 'The fake provider puts every task in the queue.',
  goal: '',
  checks: [{ cmd: 'true', expect: 'exit0' }], files: ['fake-triage.txt'],
};

/** Reads the script for this run. A script that is not valid JSON is an error the run reports, not a crash. */
export function readScript(run: Pick<RoleRun, 'env' | 'prompt' | 'output'>): FakeScript | { problem: string } {
  const raw = run.env.VIBMNGR_FAKE_SCRIPT ?? process.env.VIBMNGR_FAKE_SCRIPT ?? run.prompt.split('\n').find((l) => l.trimStart().startsWith(MARK))?.trimStart().slice(MARK.length);
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { problem: 'The fake script is not valid JSON.' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { problem: 'The fake script must be a JSON object.' };
  const both = parsed as Scripts & FakeScript;
  const title = (run.output?.schema as { title?: string } | undefined)?.title;
  const role: 'build' | 'review' | 'triage' | 'split' | 'lead' | 'goals' | 'start' | 'looks' | 'mock' | 'promises' | 'plain' | 'look' | 'read' = isPromises(run.output?.schema) ? 'promises' : isMock(run.output?.schema) ? 'mock' : isLooks(run.output?.schema) ? 'looks' : isRead(run.output?.schema) ? 'read' : isGoals(run.output?.schema) ? 'goals' : isLook(run.output?.schema) ? 'look' : isPlain(run.output?.schema) ? 'plain' : isStart(run.output?.schema) ? 'start' : isLead(run.output?.schema) ? 'lead' : isTriage(run.output?.schema) ? 'triage' : isSplit(run.output?.schema) ? 'split' : title === 'review' ? 'review' : 'build';
  if (!both.build && !both.review) return both; // one script; its `triage`, `split`, `lead`, `goals`, `start`, `looks`, `mock`, `promises`, `plain`, `look` and `read` fields are the answers
  if (role === 'lead') { // the `lead` key is a script of its own, or the answer itself
    const ld = both.lead as (FakeScript & { updates?: unknown }) | undefined;
    return (ld && typeof ld === 'object' ? ('updates' in ld ? { lead: ld as Record<string, unknown> } : ld) : {}) as FakeScript;
  }
  if (role === 'goals') { // the `goals` key is a script of its own, or the answer itself
    const gl = both.goals as (FakeScript & { new_tasks?: unknown }) | undefined;
    return (gl && typeof gl === 'object' ? ('new_tasks' in gl ? { goals: gl as Record<string, unknown> } : gl) : {}) as FakeScript;
  }
  if (role === 'look') { // the `look` key is a script of its own, or the answer itself
    const lk = both.look as (FakeScript & { findings_found?: unknown }) | undefined;
    return (lk && typeof lk === 'object' ? ('findings_found' in lk ? { look: lk as Record<string, unknown> } : lk) : {}) as FakeScript;
  }
  if (role === 'read') { // the `read` key is a script of its own, or the answer itself
    const rd = both.read as (FakeScript & { how_to_test?: unknown }) | undefined;
    return (rd && typeof rd === 'object' ? ('how_to_test' in rd ? { read: rd as Record<string, unknown> } : rd) : {}) as FakeScript;
  }
  if (role === 'start') { // the `start` key is a script of its own, or the answer itself
    const st = both.start as (FakeScript & { questions?: unknown }) | undefined;
    return (st && typeof st === 'object' ? ('questions' in st ? { start: st as Record<string, unknown> } : st) : {}) as FakeScript;
  }
  if (role === 'looks') { // the `looks` key is a script of its own, or the answer itself
    const ls = both.looks as (FakeScript & { looks?: unknown }) | undefined;
    if (!ls || typeof ls !== 'object') return {};
    // In the answer itself `looks` is the list; in a script of its own it is the answer, an object, or not there.
    return ('looks' in ls && (Array.isArray(ls.looks) || typeof ls.looks !== 'object') ? { looks: ls as Record<string, unknown> } : ls) as FakeScript;
  }
  if (role === 'mock') { // the `mock` key is a script of its own, or the answer itself
    const mk = both.mock as (FakeScript & { mock?: unknown }) | undefined;
    if (!mk || typeof mk !== 'object') return {};
    // A script's `mock` is the whole answer, which has a `mock` of its own; the answer's `mock` holds the screens and has none.
    const inner = mk.mock as { mock?: unknown } | null | undefined;
    return ('mock' in mk && !(typeof inner === 'object' && inner !== null && 'mock' in inner) ? { mock: mk as Record<string, unknown> } : mk) as FakeScript;
  }
  if (role === 'promises') { // the `promises` key is a script of its own, or the answer itself
    const pr = both.promises as (FakeScript & { promises?: unknown }) | undefined;
    if (!pr || typeof pr !== 'object') return {};
    // A script's `promises` is the whole answer, which has a `promises` of its own; the answer's also has `not_included`.
    const inner = pr.promises as object | null | undefined;
    const wrapped = typeof inner === 'object' && inner !== null && 'promises' in inner && !('not_included' in inner);
    return ('promises' in pr && !wrapped ? { promises: pr as Record<string, unknown> } : pr) as FakeScript;
  }
  if (role === 'plain') { // the `plain` key is a script of its own, or the answer itself
    const pl = both.plain as (FakeScript & { plain?: unknown }) | undefined;
    if (!pl || typeof pl !== 'object') return {};
    // In the answer itself `plain` is the text; in a script of its own it is the answer, an object, or not there.
    return ('plain' in pl && typeof pl.plain !== 'object' ? { plain: pl as Record<string, unknown> } : pl) as FakeScript;
  }
  if (role === 'split') { // the `split` key is a script of its own, or the answer itself
    const sp = both.split as (FakeScript & { can_split?: unknown }) | undefined;
    return (sp && typeof sp === 'object' ? ('can_split' in sp ? { split: sp as Record<string, unknown> } : sp) : {}) as FakeScript;
  }
  if (role !== 'triage') return (both[role] ?? {}) as FakeScript;
  // In the {build, review} form the `triage` key is a script of its own, or the answer itself.
  const t = both.triage as (FakeScript & { decision?: unknown }) | undefined;
  return (t && typeof t === 'object' ? ('decision' in t ? { triage: t as Record<string, unknown> } : t) : {}) as FakeScript;
}

function run(command: string, args: string[], r: RoleRun): Promise<{ code: number | null; out: string }> {
  return new Promise((resolveRun) => {
    const child = r.spawn(command, args, { cwd: r.cwd, env: { ...process.env, ...r.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr?.on('data', (b: Buffer) => { out += b.toString(); });
    child.on('error', (e) => resolveRun({ code: null, out: e.message }));
    child.on('close', (code) => resolveRun({ code, out }));
  });
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const t = setTimeout(done, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true });
});

export const fakeModels: ModelInfo[] = [
  { id: 'fake-small', tier: 'small', label: 'Fake (small)' },
  { id: 'fake-standard', tier: 'standard', label: 'Fake (standard)' },
  { id: 'fake-strong', tier: 'strong', label: 'Fake (strong)' },
];

export const fakeAdapter: ProviderAdapter = {
  kind: 'fake',
  capabilities: { edits: true, shell: true, structured: true, reportsCost: true, reportsLimits: true },
  models: () => fakeModels,
  async check() { return { ok: true, tech: 'fake provider: always available', plain: 'The practice provider is ready. It does what a script says and costs nothing.' }; },

  async run(r: RoleRun): Promise<RoleResult> {
    const started = Date.now();
    const done = (state: RunState, over: Partial<RoleResult> = {}, usage: Usage = DEFAULT_USAGE): RoleResult => ({
      state, text: '', usage, limitsSeen: [], durationMs: Date.now() - started, ...over,
    });
    const script = readScript(r);
    if ('problem' in script) { r.log(`${script.problem}\n`); return done('error', { text: script.problem, exitCode: 1 }); }
    const usage: Usage = { ...DEFAULT_USAGE, ...script.usage };
    if (script.delayMs) await sleep(script.delayMs, r.signal);
    if (r.signal.aborted) return done('aborted', {}, usage);

    if (script.state === 'limit') {
      const lim = script.limit ?? { window: 'five_hour' as const };
      r.log('fake provider: limit reached\n');
      return done('limit', { limit: { window: lim.window, resetsAt: lim.resetsAt, tech: lim.tech ?? 'fake limit' }, limitsSeen: [{ window: 'five_hour', usedPct: 100, resetsAt: lim.resetsAt }] }, usage);
    }
    if (script.state && script.state !== 'ok') {
      r.log(`fake provider: ending in state ${script.state}\n`);
      return done(script.state, { text: script.text ?? `fake ${script.state}`, exitCode: script.state === 'error' ? 1 : undefined }, usage);
    }

    if (isLook(r.output?.schema)) {
      const structured = structuredClone(script.look ?? { findings_found: [] }); // a fresh copy: a caller may change it
      r.log('fake look-around: answered\n');
      return done('ok', { text: script.text ?? 'Nothing to report.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isRead(r.output?.schema)) {
      const structured = structuredClone(script.read ?? DEFAULT_READ); // a fresh copy: a caller may change it
      r.log('fake read: answered\n');
      return done('ok', { text: script.text ?? 'The project was read.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isPlain(r.output?.schema)) {
      const structured = structuredClone(script.plain ?? DEFAULT_PLAIN); // a fresh copy: a caller may change it
      r.log('fake plain words: answered\n');
      return done('ok', { text: script.text ?? String(structured.plain ?? ''), structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isLooks(r.output?.schema)) {
      const structured = structuredClone(script.looks ?? DEFAULT_LOOKS); // a fresh copy: a caller may change it
      r.log('fake looks: answered\n');
      return done('ok', { text: script.text ?? 'Three example screens.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isMock(r.output?.schema)) {
      const structured = structuredClone(script.mock ?? DEFAULT_MOCK); // a fresh copy: a caller may change it
      r.log('fake mock: answered\n');
      return done('ok', { text: script.text ?? 'A mock of two screens.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isPromises(r.output?.schema)) {
      const structured = structuredClone(script.promises ?? DEFAULT_PROMISES); // a fresh copy: a caller may change it
      r.log('fake promises: answered\n');
      return done('ok', { text: script.text ?? 'The promises.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isStart(r.output?.schema)) {
      const structured = structuredClone(script.start ?? { questions: [], summary: null }); // a fresh copy: a caller may change it
      r.log('fake start: answered\n');
      return done('ok', { text: script.text ?? 'No more questions.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isLead(r.output?.schema)) {
      const structured = structuredClone(script.lead ?? { updates: [] }); // a fresh copy: a caller may change it
      r.log('fake lead: answered\n');
      return done('ok', { text: script.text ?? 'The lead has nothing to change.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isGoals(r.output?.schema)) {
      const structured = structuredClone(script.goals ?? { new_tasks: [] }); // a fresh copy: a caller may change it
      r.log('fake goals: answered\n');
      return done('ok', { text: script.text ?? 'No new tasks.', structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isTriage(r.output?.schema)) {
      const structured = structuredClone(script.triage ?? DEFAULT_TRIAGE); // a fresh copy: a caller may change it
      r.log('fake triage: answered\n');
      return done('ok', { text: script.text ?? String(structured.priority_reason ?? ''), structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (isSplit(r.output?.schema)) {
      const structured = structuredClone(script.split ?? DEFAULT_SPLIT); // a fresh copy: a caller may change it
      r.log('fake split: answered\n');
      return done('ok', { text: script.text ?? String(structured.reason ?? ''), structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    const title = (r.output?.schema as { title?: string } | undefined)?.title;
    if (title === 'review') {
      const v = script.verdict ?? { pass: true, summary: 'Looks right.' };
      const structured = { pass: v.pass, summary: v.summary ?? (v.pass ? 'Looks right.' : 'Needs changes.'), findings: v.findings ?? [] };
      r.log(`fake review: ${v.pass ? 'pass' : 'blocked'}\n`);
      return done('ok', { text: structured.summary, structured, limitsSeen: [{ window: 'five_hour', usedPct: 12 }] }, usage);
    }

    if (r.access.mode !== 'write') return done('error', { text: 'The fake provider was asked to build without permission to write.' }, usage);
    const files = script.files ?? [{ path: `fake-${r.runId.slice(0, 8)}.txt`, content: 'made by the fake provider\n' }];
    for (const f of files) {
      const target = resolve(r.cwd, f.path);
      if (target !== resolve(r.cwd) && !target.startsWith(resolve(r.cwd) + sep)) return done('error', { text: `The fake script wrote outside its folder: ${f.path}` }, usage);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
      r.log(`wrote ${f.path}\n`);
    }
    if (script.commit !== false) {
      const added = await run('git', ['add', '-A'], r);
      const committed = added.code === 0 ? await run('git', ['commit', '-q', '--allow-empty-message', '-m', script.commit ?? 'Change made by the fake provider'], r) : added;
      if (committed.code !== 0) return done('env_failed', { text: `git could not commit: ${committed.out.trim()}`, exitCode: committed.code ?? undefined }, usage);
      r.log('committed\n');
    }
    const structured = script.needsYou ? { needs_you: script.needsYou, summary: script.needsYou } : { summary: script.text ?? 'Done.' };
    return done('ok', { text: script.text ?? 'Done.', structured }, usage);
  },
};
