import type { DateRange } from "../lib/calc";
import { reportRangeBounds } from "../lib/reportRange";
import {
  mapAuditEvent,
  mapCashFlow,
  mapCategories,
  mapCustomer,
  mapDashboardSummary,
  mapDevice,
  mapFinanceReport,
  mapInventoryReport,
  mapMovement,
  mapOpname,
  mapPayable,
  mapProducts,
  mapPurchase,
  mapReceiptSettings,
  mapReceivable,
  mapSale,
  mapSalesReport,
  mapSession,
  mapStoreSettings,
  mapSuppliersWithPayables,
  mapTransfer,
  mapUser,
} from "./adapter";
import {
  WebAuditEventsDocument,
  type WebAuditEventsQuery,
  WebCashFlowsDocument,
  type WebCashFlowsQuery,
  WebCategoriesDocument,
  type WebCategoriesQuery,
  WebCustomersDocument,
  type WebCustomersQuery,
  WebDashboardSummaryDocument,
  type WebDashboardSummaryQuery,
  WebDevicesDocument,
  type WebDevicesQuery,
  WebFinanceReportDocument,
  type WebFinanceReportQuery,
  WebInventoryReportDocument,
  type WebInventoryReportQuery,
  WebOpnamesDocument,
  type WebOpnamesQuery,
  WebPayablesDocument,
  type WebPayablesQuery,
  WebProductsDocument,
  type WebProductsQuery,
  WebPurchasesDocument,
  type WebPurchasesQuery,
  WebReceiptSettingsDocument,
  type WebReceiptSettingsQuery,
  WebReceivablesDocument,
  type WebReceivablesQuery,
  WebSalesDocument,
  type WebSalesQuery,
  WebSalesReportDocument,
  type WebSalesReportQuery,
  WebSessionsDocument,
  type WebSessionsQuery,
  WebStockBalancesDocument,
  type WebStockBalancesQuery,
  WebStockMovementsDocument,
  type WebStockMovementsQuery,
  WebStoreSettingsDocument,
  type WebStoreSettingsQuery,
  WebSuppliersDocument,
  type WebSuppliersQuery,
  WebTransfersDocument,
  type WebTransfersQuery,
  WebUsersDocument,
  type WebUsersQuery,
} from "./gql/graphql";
import { requestGraphQL } from "./graphql/client";
import { fetchAllPages, type FetchAllPagesResult } from "./graphql/pagination";
import type { Repository } from "./repository";
import type {
  DashboardData,
  FinanceReportData,
  InventoryReportData,
  SalesReportData,
  SalesReportGroup,
} from "./types";

function complete<T>(result: FetchAllPagesResult<T>, label: string): T[] {
  if (result.truncated || result.duplicatesSeen > 0) {
    throw new Error(
      `${label} tidak dapat dimuat lengkap. Muat ulang untuk mencoba lagi.`,
    );
  }
  return result.items;
}

function dateRange(range: DateRange) {
  const bounds = reportRangeBounds(range);
  return bounds ? { from: bounds.from, to: bounds.to } : null;
}

