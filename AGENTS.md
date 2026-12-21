# Rules for coding agents

Read `docs/PRODUCT.md` (what this is), `docs/ARCHITECTURE.md` (how it is built, and the task list) and, for anything a
person sees, `docs/UX.md` and `docs/design/screens.md` (every screen with its exact words). `docs/REFERENCES.md` names the owner's
three references for everything; check them before designing anything new.

## Layout

- `server/`: Hono API, SQLite, the engine's decisions (`server/engine/`). Never runs agent tools or repository code.
- `runner/`: runs jobs on a machine: git, worktrees, checks, provider adapters (`runner/adapters/`).
- `shared/`: pure functions and types used by both and by the web app. No I/O.
- `web/`: React app. `web/src/styles/tokens.css` holds the four appearances.
- `test/`: `node:test`. One file per behaviour area.

## Rules

1. **Plain words in everything a person reads.** The names in `docs/PRODUCT.md` ("Words the product uses"), nothing else.
2. **Every recorded failure, reason, status and assignment has both wordings**: `_code`, `_tech`, `_plain`. A plain
   text always exists, from `shared/words.ts`, before any model improves it.
3. **Every wait has a cause.** No `waiting_*` phase is written without one.
4. **No confirmation dialogs, no experimental switches.** Change it and offer Undo. Approvals are the owner's choice per
   project (on by default, the owner can turn them off); add no other approval step. See `docs/PRODUCT.md`.
5. **Never lose data.** A schema change is a new numbered migration with a test that upgrades every earlier schema.
6. **Provider details stay in their adapter.** The core knows tiers, effort, access, budget and `RoleResult` only.
7. **Secrets never reach the database, a log, a test fixture or a commit.**
8. **A test for every behaviour; never weaken or delete a test to make a change pass.** Run the cheapest check that
   judges your change while you work, and the three commands below before you say done.
9. **No new dependency** without a reason written in the change.
10. **Markup never holds a raw colour**; use the tokens. Every target is at least 44 px. Check all four appearances.
11. Stay inside the files your task names. If you need another file changed, say so in your report instead.

## Done means

`npm run typecheck`, `npm test` and `npm run build` all pass, and you ran them yourself.

## Where things come from

Infrastructure is lifted from Kaiju Planner (`/home/graveklar/Work/kaiju-planner-board`, read-only), and engine
behaviour is ported from the loop scripts (`/home/graveklar/Work/notch-suite/loop`, read-only), test cases first.
`docs/ARCHITECTURE.md` section 8 lists what to lift and what to strip. Never edit either source.
