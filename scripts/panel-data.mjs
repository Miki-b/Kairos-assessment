// Copies a replay snapshot into the panel: npm run panel:data [path/to/snapshot.json]
// Default source: out/snapshot.json (written by `npm run replay`).
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(process.argv[2] ?? join(root, "out", "snapshot.json"));
const target = join(root, "panel", "public", "snapshot.json");

if (!existsSync(source)) {
  console.error(`No snapshot at ${source}. Run \`npm run replay -- fixtures/demo-day.json\` first, or pass a path.`);
  process.exit(1);
}
mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);
console.log(`panel data: ${source} -> ${target}`);
