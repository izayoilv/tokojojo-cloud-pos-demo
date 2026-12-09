import { describe, expect, it } from "vitest";

import type { Role } from "../data/types";
import { can, ROLE_PERMISSIONS } from "./permissions";
import { dashboardRefetchInterval } from "./polling";
import {
  appLayoutQueryPermissions,
  dashboardQueryPermissions,
} from "./screenQueries";

const roles: Role[] = ["OWNER", "ADMIN", "CASHIER", "WAREHOUSE"];

describe("role permission mirror", () => {
  it("matches the server matrix for the web-critical permissions", () => {
    expect(can("OWNER", "finance:read")).toBe(true);
    expect(can("ADMIN", "reports:read")).toBe(true);
    expect(can("CASHIER", "reports:read")).toBe(false);
    expect(can("CASHIER", "purchases:read")).toBe(false);
    expect(can("CASHIER", "stock:documents:read")).toBe(false);
    expect(can("WAREHOUSE", "purchases:read")).toBe(true);
    expect(can("WAREHOUSE", "stock:documents:read")).toBe(true);
    expect(can("WAREHOUSE", "sales:read")).toBe(false);
    expect(can("WAREHOUSE", "customers:read")).toBe(false);
    expect(can("CASHIER", "customers:read")).toBe(true);
    expect(can("CASHIER", "cost:read")).toBe(false);
    expect(can("WAREHOUSE", "cost:read")).toBe(true);
  });

  it("defines a permission set for every role", () => {
    for (const role of roles) {
      expect(ROLE_PERMISSIONS[role].size).toBeGreaterThan(0);
    }
  });
});

describe("per-screen query matrix", () => {
  it("AppLayout fires only queries the role may run", () => {
    expect(appLayoutQueryPermissions("OWNER")).toEqual({
      products: true,
      transfers: true,
      payables: true,
      opnames: true,
    });
    expect(appLayoutQueryPermissions("ADMIN")).toEqual({
      products: true,
      transfers: true,
      payables: true,
      opnames: true,
    });
    expect(appLayoutQueryPermissions("CASHIER")).toEqual({
      products: true,
      transfers: false,
      payables: false,
      opnames: false,
    });
    expect(appLayoutQueryPermissions("WAREHOUSE")).toEqual({
      products: true,
      transfers: true,
      payables: true,
      opnames: true,
    });
  });

  it("Dashboard fires no payables/transfers/opnames for CASHIER and no sales for WAREHOUSE", () => {
    expect(dashboardQueryPermissions("CASHIER")).toEqual({
      summary: true,
      stockDocuments: false,
      payables: false,
      salesSections: true,
    });
    expect(dashboardQueryPermissions("WAREHOUSE")).toEqual({
      summary: true,
      stockDocuments: true,
      payables: true,
      salesSections: false,
    });
  });
});

describe("dashboard polling", () => {
  it("polls every 30 seconds only while visible and not failed", () => {
    expect(dashboardRefetchInterval(true, "success")).toBe(30_000);
    expect(dashboardRefetchInterval(false, "success")).toBe(false);
    expect(dashboardRefetchInterval(true, "error")).toBe(false);
  });
});
