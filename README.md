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
a safety copy of it every day in `data/daily-copies`, keeping the last seven, and one more before it opens data that an
older version made. Keep that folder safe: it holds your login.

Other settings, all optional: `PORT` (default 3210), `HOST`, `VIBMNGR_SESSION_DAYS` (how long a login lasts, default 14).

## Test it

```
npm run typecheck
node --test test/
```

Server tests only: `node --test test/server-*.test.ts`.
