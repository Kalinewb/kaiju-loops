# VibMngr: what it is

A self-hosted service where one person sets up and steers **loops**: teams of AI coding agents that plan,
build, test, review, merge and deploy code on their own, across several projects.

End goal (owner, 2026-12-20): "a community scripts service that anyone can use with almost any ai provider."
That means a one-command install, the loop engine shipped inside the product, and a provider layer so each person in
a loop can use Claude or another provider.

## Who it is for

One owner per installation, who may have no technical knowledge. The machine moves the work; the owner handles
exceptions and direction. The owner is not a manager of people and should not have to manage the tool either.

## Decisions (the owner's, 2026-12-20, in their words where quoted)

- "Lets make it the perfect ai coding tool." No approval gate, no confirmation dialogs (undo instead), no
  who-wrote-this labels, no experimental switches: a feature that ships is on.
- "I want modular loop managment, risk factor based on if a a project is in dev or meintained. Setup with ai. quick
  ideas. simple to use. Good quality data. Statistics. charts."
- "I want apperances: Light, dark, amoled, eink."
- "I want to be able to set up new 'people' in a loop, audits, etc."
- "make presets for loops. i want to be able to also make custom presets."
- "We need to be able to set a goal if we want to be done fast or just consistency."
- "a simple menu where i can send things i think is good or bad, also if i want to select something specific."
- "I want agent assigning."
- "I want S tier level of ui/ux. use https://lawsofux.com/" (see `UX.md`).
- "I also personally like a guided wizard style. but I want both kinds of managment."
- "We should make 2 modes. simple and advanced. Simple should be more for anyone that does not really have any
  technical knowledge and knowhow. So technical text is made easier and hidden unless needed."
- "I want to test no more than needed." The cheapest check that judges a change.

## How it is built (decided under the owner's delegation, 2026-12-20)

- A new repository, on the stack Kaiju Planner proved: Node 24 running TypeScript directly, Hono, React with Tailwind
  and Vite, SQLite through `node:sqlite`, `node:test`, almost no dependencies.
- Kaiju Planner's infrastructure is lifted (login, access tokens, backups, the Proxmox installer, the phone app shell,
  test helpers). Its domain model is not.
- The loop engine, until now a set of scripts on one laptop (`~/Work/notch-suite/loop`), becomes a runner inside the
  product. Those scripts are the behaviour reference.
- The foundation is built in a directed session. From then on a build loop on the server builds the product, and
  later the product runs its own loop.

## Words the product uses

Plain names, the same everywhere: **loop** (a team working on one project), **person** (one AI agent with a job),
**engineer**, **reviewer**, **lead**, **product manager**, **task**, **attempt**, **tests**, **main line** (the branch
everything merges into), **stage** (Prototype, In development, Maintained), **preset** (a ready-made team),
**machine** (where a loop runs), **provider** (whose AI a person uses). Never: oracle, gate, lane, runner (in the UI).

## The screens

`design/screens.md` lists every screen with its words. The drawn design is the canvas "Kaiju: loop control UI and flow" (named before the product was).
