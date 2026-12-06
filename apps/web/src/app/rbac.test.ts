import { describe, expect, it } from "vitest";

import {
  assignableRoles,
  canAccess,
  canAssignRole,
  canManageSettings,
  canReverseSales,
  canReviewOpname,
  canViewCost,
  canViewProfit,
  canViewSales,
} from "./rbac";

describe("stock opname review", () => {
  it("only allows OWNER and ADMIN to review", () => {
    expect(canReviewOpname("OWNER")).toBe(true);
    expect(canReviewOpname("ADMIN")).toBe(true);
    expect(canReviewOpname("CASHIER")).toBe(false);
    expect(canReviewOpname("WAREHOUSE")).toBe(false);
  });
});

describe("sales reversal", () => {
  it("limits returns and voids to OWNER and ADMIN", () => {
    expect(canReverseSales("OWNER")).toBe(true);
    expect(canReverseSales("ADMIN")).toBe(true);
    expect(canReverseSales("CASHIER")).toBe(false);
    expect(canReverseSales("WAREHOUSE")).toBe(false);
  });
});

describe("role assignment", () => {
  it("only OWNER can assign OWNER", () => {
    expect(canAssignRole("OWNER", "OWNER")).toBe(true);
    expect(canAssignRole("ADMIN", "OWNER")).toBe(false);
    expect(canAssignRole("ADMIN", "ADMIN")).toBe(true);
    expect(canAssignRole("ADMIN", "CASHIER")).toBe(true);
  });

  it("removes OWNER from the ADMIN selector", () => {
    expect(assignableRoles("OWNER")).toContain("OWNER");
    expect(assignableRoles("ADMIN")).not.toContain("OWNER");
    expect(assignableRoles("ADMIN")).toEqual(["ADMIN", "CASHIER", "WAREHOUSE"]);
  });
});

describe("cost visibility", () => {
  it("hides cost from cashiers", () => {
    expect(canViewCost("OWNER")).toBe(true);
    expect(canViewCost("ADMIN")).toBe(true);
    expect(canViewCost("WAREHOUSE")).toBe(true);
    expect(canViewCost("CASHIER")).toBe(false);
  });

  it("limits profit and margin to owner and admin", () => {
    expect(canViewProfit("OWNER")).toBe(true);
    expect(canViewProfit("ADMIN")).toBe(true);
    expect(canViewProfit("CASHIER")).toBe(false);
    expect(canViewProfit("WAREHOUSE")).toBe(false);
  });
});

describe("dashboard visibility", () => {
  it("hides sales from WAREHOUSE", () => {
    expect(canViewSales("OWNER")).toBe(true);
    expect(canViewSales("ADMIN")).toBe(true);
    expect(canViewSales("CASHIER")).toBe(true);
    expect(canViewSales("WAREHOUSE")).toBe(false);
    expect(canAccess("WAREHOUSE", "PENJUALAN")).toBe(false);
  });
});

describe("route guard table", () => {
  it("limits admin modules to OWNER and ADMIN", () => {
    for (const module of ["PENGGUNA", "KEUANGAN", "LAPORAN"] as const) {
      expect(canAccess("OWNER", module)).toBe(true);
      expect(canAccess("ADMIN", module)).toBe(true);
      expect(canAccess("CASHIER", module)).toBe(false);
      expect(canAccess("WAREHOUSE", module)).toBe(false);
    }
  });

  it("hides stock document routes from CASHIER", () => {
    expect(canAccess("CASHIER", "GUDANG")).toBe(false);
    expect(canAccess("WAREHOUSE", "GUDANG")).toBe(true);
    expect(canAccess("OWNER", "GUDANG")).toBe(true);
  });

  it("keeps settings writes to OWNER and ADMIN", () => {
    expect(canManageSettings("OWNER")).toBe(true);
    expect(canManageSettings("ADMIN")).toBe(true);
    expect(canManageSettings("CASHIER")).toBe(false);
    expect(canManageSettings("WAREHOUSE")).toBe(false);
  });
});
