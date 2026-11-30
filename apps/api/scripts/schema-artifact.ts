import { fileURLToPath } from "node:url";

import { printSchema } from "graphql";

import { appSchema } from "../src/graphql/schema.ts";

export const SCHEMA_HEADER = `# Generated from Pothos; do not edit by hand.
# Regenerate: pnpm --filter @tokojojo/api schema:export
# TokoJojo shared GraphQL contract — single store, no tenant scoping.
# Money and quantities are decimal strings; IDs are UUIDv7 strings.

`;

export const ARTIFACT_PATH = fileURLToPath(
  new URL("../../../packages/graphql/schema.graphql", import.meta.url),
);

export function renderSchema(): string {
  return `${SCHEMA_HEADER}${printSchema(appSchema)}\n`;
}
