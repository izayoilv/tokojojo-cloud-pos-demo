import type { QueryClient } from "@tanstack/solid-query";
import { describe, expect, it, vi } from "vitest";

import {
  invalidateMutation,
  invalidationKeys,
  KEYS_AVAILABLE,
  type MutationName,
  parseReturnQuantity,
  preselectRefundMethod,
} from "./mutations";
import { queryKeys } from "./queryKeys";

const groups = {
  category: ["categories", "products"],
  product: [
    "products",
    "product",
    "lowStockProducts",
    "stockSummary",
    "stockBalances",
    "dashboard",
    "inventoryReport",
  ],
  customer: ["customers", "customer", "receivables"],
  supplier: ["suppliers", "supplier", "payables"],
  purchase: [
    "purchases",
    "purchase",
    "payables",
    "suppliers",
    "products",
    "stockBalances",
    "movements",
    "lowStockProducts",
    "stockSummary",
    "cashFlows",
    "dashboard",
    "financeReport",
    "inventoryReport",
  ],
  sale: [
    "sales",
    "sale",
    "receivables",
    "customers",
    "products",
    "stockBalances",
    "movements",
    "lowStockProducts",
    "stockSummary",
    "cashFlows",
    "dashboard",
    "salesReport",
    "financeReport",
    "inventoryReport",
  ],
  shift: ["shifts", "currentShift", "audit"],
  transfer: [
    "transfers",
    "products",
    "lowStockProducts",
    "stockBalances",
    "movements",
    "stockSummary",
    "dashboard",
    "inventoryReport",
  ],
  opname: [
    "opnames",
    "products",
    "lowStockProducts",
    "stockBalances",
    "movements",
    "stockSummary",
    "dashboard",
    "inventoryReport",
  ],
  cashFlow: ["cashFlows", "financeReport", "dashboard"],
  user: ["users", "user", "audit"],
  account: ["users", "user", "audit", "sessions"],
  settings: ["settings", "receiptSettings"],
  deviceSession: ["devices", "sessions", "audit"],
} as const;

const expected: Record<MutationName, readonly string[]> = {
  createCategory: groups.category,
  updateCategory: groups.category,
  createProduct: groups.product,
  updateProduct: groups.product,
  setProductActive: groups.product,
  createCustomer: groups.customer,
  updateCustomer: groups.customer,
  setCustomerActive: groups.customer,
  createSupplier: groups.supplier,
  updateSupplier: groups.supplier,
  setSupplierActive: groups.supplier,
  createPurchase: groups.purchase,
  cancelPurchase: groups.purchase,
  addPurchasePayment: groups.purchase,
  voidSale: groups.sale,
  createSaleReturn: groups.sale,
  openShift: groups.shift,
  closeShift: groups.shift,
  createTransfer: groups.transfer,
  completeTransfer: groups.transfer,
  cancelTransfer: groups.transfer,
  createOpname: groups.opname,
  submitOpname: groups.opname,
  approveOpname: groups.opname,
  rejectOpname: groups.opname,
  updateOpname: groups.opname,
  createCashFlow: groups.cashFlow,
  createUser: groups.user,
  updateUser: groups.user,
  setUserActive: groups.user,
  resetUserPassword: groups.user,
  changePassword: groups.account,
  updateStoreSettings: groups.settings,
  updateReceiptSettings: groups.settings,
  approveDevice: groups.deviceSession,
  revokeDevice: groups.deviceSession,
  revokeSession: groups.deviceSession,
};

function names(mutation: MutationName): string[] {
  return invalidationKeys("usr-1", mutation).map((key) =>
    String(key[key.length - 1]),
  );
}

