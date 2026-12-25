# VibMngr: loop control UI — design spec for the canvas

Product: Kaiju Planner becomes the place where one owner sees and steers AI build loops (teams of Claude agents that
plan, build, test, review, merge and deploy code on their own). The owner is one person, not a manager of people.
The machine moves the work; the owner handles exceptions and direction. Design rule that follows: **exception first**.
Calm when all is well, loud only for what needs the owner.

## Design rules (apply on every screen)

1. Every waiting state names its cause, how long, and when it should end ("waiting for the tests · 3 ahead · 12 min").
   Never a bare "idle" or "waiting". Each status has a small "Why?" link.
2. Colour only carries state, and never alone: every state also has a word. Green = moving, amber = waiting too long,
   red = failed / tests fail on the main line, ink (the text colour itself) = needs you / selected / the one filled button.
3. One input for ideas and questions, reachable from every screen ("+ Idea").
4. Dense but calm: 14 px body in the device's own typeface (`system-ui`); ids in `ui-monospace`; no decoration, no
   gradients, no emoji, no left-border cards. It must not look like an AI product: see "Not an AI look" below.
5. Buttons and tabs at least 44 px tall. Real `<button>`, `<a>`, `<input>`+`<label>`, `<select>`.
6. Plain words. No jargon like "oracle", "gate", "lane". Say "tests", "engineer", "main line".

## Four appearances (a switcher in the top bar of every interactive artboard: Light, Dark, AMOLED, E-ink)

Implement as one class on the root (`t-light`, `t-dark`, `t-amoled`, `t-eink`) that sets CSS custom properties in
`<helmet><style>`; every colour in the markup is `var(--…)`. Default: Dark. Keep selection in `state`.

```
.t-dark{--bg:#121210;--panel:#1a1917;--sunk:#0c0c0b;--line:#35332e;--fg:#ece9e1;--mut:#a8a497;--acc:#ece9e1;--accfg:#121210;--ok:#5fcf8a;--warn:#eab04c;--bad:#ff8273;--oks:#15301f;--warns:#3a2a0c;--bads:#3b1714;--accs:#2a2823;--s1:#ece9e1;--s2:#eab04c;--s3:#5fcf8a;--s4:#716d62;--bw:1px;--r:6px}
.t-light{--bg:#f4f2ec;--panel:#fbfaf6;--sunk:#eae7df;--line:#cfcabd;--fg:#1b1a17;--mut:#5c594f;--acc:#1b1a17;--accfg:#fbfaf6;--ok:#1d6b3a;--warn:#8a4b00;--bad:#b3261e;--oks:#e0f0e2;--warns:#f7e9cf;--bads:#f9e1dd;--accs:#e6e2d6;--s1:#1b1a17;--s2:#b86e00;--s3:#1d6b3a;--s4:#8f8b7e;--bw:1px;--r:6px}
.t-amoled{--bg:#000;--panel:#000;--sunk:#000;--line:#37352f;--fg:#e6e3da;--mut:#a39f92;--acc:#e6e3da;--accfg:#000;--ok:#5fcf8a;--warn:#eab04c;--bad:#ff8273;--oks:#000;--warns:#000;--bads:#000;--accs:#000;--s1:#e6e3da;--s2:#eab04c;--s3:#5fcf8a;--s4:#716d62;--bw:1px;--r:6px}
.t-eink{--bg:#fff;--panel:#fff;--sunk:#fff;--line:#000;--fg:#000;--mut:#000;--acc:#000;--accfg:#fff;--ok:#000;--warn:#000;--bad:#000;--oks:#fff;--warns:#fff;--bads:#fff;--accs:#fff;--s1:#000;--s2:#555;--s3:#999;--s4:#ccc;--bw:2px;--r:2px}
.t-eink *{transition:none!important;animation:none!important;box-shadow:none!important}
```

- AMOLED: true black everywhere, surfaces told apart by 1 px lines only, so every tinted chip also has a border
  (`border: var(--bw) solid` = currentColor).
