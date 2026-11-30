import { readFileSync } from "node:fs";

import { validateSchema } from "graphql";

import { appSchema } from "../src/graphql/schema.ts";
import { ARTIFACT_PATH, renderSchema } from "./schema-artifact.ts";

const expected = renderSchema();

let actual: string;
try {
  actual = readFileSync(ARTIFACT_PATH, "utf8");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`schema:check: cannot read ${ARTIFACT_PATH}: ${message}`);
  process.exit(1);
}

let failed = false;
for (const error of validateSchema(appSchema)) {
  console.error(`schema:check: invalid Pothos schema: ${error.message}`);
  failed = true;
}

if (actual !== expected) {
  const expectedLines = expected.split("\n");
  const actualLines = actual.split("\n");
  const lineCount = Math.max(expectedLines.length, actualLines.length);
  let difference = -1;
  for (let index = 0; index < lineCount; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      difference = index;
      break;
    }
  }

  console.error(
    "schema:check: packages/graphql/schema.graphql is stale. " +
      "Run `pnpm --filter @tokojojo/api schema:export` and commit the result.",
  );
  if (difference !== -1) {
    console.error(`schema:check: first difference at line ${difference + 1}`);
    console.error(`  expected: ${expectedLines[difference] ?? "<eof>"}`);
    console.error(`  actual:   ${actualLines[difference] ?? "<eof>"}`);
  }
  failed = true;
}

if (failed) process.exit(1);

console.log(
  "schema:check: OK — packages/graphql/schema.graphql matches Pothos",
);
