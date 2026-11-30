import type { RequestContext } from "../graphql/context.ts";
import { hasPermission, type Permission } from "./permissions.ts";

/**
 * Cost-bearing fields and the permission required to see their real value.
 * The resolver reads the effective principal from RequestContext; for TAURI
 * that is the acting user, never the enrolling token subject.
 */
export const COST_FIELD_POLICIES = {
  "Product.avgCost": "cost:read",
  "StockSummary.totalValue": "cost:read",
  "StockLocationSummary.value": "cost:read",
  "DashboardSummary.cogsTotal": "finance:read",
  "DashboardSummary.grossProfit": "finance:read",
  "DashboardSummary.marginPercent": "finance:read",
  "SalesReportRow.cogs": "reports:read",
  "SalesReportRow.grossProfit": "reports:read",
  "SalesReport.cogsTotal": "reports:read",
  "SalesReport.grossProfitTotal": "reports:read",
  "InventoryReportRow.avgCost": "reports:read",
  "InventoryReportRow.value": "reports:read",
  "InventoryReport.totalValue": "reports:read",
  "PurchaseItem.unitCost": "purchases:read",
} as const satisfies Record<string, Permission>;

export type CostField = keyof typeof COST_FIELD_POLICIES;

const DASHBOARD_COST_FIELDS = new Set<CostField>([
  "DashboardSummary.cogsTotal",
  "DashboardSummary.grossProfit",
  "DashboardSummary.marginPercent",
]);

function isTauriTerminalWithoutActingUser(context: RequestContext): boolean {
  return (
    context.authKind === "native" &&
    context.device?.platform === "TAURI" &&
    !context.actingUserId
  );
}

export function canReadCostField(
  context: RequestContext,
  field: CostField,
): boolean {
  if (!context.role) return false;
  if (
    DASHBOARD_COST_FIELDS.has(field) &&
    context.device?.platform === "ANDROID"
  ) {
    return false;
  }
  if (
    COST_FIELD_POLICIES[field] === "cost:read" &&
    isTauriTerminalWithoutActingUser(context)
  ) {
    return false;
  }
  return hasPermission(context.role, COST_FIELD_POLICIES[field]);
}

export function costValueFor<T>(
  context: RequestContext,
  field: CostField,
  value: T,
): T | null {
  return canReadCostField(context, field) ? value : null;
}
