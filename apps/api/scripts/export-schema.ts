import { writeFileSync } from "node:fs";

import { ARTIFACT_PATH, renderSchema } from "./schema-artifact.ts";

let target = ARTIFACT_PATH;
const args = process.argv.slice(2);

for (let index = 0; index < args.length; index += 1) {
  const argument = args[index]!;
  if (argument === "--out" || argument.startsWith("--out=")) {
    const value =
      argument === "--out" ? args[index + 1] : argument.slice("--out=".length);
    if (!value) {
      console.error("schema:export: --out requires a file path");
      process.exit(1);
    }
    target = value;
    if (argument === "--out") index += 1;
    continue;
  }

  console.error(`schema:export: unknown argument ${argument}`);
  process.exit(1);
}

try {
  writeFileSync(target, renderSchema());
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`schema:export: failed to write ${target}: ${message}`);
  process.exit(1);
}

console.log(`schema:export: wrote ${target}`);
