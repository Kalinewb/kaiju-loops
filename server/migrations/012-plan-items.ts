import type { DatabaseSync } from 'node:sqlite';

// Schema version 12: the items of a project's plan (docs/PRODUCT.md, "From idea to a working app"). A confirmed mock
// becomes these: what the app has ('part'), a sentence that must stay true ('promise') and what is left out
// ('not_included'). `asked_by` says who asked for it. `slice` is which round of building it belongs to, counted from 1:
// a part always has one, something not included never has, and a promise has none when it is about the whole app.
// `drop_suggested` is why an agent thinks it should go; only the owner sets `state` to 'dropped' (server/engine/plan-items.ts).
export const SQL = `
CREATE TABLE plan_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('part','promise','not_included')),
  text TEXT NOT NULL,
  asked_by TEXT NOT NULL CHECK (asked_by IN ('owner','ai')),
  slice INTEGER CHECK (slice IS NULL OR (typeof(slice) = 'integer' AND slice >= 1)),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','dropped')),
  drop_suggested TEXT,
  rank INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (kind <> 'part' OR slice IS NOT NULL),
  CHECK (kind <> 'not_included' OR slice IS NULL)
);
CREATE INDEX idx_plan_items_project ON plan_items(project_id, slice, rank);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
