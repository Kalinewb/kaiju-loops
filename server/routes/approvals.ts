// What waits for the owner's OK in a project (docs/PRODUCT.md, "Decisions (2026-12-22)"): read and change the choice.
// A change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { APPROVAL_KINDS, readApprovals } from '../../shared/approvals.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';

const readRow = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT approvals FROM projects WHERE id=?').get(id) as Row | undefined;
  return row ? { approvals: row.approvals } : null;
};

registerUndoable('project_approvals', {
  topic: 'loops',
  read: readRow,
  write(db, id, row) {
    if (row === null) throw refusal(409, 'restore_need_gone');
    const done = db.prepare('UPDATE projects SET approvals=? WHERE id=?').run(String(row.approvals), id);
    if (Number(done.changes) === 0) throw refusal(409, 'restore_need_gone');
  },
});

function projectOf(db: DatabaseSync, named: string): string {
  const row = db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined;
  if (!row) throw refusal(404, 'refusal_project_gone');
  return row.id;
}

const stored = (db: DatabaseSync, id: string): string => (db.prepare('SELECT approvals FROM projects WHERE id=?').get(id) as { approvals: string }).approvals;

export function approvalRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;

  app.get('/api/projects/:project/approvals', (c) => {
    const id = projectOf(db, c.req.param('project'));
    return c.json({ approvals: readApprovals(stored(db, id)) });
  });

  app.patch('/api/projects/:project/approvals', async (c) => {
    const body = await jsonObject(c);
    const id = projectOf(db, c.req.param('project'));
    const given = body.approvals;
    if (!Array.isArray(given) || !given.every((k) => typeof k === 'string' && (APPROVAL_KINDS as readonly string[]).includes(k))) {
      throw refusal(400, 'approvals_bad_kinds');
    }
    const next = JSON.stringify(APPROVAL_KINDS.filter((k) => given.includes(k)));
    const done = transaction(db, () => {
      const before = readRow(db, id);
      if (!before) throw refusal(409, 'restore_need_gone');
      if (before.approvals === next) return { changeId: null as string | null };
      db.prepare('UPDATE projects SET approvals=? WHERE id=?').run(next, id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'project_approvals', rowId: id, before, after: readRow(db, id) });
      return { changeId };
    });
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json({ approvals: readApprovals(next), changeId: done.changeId }, 200);
  });
}
