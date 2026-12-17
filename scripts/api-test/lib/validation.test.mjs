import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyNotFoundProductResult,
  classifyUnitCostZeroResult,
} from "./validation.mjs";

test("unitCost zero check passes when API returns VALIDATION_FAILED", () => {
  const outcome = classifyUnitCostZeroResult({
    status: 200,
    body: {
      errors: [
        {
          message: "unitCost harus rupiah bulat lebih dari 0.",
          extensions: { code: "VALIDATION_FAILED" },
        },
      ],
    },
  });

  assert.equal(outcome.outcome, "pass");
  assert.equal(outcome.detail, "unitCost 0 rejected");
});

test("unitCost zero check fails when API accepts zero without error", () => {
  const outcome = classifyUnitCostZeroResult({
    status: 200,
    body: { data: { createPurchase: { id: "purchase-id" } } },
  });

  assert.equal(outcome.outcome, "fail");
  assert.match(outcome.detail, /non-positive/);
  assert.match(outcome.detail, /#84/);
  assert.match(outcome.detail, /service\.ts:392/);
});

test("unitCost zero check fails for non-200 VALIDATION_FAILED", () => {
  const outcome = classifyUnitCostZeroResult({
    status: 400,
    body: {
      errors: [
        {
          message: "unitCost harus rupiah bulat lebih dari 0.",
          extensions: { code: "VALIDATION_FAILED" },
        },
      ],
    },
  });

  assert.equal(outcome.outcome, "fail");
});

test("unitCost zero check fails for an unrelated VALIDATION_FAILED", () => {
  const outcome = classifyUnitCostZeroResult({
    status: 200,
    body: {
      errors: [
        {
          message: "qty harus lebih dari 0.",
          extensions: { code: "VALIDATION_FAILED" },
        },
      ],
    },
  });

  assert.equal(outcome.outcome, "fail");
  assert.match(outcome.detail, /qty harus/);
});

test("unitCost zero check fails when the error has no code", () => {
  const outcome = classifyUnitCostZeroResult({
    status: 500,
    body: { errors: [{ message: "boom" }] },
  });

  assert.equal(outcome.outcome, "fail");
  assert.match(outcome.detail, /boom/);
});

test("NOT_FOUND check is NOT APPLICABLE only for a clean HTTP 200 null product", () => {
  const outcome = classifyNotFoundProductResult({
    status: 200,
    body: { data: { product: null } },
  });

  assert.equal(outcome.outcome, "na");
  assert.match(outcome.detail, /returns null for a missing product/);
});

test("NOT_FOUND check passes when the API returns the NOT_FOUND code", () => {
  const outcome = classifyNotFoundProductResult({
    status: 200,
    body: {
      data: null,
      errors: [
        {
          message: "Produk tidak ditemukan.",
          extensions: { code: "NOT_FOUND" },
        },
      ],
    },
  });

  assert.equal(outcome.outcome, "pass");
});

test("NOT_FOUND check requires HTTP 200", () => {
  for (const status of [201, 400, 500]) {
    const outcome = classifyNotFoundProductResult({
      status,
      body: {
        data: null,
        errors: [
          {
            message: "Produk tidak ditemukan.",
            extensions: { code: "NOT_FOUND" },
          },
        ],
      },
    });
    assert.equal(outcome.outcome, "fail", `status ${status}`);
  }
});

test("NOT_FOUND check fails on HTTP 500, HTML, or empty errors without data", () => {
  for (const result of [
    { status: 500, body: { data: { product: null } } },
    { status: 200, body: { raw: "<html>proxy</html>" } },
    { status: 200, body: { errors: [] } },
    { status: 200, body: { data: {}, errors: [] } },
  ]) {
    const outcome = classifyNotFoundProductResult(result);
    assert.equal(outcome.outcome, "fail", JSON.stringify(result));
  }
});
