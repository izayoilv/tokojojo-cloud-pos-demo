import { afterEach, describe, expect, it, vi } from "vitest";

import { stubFetch } from "../test/fetchStub";
import { createApiRepository } from "./apiRepository";
import type { Repository } from "./repository";

/**
 * Every method on the repository interface. Keeping this list exhaustive is a
 * compile-time check: a new method fails the Missing type until it is listed.
 */
const REPOSITORY_METHODS = [
  "login",
  "listProducts",
  "listCategories",
  "createCategory",
  "renameCategory",
  "saveProduct",
  "setProductActive",
  "listSales",
  "voidSale",
  "createSaleReturn",
  "currentShift",
  "listShifts",
  "openShift",
  "closeShift",
  "listCustomers",
  "saveCustomer",
  "setCustomerActive",
  "listSuppliers",
  "saveSupplier",
  "setSupplierActive",
  "listPurchases",
  "createPurchase",
  "payPurchase",
  "cancelPurchase",
  "listPayables",
  "listReceivables",
  "listMovements",
  "listTransfers",
  "createTransfer",
  "completeTransfer",
  "cancelTransfer",
  "listOpnames",
  "createOpname",
  "updateOpname",
  "submitOpname",
  "setOpnameStatus",
  "listCashFlows",
  "createCashFlow",
  "listUsers",
  "saveUser",
  "setUserActive",
  "resetUserPassword",
  "changePassword",
  "listAuditEvents",
  "listDevices",
  "setDeviceStatus",
  "listSessions",
  "revokeSession",
  "getSettings",
  "saveSettings",
  "getReceiptSettings",
  "saveReceiptSettings",
  "getDashboardSummary",
  "getSalesReport",
  "getInventoryReport",
  "getFinanceReport",
] as const satisfies readonly (keyof Repository)[];

type MissingRepositoryMethod = Exclude<
  keyof Repository,
  (typeof REPOSITORY_METHODS)[number]
>;
const everyMethodIsListed: MissingRepositoryMethod extends never
  ? true
  : never = true;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("API repository completeness", () => {
  it("serves every interface method from the GraphQL adapter", async () => {
    expect(everyMethodIsListed).toBe(true);
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    vi.resetModules();

    const api = createApiRepository();
    const { repository } = await import("./repository");

    expect(Object.keys(api).sort()).toEqual([...REPOSITORY_METHODS].sort());
    expect(Object.keys(repository).sort()).toEqual(
      [...REPOSITORY_METHODS].sort(),
    );

    for (const method of REPOSITORY_METHODS) {
      expect(typeof repository[method], method).toBe("function");
      expect(repository[method], method).toBeTypeOf("function");
    }
  });

  it("never loads or calls the mock login in API mode", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    vi.resetModules();
    const stub = stubFetch(() => {
      throw new Error("login must not reach the network in this test");
    });

    try {
      const { repository } = await import("./repository");
      await expect(repository.login("owner", "fixture-value")).rejects.toThrow(
        "W1",
      );
      expect(stub.calls).toHaveLength(0);
    } finally {
      stub.restore();
    }
  });
});
