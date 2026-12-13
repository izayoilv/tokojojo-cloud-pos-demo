import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSchema, concatAST, parse, Source, validate } from "graphql";
import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(
  new URL("../../../../../", import.meta.url),
);
const documentsRoot = join(repositoryRoot, "packages/graphql/operations/web");
const schema = buildSchema(
  readFileSync(join(repositoryRoot, "packages/graphql/schema.graphql"), "utf8"),
);

function documentFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith(".graphql"))
    .map((entry) => join(directory, entry))
    .sort();
}

describe("web GraphQL documents", () => {
  it("validates every operation against the exported schema", () => {
    const files = documentFiles(documentsRoot);

    expect(files.length).toBeGreaterThan(0);

    const document = concatAST(
      files.map((file) => parse(new Source(readFileSync(file, "utf8"), file))),
    );
    const errors = validate(schema, document);

    expect(errors.map((error) => error.message)).toEqual([]);
  });

  it("rejects an unknown field", () => {
    const document = parse("query UnknownField { me { notAField } }");

    expect(validate(schema, document).length).toBeGreaterThan(0);
  });
});
