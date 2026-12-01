import assert from "node:assert/strict";
import { test } from "node:test";

import { createGraphQLServer } from "../src/graphql/yoga.ts";

test("Yoga fetch returns an auth error without a live port", async () => {
  const yoga = createGraphQLServer({ isProduction: false });

  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ me { id } }" }),
  });

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    data?: unknown;
    errors?: Array<{ extensions?: { code?: string } }>;
  };
  assert.equal(body.data, null);
  assert.equal(body.errors?.[0]?.extensions?.code, "UNAUTHENTICATED");
});
