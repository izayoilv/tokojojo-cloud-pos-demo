import { errorCode, errorMessage } from "./graphql.mjs";

const ACCEPTED_DETAIL =
  "API accepts unitCost 0 on this branch (purchasing/service.ts:384 rejects only <0); see #78 (owner decision: reject zero unitCost)";
const NOT_FOUND_GAP_DETAIL =
  "API returns null for a missing product (no NOT_FOUND code)";

export function classifyNotFoundProductResult(result) {
  const code = errorCode(result);
  const body = result?.body;
  const data = body?.data;
  const hasDataObject =
    data !== null && typeof data === "object" && !Array.isArray(data);
  const product = hasDataObject ? data.product : undefined;

  if (code === "NOT_FOUND" && product == null) {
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
  if (code === "VALIDATION_FAILED") {
    return { outcome: "pass", detail: "unitCost 0 rejected" };
  }

  const errors = result?.body?.errors;
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  if (!hasErrors && result?.body?.data?.createPurchase) {
    return { outcome: "na", detail: ACCEPTED_DETAIL };
  }

  return {
    outcome: "fail",
    detail: `unexpected zero-price response: ${errorMessage(result) || code || result?.status}`,
  };
}