- E-ink: black on white, 2 px lines, no motion, no shadows, no grey text; state is told by words and by line style
  (solid = moving, dashed = waiting, double/thick = failed). Lists page with "Next page" instead of long scrolling, and
  the live board shows "Updated 16:17 · Update now" (a button) instead of refreshing by itself. Show that line only in
  the E-ink appearance.

## Artboards

### 1. `Main.dc.html` — the app (interactive PAGE, w 1440, `expand: "fill"`)

Top bar (wraps on narrow screens): wordmark "VibMngr"; project scope `<select>` (All projects, Notch, Kaiju Planner);
tabs **Now · Plan · Insights · Loops** (buttons, selected one underlined in accent); two small meters "Week 66%" and
"5-hour 42%" (thin bars with the text); loop pills "Notch · running" (green dot + word) and "Kaiju Planner · stopped";
a primary button "+ Idea"; the appearance switcher (four buttons in a segmented group, labelled "Appearance").

"+ Idea" opens a panel under the top bar: `<label>`"What should be built or fixed?" text input, a project select, button
"Add". After Add it shows: "Saved. The product manager is shaping it: it gets a size, a risk level and its checks, then
joins the queue." with a "Close" button.

**Now** (default tab). One screen answers: is it working, what is stuck, what needs me.
- Top line: "Today: 36 merged (Notch 6, Kaiju Planner 30) · 1 thing waits for you".
- While today's safety copy could not be made, a warning box under it (amber, no close button, because it is true until a
  copy works): "Warning: " and the server's sentence about why, with a button "See the safety copies" that opens the
  Account page's copies. It is not drawn when copies work.
- A red status line: "Notch: the tests fail on its main line since 01:22. 2 checks fail: 'no QML errors anywhere in the
  run', 'no QML errors in any of it'. Only Critical tasks run until it is green; the repair N-154 is being built."
  with a "Why?" link.
- Left column (about 300 px), heading "Needs you (2)":
  - Card "Question · Notch · blocks 3 plugins": "Three approved plugins have no repository yet: Device battery, Focus,
    Camera and mic light. Create them?" Buttons: "Create all three" (primary), "Choose", "Not now".
  - Card "Out of reach · Kaiju Planner": "The planner at 192.168.10.142:3210 could not be reached from the laptop, so
    the last sync was skipped." Buttons: "Try again" (primary), "Change address", "Dismiss".
  - Under them, a fold "Ask", closed at first (a details/summary line, at least 44 px, no motion). Open it and there is
    the input "Ask, or add an idea…" and three chips: "Why is it waiting?", "Merged today", "Failed today".
- The board, five columns with counts (columns wrap to fewer per row on narrow screens). Each card is a `<button>`:
  id (mono) and a priority letter chip (C red, H amber, M accent, with the full word as title/aria-label), the title,
  one status line "repo · what happens · how long", and a red problem line when the last attempt failed.
  - **Ready 168**: N-037 H "Now playing: Opens to, the readout press, and the idle budget" (notch · next up);
    N-044 H "Status icons: resting notch shows active Omarchy indicators"; N-045 M "Status icons: glyphs trail every
    activity line"; N-053 M "Hide while sharing: redact the notch's own lines". Then "and 164 more".
  - **Building 1**: N-154 C "notifications-omarchy.sh is green again: find what causes the binding loop"
    (notch · being built · for 14 minutes).
  - **Tests 6**: N-153 C "hosting.sh is green again: the stand-in bar gives Omarchy's Panel base a barForeground"
    (notch · waiting for the tests · for 9 minutes; problem: "Attempt 2 failed: ./dev/hosting.sh (exit 1)");
    C-190 H "Test the failure paths of dev/ids.sh and dev/lint.sh" (corners); F-053 H "Test that an unattended
    recording card closes itself" (face); E-043 M "Lutris switching setting and the gated list with game states"
    (egpu); F-048 M "Test what Settings says when the sudo or lock-screen switch fails" (face); P-054 M "Settings shows
    when the running shell refused part of a plugin change" (profiles). All: "waiting for the tests · for 9 minutes".
  - **Review 0**: "Nothing here."
  - **Merged today 6**: N-128 "Describe any installed plugin from its own manifest" (16:03); F-047 "g7-remove runs
    offscreen" (16:03); N-075 "Test offscreen that the Settings keyboard cursor keeps every row in view" (16:00);
    F-044 "Setup says when the build log cannot be read" (15:59); N-127 "A failed plugin list never reads as 'nothing
    installed'" (15:59); P-052 "A single plugin the shell refused says what to run" (15:58).
