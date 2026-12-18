import type { SalesReportGroup } from "../data/types";
import type { DateRange } from "../lib/calc";

const namespace = (userId: string | null | undefined) =>
  ["web", userId ?? "anonymous"] as const;

export const queryKeys = {
  root: namespace,
  products: (userId: string | null | undefined) =>
    [...namespace(userId), "products"] as const,
  product: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "product", id] as const,
  categories: (userId: string | null | undefined) =>
    [...namespace(userId), "categories"] as const,
  customers: (userId: string | null | undefined) =>
    [...namespace(userId), "customers"] as const,
  customer: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "customer", id] as const,
  suppliers: (userId: string | null | undefined) =>
    [...namespace(userId), "suppliers"] as const,
  supplier: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "supplier", id] as const,
  purchases: (userId: string | null | undefined) =>
    [...namespace(userId), "purchases"] as const,
  purchase: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "purchase", id] as const,
  payables: (userId: string | null | undefined) =>
    [...namespace(userId), "payables"] as const,
  sales: (userId: string | null | undefined) =>
    [...namespace(userId), "sales"] as const,
  sale: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "sale", id] as const,
  shifts: (userId: string | null | undefined) =>
    [...namespace(userId), "shifts"] as const,
  currentShift: (userId: string | null | undefined) =>
    [...namespace(userId), "currentShift"] as const,
  stockBalances: (userId: string | null | undefined) =>
    [...namespace(userId), "stockBalances"] as const,
  lowStockProducts: (userId: string | null | undefined) =>
    [...namespace(userId), "lowStockProducts"] as const,
  stockSummary: (userId: string | null | undefined) =>
    [...namespace(userId), "stockSummary"] as const,
  receivables: (userId: string | null | undefined) =>
    [...namespace(userId), "receivables"] as const,
  movements: (userId: string | null | undefined, range?: DateRange) =>
    range
      ? ([...namespace(userId), "movements", range] as const)
      : ([...namespace(userId), "movements"] as const),
  stockMovements: (userId: string | null | undefined, range?: DateRange) =>
    range
      ? ([...namespace(userId), "movements", range] as const)
      : ([...namespace(userId), "movements"] as const),
  transfers: (userId: string | null | undefined) =>
    [...namespace(userId), "transfers"] as const,
  opnames: (userId: string | null | undefined) =>
    [...namespace(userId), "opnames"] as const,
  cashFlows: (userId: string | null | undefined) =>
    [...namespace(userId), "cashFlows"] as const,
  dashboard: (userId: string | null | undefined, range: DateRange) =>
    [...namespace(userId), "dashboard", range] as const,
  dashboardAll: (userId: string | null | undefined) =>
    [...namespace(userId), "dashboard"] as const,
  users: (userId: string | null | undefined) =>
    [...namespace(userId), "users"] as const,
  audit: (userId: string | null | undefined) =>
    [...namespace(userId), "audit"] as const,
  auditEvents: (userId: string | null | undefined) =>
    [...namespace(userId), "audit"] as const,
  settings: (userId: string | null | undefined) =>
    [...namespace(userId), "settings"] as const,
  storeSettings: (userId: string | null | undefined) =>
    [...namespace(userId), "settings"] as const,
  receiptSettings: (userId: string | null | undefined) =>
    [...namespace(userId), "receiptSettings"] as const,
  user: (userId: string | null | undefined, id: string) =>
    [...namespace(userId), "user", id] as const,
  devices: (userId: string | null | undefined) =>
    [...namespace(userId), "devices"] as const,
  sessions: (userId: string | null | undefined) =>
    [...namespace(userId), "sessions"] as const,
  salesReport: (
    userId: string | null | undefined,
    groupBy: SalesReportGroup,
    range: DateRange,
  ) => [...namespace(userId), "salesReport", groupBy, range] as const,
  salesReportAll: (userId: string | null | undefined) =>
    [...namespace(userId), "salesReport"] as const,
  inventoryReport: (userId: string | null | undefined, range: DateRange) =>
    [...namespace(userId), "inventoryReport", range] as const,
  inventoryReportAll: (userId: string | null | undefined) =>
    [...namespace(userId), "inventoryReport"] as const,
  financeReport: (userId: string | null | undefined, range: DateRange) =>
    [...namespace(userId), "financeReport", range] as const,
  financeReportAll: (userId: string | null | undefined) =>
    [...namespace(userId), "financeReport"] as const,
};
