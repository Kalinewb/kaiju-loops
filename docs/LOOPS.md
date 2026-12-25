# Loops: how they are put together, where they run, and where things go

The owner's structure for loops (2026-12-25), written so screens, visuals and agents all use the same picture.
Words follow `PRODUCT.md` ("Words the product uses"). Where this file and the code disagree, the code is the fact and
this file is corrected.

## 1. The parts of a loop

A **loop** is a team working on one **project**. It is set up from five parts:

| Part | What it is | Set where |
|---|---|---|
| **Project** | The code (a git repository), its **stage** (Prototype, In development, Maintained) and its sensitive areas | Add a project |
| **Team** | The **people**: engineers, reviewer, lead, product manager, auditors and own roles. Each has a job, instructions, a **provider** and a model | A loop's Team page, or a **preset** |
| **Goal** | Done fast, or steady and consistent. Sets the pace, the number of engineers and when the strong model is used | A loop's page |
| **Machine** | Where the people's tools run: the git clone, builds and tests | Machines |
| **Host** | Where the finished program runs for its users (see section 3). Optional | A project's page |

A task moves: idea or finding → triage (product manager) → ready → building (engineer) → tests → review (reviewer)
→ merged → (released to the host). The stage decides which tests run and what happens when the main line breaks.

## 2. The hand-made loop on container 106, compared

VibMngr was designed as the hand-made build loop (`~/Work/vibmngr-suite/loop`, bash and python) turned into a product.
That loop builds VibMngr today. Each of its parts has a place in VibMngr:

| Hand-made loop | VibMngr |
|---|---|
| `repos.json` entry | Project |
| `run.sh`, 8 lanes | Engineers: slots on a machine |
| `coord.sh` | Lead (a person, run on a schedule) |
| `plan.sh`, `pm.sh`, `GOALS.md` | Product manager, and the loop's goal |
| `PROMPT.md` | The engineer's instructions |
| `backlog.json` | Tasks; the Plan screen |
| `oracle.sh`, a task's `acceptance` | Tests, chosen by stage and risk |
| `guard.sh`, `protected.txt`, `hard.txt` | The guard, and a project's owner-only paths |
| review step | Reviewer (a person) |
| `deploy.sh` | Release: the deploy job |
| `nightly.sh` | Batch run on the main line; find and revert the change that broke it |
| team channel, `notify.md`, `needs-human.md` | Events, and Needs you |
| `usage.py`, `budget.sh` | Pace |
| `STOP` file, lock files | Stop button; leases |
| `sandbox.sh` | The runner's sandbox |

What the hand-made loop does that VibMngr does not yet:

- It repairs its own scripts (the owner allowed it, 2026-12-20). VibMngr has no role that improves the loop itself.
- Its operator can edit any prompt, rule or limit in a file at once; VibMngr exposes only what its screens offer.
- Its operator controls what agents do: the whole prompt, allowed commands and network (`worker-settings.json`),
  budgets, protected paths. In VibMngr the base prompt per job is one fixed sentence the owner only appends to, tools
  and budgets are fixed in code, and no screen sets protected paths (review of `next` at bba9001, 2026-12-25).
- Settings on screen that the engine does not read yet (same review): a person's share of the spend, a rule's second
  person, most ready-made jobs beyond product manager, lead, engineer and reviewer, and the providers without an
  adapter (Codex, Gemini, OpenCode). Proposed rule, for the owner to decide: a setting ships only when the engine reads it.
