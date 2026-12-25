# VibMngr

A self-hosted service where one person sets up and steers loops: teams of AI coding agents that plan, build, test,
review, merge and deploy code on their own, across several projects. The machine moves the work; you handle the
exceptions and the direction.

## Run it on your own computer

You need Node 24 or newer.

```
npm install
npm run set-password
npm run build
npm start
```

1. `npm install` fetches what VibMngr needs.
2. `npm run set-password` asks you to choose a password (at least 12 characters). Nothing shows while you type.
3. `npm run build` builds the web app.
4. `npm start` starts VibMngr. Open http://localhost:3210 and sign in with your password.

Your data lives in the `data` folder next to the code (set `VIBMNGR_DATA` to keep it somewhere else). VibMngr makes
a safety copy of it every day in `data/daily-copies`, keeping the last seven.
When you put a copy back, VibMngr first makes a copy of how things are now, so you can undo it, and keeps the ten newest of
these. Copies you asked for are never removed.

Before a new version of VibMngr opens your data for the first time, it also saves a whole copy in
`data/pre-update-copies`. The 10 newest of these stay, and so does the newest one from each earlier form of the data.
Older ones are removed, so copy one you want to keep to another place. Keep the `data` folder safe: it holds your login.

Other settings, all optional: `PORT` (default 3210), `HOST`, `VIBMNGR_SESSION_DAYS` (how long a login lasts, default 14).

## Add a machine

Loops only do their work on a machine that has joined VibMngr. Until one has, nothing runs. The computer you started
VibMngr on can be that machine, or you can use another one.

1. Open VibMngr, go to the Loops tab, open Machines and press "Add a machine".
2. VibMngr shows one line. It looks like this, with your own address in place of `<server>` and its own code:
   `curl -fsSL https://<server>/install-runner.sh | bash -s -- --join CODE --server ...`
3. Paste that line into a terminal on the computer that will do the work, and press Enter. The code works once and for
   10 minutes. If it runs out, press "Add a machine" again for a fresh line.

`install/runner-install.sh` is the script behind that line. It installs the runner for the user who runs it (run it as
yourself, not with `sudo`) and keeps it running as a service. It is safe to run again: it updates the files, keeps the
machine's token and restarts the service. It never prints the code or the token. If the computer has no service
manager it can use, the script says so and prints the command to start the runner by hand.

The computer needs Node 24 or newer, git and curl (the script also needs tar to unpack the download). The script checks
for them and says what is missing. The AI tool you use (for example Claude Code) must also be installed and signed in on
that computer, because the work is done there.

To see what the script would do without changing anything, add `--dry-run` to the end of the line.

### Run the runner by hand

If you would rather not use the script, run the runner yourself from a VibMngr folder on that computer. Join once with
the code from "Add a machine" and your VibMngr address:

```
npm run runner -- --join CODE --server URL
```

After that, start it with:

```
npm run runner
```

The first command trades the code for a private token, saves it in the runner's folder and stops. The runner always
needs to know where VibMngr is, so either add `--server URL` to the second command too, or set `VIBMNGR_SERVER` once.
The runner's folder is `/var/lib/vibmngr-runner` unless you choose another with `--home` or `VIBMNGR_RUNNER_HOME`
(use the same one both times). All the options are described at the top of `runner/index.ts`.

## Sample data

Sample data is a set of made-up projects, so that you can look around before you add your own. Removing it leaves your
own projects alone. The Now screen has buttons for this too: "Fill with sample data" while it is still empty, and
"Remove sample data" while the sample data is there. From a terminal, in the VibMngr folder:

```
node server/cli.ts sample
node server/cli.ts sample --status
node server/cli.ts sample --remove
```

The first fills the sample data, the second says whether it is there, and the third removes it. If VibMngr is running,
it shows the change within a few seconds. The commands use the same data folder as VibMngr itself, so if you set
`VIBMNGR_DATA` for VibMngr, set it for them too.

## Test it

```
npm run typecheck
npm test
```

Server tests only: `node --test test/server-*.test.ts`.