- Clicking a card opens a detail panel on the right, over the board (close button "Close"). It shows the clicked card's
  id, title, repo, status line and problem, then a five-step strip (Ready → Building → Tests → Review → Merged) with the
  current step marked, then for N-153 its attempts: "Attempt 1 · built · tests failed after 25 seconds",
  "Attempt 2 · built · tests failed: ./dev/hosting.sh (exit 1)", "Attempt 3 · waiting for the tests". Buttons:
  "Give a hint", "Move to top", "Stop", "Open the log". For other cards show the strip and the buttons only.
- Under the board, two folds, closed at first: "Figures" and "Team's moves" (with the number of moves). The browser keeps
  whether a fold is open, so new data does not close it. What needs the owner, what is broken and the board stay open,
  in the same order on wide and narrow screens.
  - "Figures" holds: "Engineers at work 1 of 6 · Waiting for the tests 6 · Waiting for a slot 1 · Merged today 6".
    With the note: "Why so many wait: one test run takes about 43 minutes and only one runs at a time."

**Plan**. Steering by goals and ideas, not by single tasks.
- "Goals, in order" (each row: rank, title, one line of progress, "Move up" / "Move down" buttons):
  1. Live board of what the loops do — "page and storage built; the loops do not send to it yet"
  2. Run records and statistics — "not started"
  3. Project stage sets the risk rules — "not started"
  4. Team presets and custom people in a loop — "not started"
  5. Set up a project for me — "not started"
  6. Four appearances: Light, Dark, AMOLED, E-ink — "not started"
  7. Remove the approval gate, the confirmations, the labels and the experimental switches — "decided, not started"
- "Queue" (the next tasks in the order they will be taken; rows: position, id, title, project, priority, a "Top" button):
  the four Ready cards above.
- Below the lists, a button "Show 2 closed goals" ("Hide" when open; it is not drawn with none). It opens the goals
  marked Done or Dropped, newest first, five to a page: title, "Project · Dropped" and a button "Open again". Open again
  puts the goal back at the end of the list at once and offers Undo, so a wrong press on "Dropped" is never out of reach.
- "Ideas" (what the owner typed, newest first; each with "Shape it" primary and "Drop"):
  "Set a goal per loop: done fast, or consistent"; "Team presets, and my own presets"; "Set up new people in a loop:
  audits and more"; "Appearances: Light, Dark, AMOLED, E-ink"; "Risk level from whether a project is in development or
  maintained".

