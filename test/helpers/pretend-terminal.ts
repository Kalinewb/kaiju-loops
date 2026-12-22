// Loaded with --import into the started command by server-cli-password-terminal.test.ts: its piped input then counts
// as a terminal, so that the branch for typing a password runs without a real one.
process.stdin.isTTY = true;
