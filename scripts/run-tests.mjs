// Runs every src/**/*.test.ts, so a new test file can't be forgotten in a list.
// (`node --test` only accepts globs from Node 21 on, and we support Node 20.)
// --unit leaves out integration.test.ts. Other arguments go to `node --test`.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const unitOnly = args.includes("--unit");

const files = readdirSync(join(root, "src"), { recursive: true })
  .filter((f) => f.endsWith(".test.ts") && !(unitOnly && f.endsWith("integration.test.ts")))
  .map((f) => join("src", f))
  .sort();

const { status } = spawnSync(
  process.execPath,
  ["--import", "tsx/esm", "--test", ...args.filter((a) => a !== "--unit"), ...files],
  { cwd: root, stdio: "inherit" }
);
process.exit(status ?? 1);