describe("central invalidation map", () => {
  it("covers every mutation exactly once", () => {
    const mutations = Object.keys(expected) as MutationName[];
    expect(mutations).toHaveLength(37);
    for (const mutation of mutations) {
      expect(names(mutation)).toEqual(expected[mutation]);
    }
  });

  it("invalidates every mapped key through the query client", async () => {
    const invalidateQueries = vi.fn(async () => undefined);
    const queryClient = { invalidateQueries } as unknown as QueryClient;

    await invalidateMutation(queryClient, "usr-1", "createPurchase");

    expect(invalidateQueries).toHaveBeenCalledTimes(
      invalidationKeys("usr-1", "createPurchase").length,
    );
    for (const call of invalidateQueries.mock.calls as unknown[][]) {
      expect(call[0]).toHaveProperty("queryKey");
    }
  });

  it("invalidates categories and products after category changes", () => {
    for (const mutation of ["createCategory", "updateCategory"] as const) {
      expect(names(mutation)).toEqual(
        expect.arrayContaining(["categories", "products"]),
      );
    }
  });

  it("invalidates products after sale returns/voids and purchase create/cancel", () => {
    for (const mutation of [
      "voidSale",
      "createSaleReturn",
      "createPurchase",
      "cancelPurchase",
    ] as const) {
      expect(names(mutation)).toContain("products");
    }
  });

  it("invalidates the exact AppLayout notification products key after sales and purchases", () => {
    for (const mutation of [
      "voidSale",
      "createSaleReturn",
      "createPurchase",
      "cancelPurchase",
      "addPurchasePayment",
    ] as const) {
      expect(invalidationKeys("usr-1", mutation)).toContainEqual(
        queryKeys.products("usr-1"),
      );
    }
  });

  it("invalidates dependent master, payable, and report caches", () => {
    expect(names("voidSale")).toContain("customers");
    expect(names("createSaleReturn")).toContain("customers");
    expect(names("createPurchase")).toContain("suppliers");
    expect(names("cancelPurchase")).toContain("suppliers");
    expect(names("addPurchasePayment")).toContain("suppliers");
    expect(names("createSupplier")).toContain("payables");
    for (const mutation of [
      "createProduct",
      "updateProduct",
      "setProductActive",
    ] as const) {
      expect(names(mutation)).toEqual(
        expect.arrayContaining(["dashboard", "inventoryReport"]),
      );
    }
  });

  it("documents that purchase and cash replay keys are available", () => {
    expect(KEYS_AVAILABLE).toBe(true);
  });
});

describe("return quantity normalisation", () => {
  it("normalises to at most three decimals and compares scaled integers", () => {
    expect(parseReturnQuantity(" 1.2 ", 2)).toEqual({
      ok: true,
      qty: "1.200",
      scaled: 1200n,
    });
    expect(parseReturnQuantity("2", "2.000")).toMatchObject({ ok: true });
  });

  it("rejects negative, zero, non-numeric and over-precise input", () => {
    for (const value of ["-1", "0", "0.000", "abc", "1.2345", ""]) {
      expect(parseReturnQuantity(value, 5).ok).toBe(false);
    }
  });

  it("rejects a quantity above the remaining sold quantity", () => {
    expect(parseReturnQuantity("2.001", "2.000")).toMatchObject({
      ok: false,
      error: "Jumlah retur melebihi sisa penjualan.",
    });
  });
});

describe("refund method preselect", () => {
  it("uses the only payment method for a single-method sale", () => {
    expect(
      preselectRefundMethod([
        { method: "TUNAI", amount: 10000, paidAt: "2026-12-08T01:00:00Z" },
      ]),
    ).toBe("TUNAI");
  });

  it("uses the largest payment when methods differ", () => {
    expect(
      preselectRefundMethod([
        { method: "TUNAI", amount: 10000, paidAt: "2026-12-08T01:00:00Z" },
        { method: "QRIS", amount: 50000, paidAt: "2026-12-08T01:00:00Z" },
        { method: "DEBIT", amount: 10000, paidAt: "2026-12-08T01:00:00Z" },
      ]),
    ).toBe("QRIS");
  });

  it("breaks ties with the most recent payment", () => {
    expect(
      preselectRefundMethod([
        { method: "TUNAI", amount: 20000, paidAt: "2026-12-08T01:00:00Z" },
        { method: "TRANSFER", amount: 20000, paidAt: "2026-12-08T02:00:00Z" },
      ]),
    ).toBe("TRANSFER");
  });

  it("returns null for a pure-debt sale", () => {
    expect(preselectRefundMethod([])).toBeNull();
    expect(preselectRefundMethod(undefined)).toBeNull();
  });
});
