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

- "Lets make it the perfect ai coding tool." No confirmation dialogs (undo instead), no who-wrote-this labels, no
  experimental switches: a feature that ships is on. (The "no approval gate" part was replaced on 2026-12-22, below.)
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

## Decisions (the owner's, 2026-12-22)

These come from the owner's draft summary of the product and replace anything above that disagrees.

- **Who it is for:** people who vibe code and are starting with loops. Their pain: loops sprint, hit usage limits and
  lose the agents' work. The goal is quality software that can be maintained, not quick vibe coding.
- **Approvals:** the owner approves by default. In each project the owner picks what needs approval, and can turn
  approvals off for that project ("this is something that can be overwritten if someone wants to yolo"). No approval
  step exists outside this per-project choice.
- **One UI or two modes:** build both, so they can be tested side by side: the Simple and Advanced modes, and one UI for
  everyone where agent text is plain and the technical detail is one click deeper.
- **One owner per installation** stays (no multi-user accounts).
- **Providers:** people use different providers, some through an API and some through a CLI on a subscription (Claude,
  Codex, Gemini and others). Install, setup and pacing must work for both kinds.
- **License:** AGPL, the license most self-hosted apps use, once a lawyer has checked it. Until then the repo stays MIT.
- **Open:** whether the review agent can be turned off (on by default either way).

## Projects and loops (the owner's decisions, 2026-12-22)

Two modules in one app: creating and managing projects, and creating and managing loops. These replace anything else in
this document, `ARCHITECTURE.md` or `design/screens.md` that disagrees. The code still has one loop per project; the tasks named "Several loops per project" change that step by step. Do not start it inside another task.

- **The project is the main thing.** A loop always belongs to a project; a project can have several loops.
- **A loop is four choices:** its job, when it wakes, its team and its limits. People have no schedule of their own: the
  loop decides when work happens.
- **Each loop is paused on its own**, so building can stop while maintenance goes on.
- **Ideas are still shaped into tasks when the loops are paused.**
- **When a slice is ready and the owner has not looked at it yet,** only safe work goes on by default. Each project can
  change this to waiting for the owner, or carrying on with the next slice.

### Confirmed by the owner later the same day

The owner said yes to these five. Build them only through tasks that name them.

- **What the project owns:** one product manager, the plan, the approvals, the review rules and one merge queue. All its
  loops share them, and no loop can loosen them.
- **The lead** is mostly replaced by ordinary code (order, overlap, limits). An AI steps in only when something is stuck.
- **A new project starts with two loops:** "Build", on, and "Look after", off until the first release. A broken main line
  and urgent security fixes are handled before that too.
- **The confirmed mock becomes items in the plan.** Agents may suggest dropping an item, but only the owner can drop one.
  Every item says whether the owner asked for it or the AI added it.
- **Safe work means** fixing bugs in what is already built, adding missing tests, and security updates, with a limit on
  package updates. No new features, screens or data changes. When it runs out, the loop goes quiet.

### From idea to a working app (the plan the owner started, 2026-12-22)

1. **Tell:** the idea and a few questions. "Decide for me" is always a choice, and the app lists what it assumed.
2. **Choose a look:** three very different example screens. The owner points at what they like or do not like.
3. **Try the mock:** clickable, in a locked frame with no scripts, no internet and no access to VibMngr. What the AI added
   is marked "You didn't ask for this", with Keep or Remove.
4. **Check the promises:** one page of plain sentences the app must keep, and what is not included.
5. **Confirm:** the kept parts and the promises become plan items, with a rough usage estimate or a plain "not known yet".
6. **Try the first part:** the smallest usable version, a link, and two to four things to try.
7. **Answer:** Continue, Change something or Drop something. The next slice waits for this unless the project says otherwise.

Steps 1 to 5 need no repository and no loop: that is the dry run, and a real person tests it before steps 6 and 7 are
built. New code lives on the owner's own machine first, with "Copy to GitHub" as a choice. Web apps from one tested starter
come first. Left out for now: voice, the sparring agent, publishing to the internet, and other people's data.

## Ideas to build (the owner's draft, 2026-12-22; they join the build order, they do not reorder it)

- **First run:** a welcome that shows one screen at a time: owner account, AI provider and GitHub, pace, then "Start
  building" or "Look around". Local network only by default. No config files, little terminal. MCP servers and custom
  tools sit under an advanced path. The installer warns and asks before it adds anything extra.
- **Starting a project:** "What do you want to build?" (typed or spoken), questions that adapt to the answers,
  inspiration, then a plain summary and a clickable mock to confirm. What is confirmed becomes plan items, and only the owner can drop one.
  A sparring agent suggests without pushing (yes, no or later, with the cost stated). The planner flags projects that
  hold other people's data or have many users. Build one working slice at a time.
- **Dry run:** the project start can run without starting loops or repos, spending nothing beyond the agent that asks the questions and draws the looks and the mock.
  Used to test that flow once it is built.
- **Pace and budget:** paces like steady, make the week last, leave room for me, full speed (the names still need
  rewording). A forecast of usage, daily and total credit limits, clean pause and resume. Add agents gradually and
  show why the number changes.
- **Waiting:** an optional timeout: after a set number of hours waiting for the owner, a board of agents decides.
  Notifications are built in.
- **Quality:** a stuck detector with adjustable limits. Prevent merge conflicts, and flag and fix any that happen. A
  weekly check of what was built against the plan, extras included. Shared project memory.
- **Maintenance:** a standby that wakes on issues and pull requests. Dev and main branches, click-through QA with the
  owner's sign-off. Full history stays in the loop. Automatic backups with a tested restore, one-click updates with
  rollback, cleanup of temporary files.
- **Security:** sandboxed agents and a narrow GitHub token. Secrets stay out of the repo, and viewing them needs 2FA.
  Push-based 2FA, and a banner when the app is reached from outside the local network.
- **Screens:** one shared database for the UI and the agents. Newest message at the bottom, markdown rendered. Every
  task says which part of the app it touches. An alternative front door to try: a plain status paragraph with the
  talk box.
- **Around the product:** README, wiki and a "Report a bug" link to GitHub. Local models as an optional extra. A
  hosted service later, if it takes off.
- **To research:** usage limits per provider; review agents in the loop or on pull requests; logging in to providers
  from inside the app; voice transcription (local or cloud); what each agent needs to read; names for the paces.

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

Plain names, the same everywhere: **loop** (a team with one job on a project), **person** (one AI agent with a job),
**engineer**, **reviewer**, **lead**, **product manager**, **task**, **attempt**, **tests**, **main line** (the branch
everything merges into), **stage** (Prototype, In development, Maintained), **preset** (a ready-made team),
**machine** (where a loop runs), **provider** (whose AI a person uses). Never: oracle, gate, lane, runner (in the UI).

## The screens

`design/screens.md` lists every screen with its words. The drawn design is the canvas "Kaiju: loop control UI and flow" (named before the product was).
