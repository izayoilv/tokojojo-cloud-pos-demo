import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const bindingsDir = fileURLToPath(
  new URL("../src/lib/bindings/", import.meta.url),
);

const required = [
  "AppBootstrap",
  "PinLockoutView",
  "AuthSessionView",
  "SessionView",
  "PosUserView",
  "ProductView",
  "CartLineView",
  "SaleView",
  "ShiftView",
  "SyncStatusView",
  "PosErrorView",
  "CustomerView",
  "CustomerInputView",
  "SaleRequestView",
  "SaleItemRequestView",
  "SalePaymentRequestView",
  "SaleReturnRequestView",
  "SaleReturnItemRequestView",
  "SaleReturnSummary",
  "SaleReturnItemSummary",
  "SaleMutationOutcome",
  "PendingReturnView",
  "PendingReturnItemView",
  "DiscardPendingReturnView",
  "SalesFilterView",
  "SalesPageView",
  "StateEvent",
  "PosStateView",
  "AuthEvent",
  "SaleEvent",
  "CatalogEvent",
  "SyncEvent",
  "EnrollmentView",
  "LocalSettingsView",
  "LocalSettingsUpdateView",
  "Receipt",
  "ReceiptItem",
  "ReceiptPayment",
  "ReceiptSettingsSnapshot",
  "PrintDocument",
  "PaperSize",
  "ReceiptPrintView",
  "SaleOutcome",
  "CatalogSyncOutcome",
  "UnlockOutcome",
  "AuthOutcome",
  "RotatedKey",
];

const missing = [];
for (const name of required) {
  const path = `${bindingsDir}${name}.ts`;
  try {
    const contents = readFileSync(path, "utf8");
    if (!contents.includes("export type")) {
      missing.push(`${name}.ts (no type export)`);
    }
  } catch {
    missing.push(`${name}.ts`);
  }
}

if (missing.length > 0) {
  console.error(
    `Missing generated IPC bindings: ${missing.join(", ")}\n` +
      "Run `pnpm --filter @tokojojo/pos bindings:export`.",
  );
  process.exit(1);
}

console.log(
  `Checked ${required.length} generated IPC bindings in src/lib/bindings/.`,
);
