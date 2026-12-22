// How a project is tested (roadmap A5): the quick checks, the whole-suite commands and the time limit.
// A change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { readProjectChecks } from '../../shared/check-layers.ts';
import type { CheckSpec } from '../../shared/runner-api.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { MAX_INSTALL_CHARS, readCheckConfig, readInstallCommand } from '../engine/payload.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { projectOf } from './project-of.ts';

const MAX_ITEMS = 20;
const MAX_CMD = 500;
const MIN_TIMEOUT_S = 30;
const MAX_TIMEOUT_S = 21600;

const readRow = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT check_config FROM projects WHERE id=?').get(id) as Row | undefined;
  return row ? { check_config: row.check_config } : null;
};

registerUndoable('project_checks', {
  topic: 'loops',
  read: readRow,
  write(db, id, row) {
    if (row === null) throw refusal(409, 'restore_need_gone');
    const done = db.prepare('UPDATE projects SET check_config=? WHERE id=?').run(String(row.check_config), id);
    if (Number(done.changes) === 0) throw refusal(409, 'restore_need_gone');
  },
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function checkList(value: unknown): CheckSpec[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw refusal(400, 'checks_bad');
  return value.map((item) => {
    if (!isRecord(item) || Object.keys(item).some((k) => k !== 'cmd' && k !== 'expect')) throw refusal(400, 'checks_bad');
    const { cmd, expect } = item;
    if (typeof cmd !== 'string' || typeof expect !== 'string') throw refusal(400, 'checks_bad');
    const trimmed = cmd.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_CMD || /[\r\n]/.test(trimmed)) throw refusal(400, 'checks_bad');
    if (expect !== 'exit0' && !(expect.startsWith('contains:') && expect.length > 'contains:'.length)) throw refusal(400, 'checks_bad');
    return { cmd: trimmed, expect };
  });
}

/** One line of at most 300 characters; '' takes the command away. */
function installCommand(value: unknown): string {
  if (typeof value !== 'string') throw refusal(400, 'install_bad');
  const cmd = value.trim();
  if (cmd.length > MAX_INSTALL_CHARS || /[\x00-\x08\x0a-\x1f\x7f\u2028\u2029]/.test(cmd)) throw refusal(400, 'install_bad');
  return cmd;
}

function parsedConfig(json: string): Record<string, unknown> {
  try { const v = JSON.parse(json) as unknown; return isRecord(v) ? v : {}; } catch { return {}; }
}

const view = (json: string) => {
  const install = readInstallCommand(json);
  return { static: readProjectChecks(json).static, full: readCheckConfig(json).full, timeout_s: readCheckConfig(json).timeout_s, ...(install ? { install } : {}) };
};

export function projectCheckRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const stored = (id: string): string => (db.prepare('SELECT check_config FROM projects WHERE id=?').get(id) as { check_config: string }).check_config;

  app.get('/api/projects/:project/checks', (c) => c.json(view(stored(projectOf(db, c.req.param('project'))))));

  app.patch('/api/projects/:project/checks', async (c) => {
    const body = await jsonObject(c);
    const id = projectOf(db, c.req.param('project'));
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((k) => k !== 'static' && k !== 'full' && k !== 'timeout_s' && k !== 'install')) throw refusal(400, 'checks_bad');
    const changes: Record<string, unknown> = {};
    if ('static' in body) changes.static = checkList(body.static);
    if ('full' in body) changes.full = checkList(body.full);
    if ('timeout_s' in body) {
      const t = body.timeout_s;
      if (typeof t !== 'number' || !Number.isInteger(t) || t < MIN_TIMEOUT_S || t > MAX_TIMEOUT_S) throw refusal(400, 'checks_bad');
      changes.timeout_s = t;
    }
    if ('install' in body) changes.install = installCommand(body.install);
    const done = transaction(db, () => {
      const before = readRow(db, id);
      if (!before) throw refusal(409, 'restore_need_gone');
      const current = parsedConfig(String(before.check_config));
      const merged: Record<string, unknown> = { ...current, ...changes };
      if (merged.install === '') delete merged.install;
      const next = JSON.stringify(merged);
      if (next === JSON.stringify(current)) return { changeId: null as string | null, json: String(before.check_config) };
      db.prepare('UPDATE projects SET check_config=? WHERE id=?').run(next, id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'project_checks', rowId: id, before, after: readRow(db, id) });
      return { changeId, json: next };
    });
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json({ ...view(done.json), changeId: done.changeId }, 200);
  });
}