**Insights** (heading line: "Since 15 Dec · Notch 174 attempts, Kaiju Planner 165 attempts · the time includes hours
the laptop slept"). Every chart's title is the question it answers. The tiles and the finding box stay open; each of the
four charts below is a fold, closed at first and titled with its question. A chart that was opened stays open over a new
time range or new data.
- Four tiles: "Merged" 137 (Notch 43 · Kaiju Planner 94); "Attempts that ended in a merge" Notch 25% · Kaiju Planner
  57%; "Cost per merged task" Notch $5.26 · Kaiju Planner $2.21; "Spent on work that did not merge" Notch $41 of $118 ·
  Kaiju Planner $2 of $155.
- A finding box: "Tests are the bottleneck in Notch. 6% of an attempt's time is model work. One test run takes about
  43 minutes and only one runs at a time." Button: "Try two test runs at once".
- "Where does an attempt's time go? (Notch)": one stacked horizontal bar: Waiting to start 49%, Building 5%,
  Checks and tests 45%, Review 1%, with a legend that repeats each word and figure. Under it: "Kaiju Planner: 62% of the
  time is model work."
- "How many merged each day? (Notch)": bars for 15 Dec 20, 16 Dec 2, 17 Dec 0, 18 Dec 0, 19 Dec 21, 20 Dec 6, with the
  number on each bar.
- "Why do attempts fail?": two small horizontal bar lists. Notch: Waited because the main line was red 25, Tests 18,
  Change rules 13, Review 9. Kaiju Planner: Review 14, Change rules 11, Tests 2, Merge conflict 2.
- "Who spends the money? (Notch, $226)": Engineers 43%, Lead 17%, Reviewer 9%, Feature designer 8%, Polish auditor 6%,
  Product manager 6%, Planner sync 5%, QA auditor 5%, Tester 1% (horizontal bars).
- Dollar note: "Dollar figures are estimates at API prices, not a bill."

**Loops**. Two project cards and a link to the loop page.
- "Notch" — stage "In development" · preset "Product team" · goal "Steady" · runs on "This laptop (its tests need a
  screen)" · "running" · "6 engineers". Link/button "Open loop".
- "Kaiju Planner" — stage "In development" · preset "Product team" · goal "Steady" · runs on "Server, container 106" ·
  "stopped: ready to start" · "6 engineers". "Open loop" is `<a href="Loop.dc.html">`.
- A button "Add a project" as `<a href="Setup.dc.html">`.

### 2. `Loop.dc.html` — one project's loop (interactive PAGE, w 1440, `expand: "fill"`)

Title "Kaiju Planner · loop". Same appearance switcher. A back link `<a href="Main.dc.html">` "Back to the app".

**The page is short.** `/loop/:project` holds the back link, the project's loops (start, pause, add a loop) and three
large links, each with one line: "Team" (who gets what work, who is in this loop and your own presets), "Checks and
approvals" (what waits for your OK, how changes are tested, sensitive areas and how careful the loop is) and "Settings"
(the preset, goal and pace, how setup opens and the project's details). Each opens its own page (`/loop/:project/team`,
`/checks`, `/settings`) with only its sections and a link "Back to the project". The sections below are unchanged:
Preset and Goal are on Settings, Stage and risk is on Checks, People, "Who gets what" and presets are on Team.

Four sections, top to bottom. Selecting a preset, a goal or a stage is live (`state`), and the page shows what the
choice changes.

- **Preset** ("Start from a team. Everything below can still be changed."): a row/grid of selectable cards. Selected:
  "Product team". Each card: name, one line, and the people in it.
  - Prototype crew — "Get something working. No review, light tests." People: Product manager, 2 engineers.
  - Product team — "Build features with review and testing." People: Product manager, Lead, engineers, Reviewer,
    QA tester, Feature designer.
  - Maintenance team — "Keep a live product healthy. Small, safe changes." People: Product manager, Lead, 2 engineers,
    Reviewer, QA tester, Security auditor, Dependency updater, Release manager, Docs writer.
  - Stabilise — "No new features. Find and fix bugs." People: QA tester, 3 engineers, Reviewer, Flaky-test hunter.
  - Release push — "Finish a fixed list by a date." People: Lead, engineers at full count, Reviewer, Release manager.
  - Audit only — "Nobody changes code. Auditors file what they find." People: Security, Accessibility and Performance
    auditors.
  - Library — "A package others build on." People: Architect, engineers, Reviewer, Compatibility tester, Docs writer.
  - A last card with a dashed line: "Save this setup as my preset" (button) and a small link "Import a preset file".
- **Goal** ("What matters most for this loop?"): two large selectable cards plus one field each.
  - "Finish fast" — "Use everything available now. More engineers at once, stronger models, two attempts on hard
    tasks. The weekly limit can run out early." Field: "Finish by" (date input).
  - "Stay steady" (selected) — "The same amount of work every day. Never runs out before the week resets. Audits keep
    running." Field: "Share of the week it may use" (select: 25%, 50%, 75%).
  - Under them one line that changes with the choice: steady = "At this pace the week lasts until it resets on Monday
    15:00."; fast = "At this pace the week's limit is reached before it resets. The loops then wait."
