// Prints a time report from TIME_LOG.jsonl (written by .claude/timelog.mjs).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SESSION_GAP_MS = 20 * 60 * 1000;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const logPath = join(root, "TIME_LOG.jsonl");

if (!existsSync(logPath)) {
  console.log("No TIME_LOG.jsonl yet.");
  process.exit(0);
}

const events = readFileSync(logPath, "utf8")
  .split(/\r?\n/)
  .filter((l) => l.trim())
  .flatMap((l) => {
    try {
      const e = JSON.parse(l);
      const t = Date.parse(e.at);
      return Number.isNaN(t) ? [] : [{ event: e.event, t }];
    } catch {
      return [];
    }
  })
  .sort((a, b) => a.t - b.t);

if (events.length === 0) {
  console.log("TIME_LOG.jsonl has no events.");
  process.exit(0);
}

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(sec).padStart(2, "0")}s`;
}

function fmtTime(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Claude time: each stop is matched with the latest prompt not yet matched.
let claudeMs = 0;
let pendingPrompt = null;
let unmatchedStops = 0;
for (const e of events) {
  if (e.event === "prompt") pendingPrompt = e.t;
  else if (e.event === "stop") {
    if (pendingPrompt !== null) {
      claudeMs += e.t - pendingPrompt;
      pendingPrompt = null;
    } else unmatchedStops++;
  }
}

// Sessions: split wherever the gap between consecutive events exceeds 20 minutes, unless the
// previous event was a prompt (the assistant was still working on it, so the gap is not idle time).
const sessions = [];
let current = { start: events[0].t, end: events[0].t, count: 1 };
let prev = events[0];
for (const e of events.slice(1)) {
  const idleGap = e.t - current.end > SESSION_GAP_MS && prev.event !== "prompt";
  prev = e;
  if (idleGap) {
    sessions.push(current);
    current = { start: e.t, end: e.t, count: 1 };
  } else {
    current.end = e.t;
    current.count++;
  }
}
sessions.push(current);
const sessionMs = sessions.reduce((sum, s) => sum + (s.end - s.start), 0);

console.log("Time report");
console.log("===========");
console.log(`Claude time:  ${fmtDuration(claudeMs)}`);
console.log(`Session time: ${fmtDuration(sessionMs)} across ${sessions.length} session(s)`);
console.log(`Span:         ${fmtTime(events[0].t)} → ${fmtTime(events.at(-1).t)}`);
if (unmatchedStops) console.log(`(${unmatchedStops} stop event(s) had no matching prompt)`);
console.log();

const rows = sessions.map((s, i) => [String(i + 1), fmtTime(s.start), fmtTime(s.end), fmtDuration(s.end - s.start), String(s.count)]);
const header = ["#", "Start", "End", "Duration", "Events"];
const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
const line = (cells) => cells.map((v, c) => v.padEnd(widths[c])).join("  ");
console.log(line(header));
console.log(widths.map((w) => "-".repeat(w)).join("  "));
rows.forEach((r) => console.log(line(r)));
