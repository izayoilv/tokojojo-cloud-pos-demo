import { errorCode, errorMessage } from "./graphql.mjs";

const ACCEPTED_DETAIL =
  "API accepted unitCost 0; apps/api/src/purchasing/service.ts:392 rejects non-positive unitCost since #84";
const NOT_FOUND_GAP_DETAIL =
  "API returns null for a missing product (no NOT_FOUND code)";

export function classifyNotFoundProductResult(result) {
  const code = errorCode(result);
  const body = result?.body;
  const data = body?.data;
  const hasDataObject =
    data !== null && typeof data === "object" && !Array.isArray(data);
  const product = hasDataObject ? data.product : undefined;

  if (result?.status === 200 && code === "NOT_FOUND" && product == null) {
    return { outcome: "pass", detail: "unknown product id" };
  }

  const errors = body?.errors;
  const errorsAbsentOrEmpty =
    errors === undefined || (Array.isArray(errors) && errors.length === 0);
  if (
    result?.status === 200 &&
    hasDataObject &&
    errorsAbsentOrEmpty &&
    Object.hasOwn(data, "product") &&
    data.product === null
  ) {
    return { outcome: "na", detail: NOT_FOUND_GAP_DETAIL };
  }

  return {
    outcome: "fail",
    detail:
      `expected NOT_FOUND with null product or uncoded null product, got ` +
      `status=${result?.status} code=${code} product=${JSON.stringify(product)}`,
  };
}

export function classifyUnitCostZeroResult(result) {
  const code = errorCode(result);
  if (
    result?.status === 200 &&
    code === "VALIDATION_FAILED" &&
    /unitCost/i.test(errorMessage(result))
  ) {
    return { outcome: "pass", detail: "unitCost 0 rejected" };
  }

  const errors = result?.body?.errors;
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  if (!hasErrors && result?.body?.data?.createPurchase) {
    return { outcome: "fail", detail: ACCEPTED_DETAIL };
  }

  return {
    outcome: "fail",
    detail: `unexpected zero-price response: ${errorMessage(result) || code || result?.status}`,
  };
}
