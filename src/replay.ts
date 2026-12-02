// Replay CLI: npm run replay -- fixtures/<name>.json [out-dir | --out out-dir]
// (A plain second argument also works in PowerShell, which strips the "--" that npm needs.)
// Runs the fixture through the engine and writes:
//   <out>/snapshot.json  final state + summaries for the panel (and the full trace)
//   <out>/trace.jsonl    one audit record per line
//   <out>/state.json     the durable state file (written ahead of every send, as in production)

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseFixture } from "./replay/fixture.js";
import { runFixture } from "./replay/runner.js";
import { buildSnapshot, traceLine } from "./status.js";

export async function main(argv: string[]): Promise<string> {
  const args = [...argv];
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? args.splice(outIdx, 2)[1] : (args[1] ?? "out");
  const fixturePath = args[0];
  if (!fixturePath || !outDir) throw new Error("usage: npm run replay -- fixtures/<name>.json [out-dir | --out out-dir]");

  const fixture = parseFixture(JSON.parse(await readFile(fixturePath, "utf8")));
  await mkdir(outDir, { recursive: true });
  const { state, finalAtMs } = await runFixture(fixture, join(outDir, "state.json"));

  const snapshot = buildSnapshot(fixture.name, state, finalAtMs);
  await writeFile(join(outDir, "snapshot.json"), JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  await writeFile(join(outDir, "trace.jsonl"), state.trace.map(traceLine).join("\n") + "\n", "utf8");

  const d = snapshot.day;
  return [
    `replay ${fixture.name}: ${fixture.steps.length} steps, ${state.trace.length} trace entries -> ${outDir}`,
    `mode ${state.mode}${state.riskHalted ? " (RISK HALTED)" : ""}${state.needsResume ? " (needs RESUME)" : ""}, day ${d.localDay}`,
    `cash ${d.cashCents}c, reserved ${d.reservedCents}c, buys ${d.filledBuys}/${d.maxFilledBuys}, loss ${d.lossCents}c`,
  ].join("\n");
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  main(process.argv.slice(2)).then(
    (summary) => console.log(summary),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