- **Stage and risk** ("How careful should the loop be?"): three selectable buttons Prototype / In development
  (selected) / Maintained, and a table whose selected column is highlighted:

  | | Prototype | In development | Maintained |
  |---|---|---|---|
  | Tests for each change | the change's own | its own and what it touches | the whole suite |
  | Review | none | AI reviewer | AI reviewer, and you for high risk |
  | Merge | automatic | automatic | automatic for low risk, yours for high |
  | Deploy | after every merge | after every clean batch | when you release |
  | When the main line fails | keep going | stop the line, repair first | stop, undo the change |
  | Size of a change | any | medium | small |

  Under it: "A change is raised one level when it touches a sensitive area." with editable chips: "login and tokens",
  "database changes", "deploy scripts", and a button "Add an area".
- **People** ("Who is in this loop"): a grid of person cards. Each: name, what they do in one line, model, when they
  run, share of the spend, and an on/off checkbox labelled "Working".
  - Product manager — turns goals and ideas into tasks with checks · Sonnet · when the queue runs low · 6%
  - Lead — decides who works on what, answers the team · Sonnet · every few minutes · 17%
  - Engineers (6) — build one task each, in parallel · Sonnet, Opus for hard tasks · always · 43%
  - Reviewer — reads every change before it merges · Opus · every change · 9%
  - QA tester — uses the app like a person and reports bugs · Sonnet · after every 5 merges · 5%
  - Polish auditor — checks wording, spacing and consistency · Sonnet · daily · 6%
  - Feature designer — proposes features that fit the goals · Opus · when ideas run low · 8%
  - Then a dashed card "Add a person" (button). Under the grid, the add form, already open:
    - `<label>` "What should this person do?" textarea with the text "Check every change for security problems:
      secrets, missing permission checks, unsafe input."
    - Templates (chips): Security auditor, Accessibility auditor, Performance auditor, Docs writer, Dependency
      updater, Release manager, Translator, Database reviewer.
    - "May" (radio): Read and report · Open tasks · Change code.
    - No "Runs" choice: a person has no schedule of their own, the loop decides when work happens. People who look
      around on a schedule sit in the team's checking loops. The lead, reviewer and product manager show theirs as text.
    - "Model" (select): Haiku · Sonnet · Opus.
    - "Share of the spend" (select): 2% · 5% · 10%.
    - Button "Write the instructions for me" (primary) and the note: "You get the full instructions to read and edit
      before the person starts."

### 3. `Setup.dc.html` — add a project, set up for me (PAGE, w 1440, `expand: "fill"`, static)

Title "Add a project". Back link to `Main.dc.html`. Four numbered steps laid out as four columns (stack on narrow):
1. "Where is the code?" — input with "https://github.com/Kalinewb/kaiju-planner", or a "Choose a folder" button; "Runs
   on" select (Server, container 106 · This laptop).
2. "Reading the project" — a checklist with done marks: "Language and tools: TypeScript, Node 24, React", "How to
   test it: npm test (594 test files)", "Tried the tests: they run", "How it is released: deploy script to the server",
   "How active it is: commits every day".
3. "What I suggest" — editable lines, each with an "Edit" link: Stage "In development — it is deployed, and you are its
   only user"; Preset "Product team"; Goal "Stay steady"; Sensitive areas "login and tokens, database changes, deploy
   scripts"; First goals "the seven goals from the Plan".
4. "Start" — "The first task starts within a few minutes. You will see it on Now." Primary button "Start the loop" as
   `<a href="Main.dc.html">`, secondary "Try one small task first".

### 4. `Tasks.dc.html` — how a task is handled (a diagram; read `artifact-type/reference/diagrams.md` FIRST)