- (Add each gap found while moving VibMngr's own development into VibMngr; see section 6.)

## 3. Machines, hosts and providers are three different things

| | What it is | Example | Needs to join? |
|---|---|---|---|
| **Provider** | Whose AI a person uses: an account or an address | Claude (a login), an API key, a local model on the network | No: an address and a key |
| **Machine** | A computer where the people's tools run | The VibMngr server itself; a laptop with a desktop for screen tests | Yes: the one line from "Add a machine" |
| **Host** | A server that runs a program a loop builds | A container that serves the shop's website | No: VibMngr reaches it to update it |

- **One server is enough.** A new install puts the web app and one machine on the same computer. "Add a machine" is
  for the few cases that need more: a project that needs a particular computer (a desktop with a screen, macOS, a GPU),
  hosting on something small while building on something strong, or more room for tests. Simple mode does not show it
  until asked.
- A local AI model is a **provider**, not a machine: the model runs where it runs, and the people reach it by address.
- **Accounts.** Each machine signs in to its providers on its own, so two machines can use two accounts. Two accounts on
  one machine need no second machine. Spreading one person's work over several subscription accounts may break a
  provider's terms: check them first.

## 4. Hosts (the owner's idea, 2026-12-25)

"Add a host" adds a server that runs one program being developed. A project names its host; when its main line is green
VibMngr updates the host, checks that it is healthy and goes back if it is not.

Ways to reach a host, from least to most power needed:

1. **Same computer.** The program runs as a service next to VibMngr. VibMngr may only run that program's update
   script and restart that one service (section 5). Not built yet.
2. **Update agent on the host.** A small updater installed on the host with one command, like "Add a machine": it pulls
   the released version, restarts, checks health, goes back on failure, and reports. VibMngr only moves a branch.
   (The `pull` deploy mode moves the branch today; the updater itself is not installed by VibMngr yet: the one on 106,
   `vibmngr-update`, was set up by hand.)
3. **ssh to an ordinary server**, with a key that may run one update command only. Not built yet.
4. **Proxmox container over ssh** (`ssh` mode in `runner/deploy.ts`): snapshot, update, health, roll back. Needs root on
   the Proxmox host, which can do anything to every container: only for an owner who chooses it knowingly.

## 5. What VibMngr may and may not do (permissions)

VibMngr changes code and ships it. It never needs to be root, and it is not.

| Part | Runs as | May | May not |
|---|---|---|---|
| Server (web app, brain) | its own user | keep the data, decide the next step | run agent tools or repository code |
| Machine (runner) | the person's or its own user, agents inside a sandbox | git, builds, tests, the provider's tool, in the project's folder | read the owner's secrets, other projects, system files |
| Host update | a fixed, named action per host | update that one program and restart it | anything else on the host |

Anything that needs root is one narrow, named action that the owner switches on once (for example a rule that lets
the machine's user restart one service), never a general root login. Installing system packages, changing other
services, ssh keys and the Proxmox host stay with the owner.

## 6. Moving VibMngr's own development into VibMngr

Two copies on container 106, so a bad release cannot stop the loop that would fix it:

- **Stable copy**, http://192.168.10.214:3220 (`/opt/vibmngr-stable`, service `vibmngr-stable`, data
  `/var/lib/vibmngr-stable`): runs the loop that builds VibMngr. Upgraded by hand, to a version that has proven itself.
  Password in `/root/vibmngr-stable-password`.
- **Preview copy**, http://192.168.10.214:3210 (`/opt/vibmngr`): takes every release automatically (`vibmngr-update.timer`).
  This is the one to look at.

Steps:

1. A machine joins the stable copy (done 2026-12-25: "Add a machine" installed and joined on the first try, then the
   runner quit whenever it had no work; fixed).
2. One real task on a throwaway project, from idea to merged.
3. VibMngr builds VibMngr beside the hand-made loop, with a few engineers on separate tasks; compare.
4. Switch. The hand-made loop stays as the fallback and the reference until VibMngr does all it does.

## 7. Screenshots for agents

Today the people cannot see a screen: there is no browser on the machines, and screen tests render without one.
Needed: headless Chromium on the machine, and a preview step that starts the branch on a free port with sample data,
takes pictures at phone and desktop size in the four appearances, and attaches them to the task for the reviewer and
the owner (before and after).
