// Appends a time-tracking event to TIME_LOG.jsonl. Called by Claude Code hooks.
// Usage: node timelog.mjs <event>
import { appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const event = process.argv[2] || "unknown";
const projectDir =
  process.env.CLAUDE_PROJECT_DIR || resolve(dirname(fileURLToPath(import.meta.url)), "..");

try {
  const line = JSON.stringify({ event, at: new Date().toISOString() }) + "\n";
  appendFileSync(join(projectDir, "TIME_LOG.jsonl"), line);
} catch (err) {
  // Never block Claude because of a logging failure.
  process.stderr.write(`timelog: ${err.message}\n`);
}
process.exit(0);
