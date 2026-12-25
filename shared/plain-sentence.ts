// The check for a plain sentence: what a model's plain text must be before a person may see it. The plain-words job
// (server/engine/plain.ts) and the check of the promises (shared/promises.ts) both use it. Pure, no I/O.

export const MAX_PLAIN = 300;

const REFUSED: RegExp[] = [
  /`/,
  /\b[A-Za-z]+-\d+\b/, // a task id: N-12, V-099
  /\b[0-9a-f]{7,}\b/i, // a commit hash
  /\//, // a path
  /npm /i,
  /\.sh/i,
  /\b(?:Sonnet|Opus|Haiku|Fable)\b/, // a model name written as a name
  /\b(?:sonnet|opus|haiku|fable)[\s-]?\d/i, // a model name with its number, in any case
  /\bgpt[\s-]?\d/i, // a GPT model: GPT 5, gpt-4o
  /\b(?:claude|gemini|codex|llama|mistral|qwen|deepseek|grok)[\s-]?\d/i, // a model family with its number; the name alone is allowed
  /\bclaude-[a-z0-9]/i, // a model's full name: claude-…
  /\bgit\s+(?:add|apply|checkout|cherry-pick|clone|commit|diff|fetch|log|merge|pull|push|rebase|reset|revert|stash|status|switch|worktree)\b/i, // a git command
  /\b(?:npx|pnpm|pytest|tsc|eslint)\b/i, // a tool's command
  /\b(?:yarn|cargo|pip|docker)\s+(?:add|build|check|install|run|test)\b/i, // a command; the word alone can be ordinary English
  /(?:^|\s)--[a-z]/i, // a flag: --force
  /\w\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|rb|rs|go|java|php|css|html|md|yml|yaml|toml|lock|sql|db)\b/i, // a file name
  /\bexit(?:ed)?(?:\s+(?:with\s+)?code)?\s+\d/i, // an exit code
];

/** Whether a person may read this text as it is: not empty or padded, not too long, and free of everything refused above. */
export function isPlainSentence(value: string): boolean {
  if (value !== value.trim() || value === '' || value.length > MAX_PLAIN) return false;
  return !REFUSED.some((re) => re.test(value));
}

/** The plain text in a model's answer, or null when the answer is not exactly the schema's shape or the text is not plain. */
export function readPlain(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== 'plain') return null;
  const value = (raw as { plain: unknown }).plain;
  return typeof value === 'string' && isPlainSentence(value) ? value : null;
}
