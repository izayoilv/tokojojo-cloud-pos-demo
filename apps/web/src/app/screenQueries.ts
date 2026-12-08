import type { Role } from "../data/types";
import { can } from "./permissions";

export type AppLayoutQueryPermissions = {
  products: boolean;
  transfers: boolean;
  payables: boolean;
  opnames: boolean;
};

export type DashboardQueryPermissions = {
  summary: boolean;
  stockDocuments: boolean;
  payables: boolean;
  salesSections: boolean;
};

export function appLayoutQueryPermissions(
  role: Role | null | undefined,
): AppLayoutQueryPermissions {
  return {
    products: can(role, "catalog:read"),
    transfers: can(role, "stock:documents:read"),
    payables: can(role, "purchases:read"),
    opnames: can(role, "stock:documents:read"),
  };
}

export function dashboardQueryPermissions(
  role: Role | null | undefined,
): DashboardQueryPermissions {
  return {
    summary: can(role, "dashboard:read"),
    stockDocuments: can(role, "stock:documents:read"),
    payables: can(role, "purchases:read"),
    salesSections: can(role, "sales:read"),
  };
}