A left-to-right flow of placed boxes joined by lines (not one `<svg>`), fixed size about 1440×760, title "How a task is
handled". Boxes, in order, each with one line under the name:
1. Intake — "an idea, a bug the tester found, an auditor's finding, a failing test"
2. Triage (Product manager) — "duplicate? size, kind, risk, checks; too big is split"
3. Queue — "repair first, then Critical, then the order of the goals"
4. Build (Engineer) — "one task, fresh start, checks its own work before handing over"
5. Tests — "what the stage asks for"
6. Review (Reviewer) — "blocking findings go back"
7. Merge — "automatic unless the risk rules say it is yours"
8. Deploy and watch — "the tester uses the result"
Below the main line, three return paths as labelled boxes with arrows back: "Failed: back to Build with what failed, up
to 3 times", "Still failing: a stronger model, then split it, then it Needs you", "Unclear or risky: Needs you (a
question with buttons)". A small legend: "Severity is how bad a problem is (set by who found it). Priority is the order
it is done in (set by the product manager from the goals)." And: "Triage ends in one of three: now, later, never."

### 5. `Phone.dc.html` — Now on a phone (fixed 390×844, static, Dark)

Top: "VibMngr" and "+ Idea". Then "Needs you (2)" with the two cards from Now, full width with large buttons. Then the
red status line. Then the stages as collapsed rows with counts: "Ready 168", "Building 1", "Tests 6" (this one open,
showing N-153 and C-190 cards), "Review 0", "Merged today 6". Bottom tab bar: Now, Plan, Insights, Loops.

## Layout on the canvas

Row 1: Main (0,0, 1440 wide), Loop (1520,0), Setup (3040,0). Row 2 (120 px below the tallest of row 1): Tasks, Phone.
Mark `Main` and `Loop` `"is_interactive": true`. Launch: `{"view":"canvas"}` once there are several artboards.

## Feedback menu (added by the owner: "a simple menu where I can send things I think are good or bad, also if I want to select something specific")

In `Main.dc.html`, next to "+ Idea" in the top bar, a button "Feedback". It opens a small panel (same place as the
Idea panel, only one of the two open at a time), interactive through `state`:
- Heading "Tell the team".
- Two large toggle buttons side by side: "Good: keep doing this" and "Bad: change this" (one selected at a time;
  selected = accent fill; each also has a word, never colour alone).
- "About" (radio group): "The last change" (shows "N-128 · Describe any installed plugin from its own manifest") ·
  "A task I pick" (a select listing the board's cards) · "Something on the screen" (a button "Pick it on the screen";
  after pressing it the line reads "Picked: the Merged today column" as an example of what a pick looks like).
- `<label>` "Say more (optional)" one-line input.
- Button "Send" (primary). After Send the panel says, depending on the choice:
  good = "Saved as a lesson: the team keeps doing this."
  bad = "Saved. The product manager turns it into a task or a rule, and tells you which."
- Also: in the card detail panel on Now, for a card in "Merged today", two buttons "Good" and "Bad" under the strip.

In `Phone.dc.html`, the top bar has "+ Idea" and "Feedback".

## Providers and machines (added by the owner: "a community scripts service that anyone can use with almost any AI provider")

In `Main.dc.html`, the **Loops** tab gets two more sections under the project cards:
- "AI providers" ("Each person in a loop can use a different one."): rows with name, how it connects, state, and a
  button. "Claude · your Claude plan · connected · used by every person today" (button "Settings"). Then not-connected
  rows, each with a "Connect" button: "OpenAI Codex", "Google Gemini", "OpenCode", "A local model (Ollama)",
  "Any OpenAI-compatible address".
- "Machines" ("Where the loops run."): "Server, container 106 · 8 cores, 16 GB · ready · runs Kaiju Planner";
  "This laptop · running · runs Notch (its tests need a screen)". Button "Add a machine" with the note "One command on
  the machine installs the runner."
