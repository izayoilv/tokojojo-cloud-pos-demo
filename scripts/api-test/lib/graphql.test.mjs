import assert from "node:assert/strict";
import { test } from "node:test";

import { expectGraphqlSuccess } from "./graphql.mjs";

test("happy path requires HTTP 200 and the expected data field", () => {
  assert.deepEqual(
    expectGraphqlSuccess(
      { status: 200, body: { data: { me: { id: "u1" } } } },
      "me",
    ),
    { id: "u1" },
  );
  assert.throws(
    () =>
      expectGraphqlSuccess(
        { status: 500, body: { data: { me: { id: "u1" } } } },
        "me",
      ),
    /HTTP 200/,
  );
  assert.throws(
    () => expectGraphqlSuccess({ status: 200, body: { data: {} } }, "me"),
    /missing field/,
  );
  assert.throws(
    () =>
      expectGraphqlSuccess({ status: 200, body: { data: { me: null } } }, "me"),
    /returned null/,
  );
  assert.throws(
    () =>
      expectGraphqlSuccess(
        { status: 200, body: { errors: [{ message: "boom" }] } },
        "me",
      ),
    /boom/,
  );
});
