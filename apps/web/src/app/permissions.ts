import type { Role } from "../data/types";

export const PERMISSIONS = [
  "catalog:read",
  "catalog:write",
  "cost:read",
  "customers:read",
  "customers:write",
  "suppliers:read",
  "suppliers:write",
  "stock:read",
  "stock:documents:read",
  "stock:receive",
  "stock:adjust",
  "stock:transfer",
  "stock:opname",
  "stock:opname:review",
  "purchases:read",
  "purchases:write",
  "purchases:pay",
  "sales:read",
  "sales:create",
  "sales:discount",
  "sales:return",
  "sales:void",
  "shifts:read",
  "shifts:write",
  "finance:read",
  "finance:write",
  "reports:read",
  "dashboard:read",
  "users:read",
  "users:manage",
  "audit:read",
  "settings:read",
  "settings:write",
  "devices:manage",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ALL_PERMISSIONS = new Set<Permission>(PERMISSIONS);

const CASHIER_PERMISSIONS = new Set<Permission>([
  "catalog:read",
  "customers:read",
  "customers:write",
  "stock:read",
  "sales:read",
  "sales:create",
  "shifts:read",
  "shifts:write",
  "dashboard:read",
  "settings:read",
]);

const WAREHOUSE_PERMISSIONS = new Set<Permission>([
  "catalog:read",
  "cost:read",
  "suppliers:read",
  "suppliers:write",
  "stock:read",
  "stock:documents:read",
  "stock:receive",
  "stock:adjust",
  "stock:transfer",
  "stock:opname",
  "purchases:read",
  "purchases:write",
  "purchases:pay",
  "dashboard:read",
  "settings:read",
]);

/** Read-only mirror of apps/api/src/auth/permissions.ts; the server wins. */
export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  OWNER: ALL_PERMISSIONS,
  ADMIN: ALL_PERMISSIONS,
  CASHIER: CASHIER_PERMISSIONS,
  WAREHOUSE: WAREHOUSE_PERMISSIONS,
};

export function can(
  role: Role | null | undefined,
  permission: Permission,
): boolean {
  return role ? ROLE_PERMISSIONS[role].has(permission) : false;
}