In `Loop.dc.html`, each person card's model line names the provider too ("Claude · Sonnet"), and the add-person form's
"Model" select is grouped by provider (Claude: Haiku, Sonnet, Opus; then "Connect another provider…").
In `Setup.dc.html`, step 1 gains a line: "AI provider" select (Claude · connected).

## Agent assigning (added by the owner: "I want agent assigning")

Every task has an assignee: a person of the loop (an AI agent with a name, a job and a model) or the owner.
- **On each board card** (Main, Now): a small assignee chip at the bottom right, initials in a circle plus the name as
  title/aria-label and visible text on Building/Tests/Review cards. Use: N-154 "Engineer 3 · Sonnet"; N-153 "Engineer 1 ·
  Opus"; C-190 "Engineer 4 · Sonnet"; F-053 "Engineer 2 · Sonnet"; E-043 "Engineer 5 · Sonnet"; F-048 "Engineer 2 ·
  Sonnet"; P-054 "Engineer 6 · Sonnet"; Ready cards "Not assigned yet"; Merged cards none.
- **In the card detail panel**: a row "Assigned to" with a `<select>`: "Automatic (the lead decides)", "Engineer · Sonnet",
  "Engineer · Opus", "Security auditor", "Me: the loop leaves it alone". Under it one line giving the reason for the
  current assignment, in plain words. For N-153: "Engineer 1 on Opus: it failed twice on Sonnet, so the lead moved it
  to a stronger model." For others: "Engineer N: free, and no other task touches the same files."
- **On Now, under the board's figures**, a short "Team's moves" feed, timestamped, newest first (plain lines, no links):
  "16:12 · Lead moved N-153 to an engineer on Opus after two failed attempts";
  "16:10 · Lead gave Corners one engineer: no task of its had run for 33 minutes";
  "16:03 · N-128 and F-047 merged";
  "15:46 · Lead moved N-037, N-075 and N-128 to High and made E-033 Critical".
- **In `Loop.dc.html`**, a fifth section "Who gets what" ("Rules the lead follows when it assigns work. First match
  wins."): rows, each with "Edit" and "Remove", and a button "Add a rule":
  "Database changes → Engineer on Opus, then Database reviewer";
  "A task that failed twice → Engineer on Opus";
  "Wording and spacing → Engineer on Haiku";
  "Everything else → the next free engineer on Sonnet".
  And one line of load under the People heading: "Engineers 1 of 6 at work · Reviewer 0 waiting · QA tester idle".

## Two ways to manage (added by the owner: "I personally like a guided wizard style, but I want both kinds of management")
Every setup (a project, a loop, a person, a preset) is available as a guided wizard (one question per step, Back/Next,
progress "Step 2 of 5") and as one page with all settings. A "Guided / All settings" switch on the loop page; the
choice is remembered. Both edit the same settings.

## Two modes (added by the owner: "We should make 2 modes. simple and advanced.")
Simple: for anyone without technical knowledge. Plain words; ids, models, commands, addresses and logs hidden until
"Show technical detail". Advanced: everything. Every recorded failure, reason and status has a technical text and a
plain summary. The mode is separate from Guided / All settings, but Simple starts in Guided and Advanced in All settings.

## Not an AI look (added by the owner: "I do not like the typical purple ai theme stuff. make it not ai")
The look is ink on paper, like a well-made instrument or a printed report, not an AI product.
- No purple, violet or indigo anywhere, and no blue-tinted greys. Neutrals are warm (paper and ink).
- No accent colour. The one filled button, the selected tab and the focus ring are ink: the text colour itself.
  Colour appears only where it means a state: green = fine, amber = waiting or slow, red = broken.
- No sparkles, stars, wands, robots, glows, glass, blurred blobs, gradients or animated shimmer. No chat bubbles.
- No "magic", "smart", "AI-powered", "copilot" or "assistant" in the words. Say what happens: "Write the
  instructions for me", "Read my project and suggest the setup". The word AI appears only where it names the thing
  being chosen ("AI provider").
- The device's own typeface, corners of 6 px, 1 px lines, tabular figures. Square-ish, not pill-shaped.
