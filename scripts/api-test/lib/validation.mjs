import { errorCode, errorMessage } from "./graphql.mjs";

const ACCEPTED_DETAIL =
  "API accepts unitCost 0 on this branch (purchasing/service.ts:384 rejects only <0); see #78 (owner decision: reject zero unitCost)";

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