export function createApiRepository(fallback: Repository): Repository {
  const api = {
    async login(): Promise<never> {
      throw new Error(
        "Login mode API ditangani klien sesi W1, bukan repository mock.",
      );
    },

    async listProducts() {
      const [products, balances] = await Promise.all([
        fetchAllPages<WebProductsQuery["products"]["items"][number]>(
          async (page, pageSize) => {
            const data = await requestGraphQL<WebProductsQuery>(
              WebProductsDocument,
              {
                page: { page, pageSize },
                sort: { field: "name", direction: "ASC" },
              },
            );
            return data.products;
          },
        ),
        fetchAllPages<WebStockBalancesQuery["stockBalances"]["items"][number]>(
          async (page, pageSize) => {
            const data = await requestGraphQL<WebStockBalancesQuery>(
              WebStockBalancesDocument,
              {
                page: { page, pageSize },
                sort: { field: "productName", direction: "ASC" },
              },
            );
            return data.stockBalances;
          },
        ),
      ]);

      return mapProducts(
        complete(products, "Katalog produk"),
        complete(balances, "Saldo stok"),
      );
    },

    async listCategories() {
      const data = await requestGraphQL<WebCategoriesQuery>(
        WebCategoriesDocument,
      );
      return mapCategories(data.categories);
    },

    async listCustomers() {
      const result = await fetchAllPages<
        WebCustomersQuery["customers"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebCustomersQuery>(
          WebCustomersDocument,
          {
            page: { page, pageSize },
            sort: { field: "name", direction: "ASC" },
          },
        );
        return data.customers;
      });

      return complete(result, "Pelanggan").map(mapCustomer);
    },

    async listSuppliers() {
      const [suppliers, payables] = await Promise.all([
        fetchAllPages<WebSuppliersQuery["suppliers"]["items"][number]>(
          async (page, pageSize) => {
            const data = await requestGraphQL<WebSuppliersQuery>(
              WebSuppliersDocument,
              {
                page: { page, pageSize },
                sort: { field: "name", direction: "ASC" },
              },
            );
            return data.suppliers;
          },
        ),
        fetchAllPages<WebPayablesQuery["payables"]["items"][number]>(
          async (page, pageSize) => {
            const data = await requestGraphQL<WebPayablesQuery>(
              WebPayablesDocument,
              {
                page: { page, pageSize },
                sort: { field: "dueDate", direction: "ASC" },
              },
            );
            return data.payables;
          },
        ),
      ]);

      return mapSuppliersWithPayables(
        complete(suppliers, "Supplier"),
        complete(payables, "Hutang supplier"),
      );
    },

    async listPurchases() {
      const result = await fetchAllPages<
        WebPurchasesQuery["purchases"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebPurchasesQuery>(
          WebPurchasesDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.purchases;
      });

      return complete(result, "Pembelian").map(mapPurchase);
    },

    async listPayables() {
      const result = await fetchAllPages<
        WebPayablesQuery["payables"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebPayablesQuery>(
          WebPayablesDocument,
          {
            page: { page, pageSize },
            sort: { field: "dueDate", direction: "ASC" },
          },
        );
        return data.payables;
      });

      return complete(result, "Hutang supplier").map(mapPayable);
    },

    async listSales() {
      const result = await fetchAllPages<
        WebSalesQuery["sales"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebSalesQuery>(WebSalesDocument, {
          page: { page, pageSize },
          sort: { field: "createdAt", direction: "DESC" },
        });
        return data.sales;
      });

      return complete(result, "Penjualan").map(mapSale);
    },

    async listReceivables() {
      const result = await fetchAllPages<
        WebReceivablesQuery["receivables"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebReceivablesQuery>(
          WebReceivablesDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.receivables;
      });

      return complete(result, "Piutang").map(mapReceivable);
    },

    async listMovements() {
      const result = await fetchAllPages<
        WebStockMovementsQuery["stockMovements"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebStockMovementsQuery>(
          WebStockMovementsDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.stockMovements;
      });

      return complete(result, "Pergerakan stok").map(mapMovement);
    },

    async listTransfers() {
      const result = await fetchAllPages<
        WebTransfersQuery["transfers"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebTransfersQuery>(
          WebTransfersDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.transfers;
      });

      return complete(result, "Mutasi stok").map(mapTransfer);
    },

    async listOpnames() {
      const result = await fetchAllPages<
        WebOpnamesQuery["opnames"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebOpnamesQuery>(WebOpnamesDocument, {
          page: { page, pageSize },
          sort: { field: "createdAt", direction: "DESC" },
        });
        return data.opnames;
      });

      return complete(result, "Opname").map(mapOpname);
    },

    async listCashFlows() {
      const result = await fetchAllPages<
        WebCashFlowsQuery["cashFlows"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebCashFlowsQuery>(
          WebCashFlowsDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.cashFlows;
      });

      return complete(result, "Arus kas").map(mapCashFlow);
    },

    async listUsers() {
      const result = await fetchAllPages<
        WebUsersQuery["users"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebUsersQuery>(WebUsersDocument, {
          page: { page, pageSize },
          sort: { field: "name", direction: "ASC" },
        });
        return data.users;
      });

      return complete(result, "Pengguna").map(mapUser);
    },

    async listAuditEvents() {
      const result = await fetchAllPages<
        WebAuditEventsQuery["auditEvents"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebAuditEventsQuery>(
          WebAuditEventsDocument,
          {
            page: { page, pageSize },
            sort: { field: "createdAt", direction: "DESC" },
          },
        );
        return data.auditEvents;
      });

      return complete(result, "Audit").map(mapAuditEvent);
    },

    async listDevices() {
      const result = await fetchAllPages<
        WebDevicesQuery["devices"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebDevicesQuery>(WebDevicesDocument, {
          page: { page, pageSize },
        });
        return data.devices;
      });

      return complete(result, "Perangkat").map(mapDevice);
    },

    async listSessions() {
      const data = await requestGraphQL<WebSessionsQuery>(WebSessionsDocument);
      return data.sessions.map(mapSession);
    },

    async getSettings() {
      const data = await requestGraphQL<WebStoreSettingsQuery>(
        WebStoreSettingsDocument,
      );
      return mapStoreSettings(data.storeSettings);
    },

    async getReceiptSettings() {
      const data = await requestGraphQL<WebReceiptSettingsQuery>(
        WebReceiptSettingsDocument,
      );
      return mapReceiptSettings(data.receiptSettings);
    },

    async getDashboardSummary(range: DateRange): Promise<DashboardData> {
      const data = await requestGraphQL<WebDashboardSummaryQuery>(
        WebDashboardSummaryDocument,
        { range: dateRange(range) },
      );
      return mapDashboardSummary(data.dashboardSummary);
    },

    async getSalesReport(
      groupBy: SalesReportGroup,
      range: DateRange,
    ): Promise<SalesReportData> {
      const data = await requestGraphQL<WebSalesReportQuery>(
        WebSalesReportDocument,
        { groupBy, range: dateRange(range) },
      );
      return mapSalesReport(data.salesReport);
    },

    async getInventoryReport(range: DateRange): Promise<InventoryReportData> {
      const data = await requestGraphQL<WebInventoryReportQuery>(
        WebInventoryReportDocument,
        { range: dateRange(range) },
      );
      return mapInventoryReport(data.inventoryReport);
    },

    async getFinanceReport(range: DateRange): Promise<FinanceReportData> {
      const data = await requestGraphQL<WebFinanceReportQuery>(
        WebFinanceReportDocument,
        { range: dateRange(range) },
      );
      return mapFinanceReport(data.financeReport);
    },
  } satisfies Partial<Repository>;

  return { ...fallback, ...api };
}
