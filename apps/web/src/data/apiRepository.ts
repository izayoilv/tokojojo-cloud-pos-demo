import type { DateRange } from "../lib/calc";
import { moneyCompare, moneyToNumber } from "../lib/decimal";
import { reportRangeBounds } from "../lib/reportRange";
import {
  apiLocations,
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
  mapProduct,
  mapProducts,
  mapPurchase,
  mapReceiptSettings,
  mapReceivable,
  mapSale,
  mapSalesReport,
  mapSession,
  mapShift,
  mapStoreSettings,
  mapSupplier,
  mapSuppliersWithPayables,
  mapTransfer,
  mapUser,
} from "./adapter";
import {
  WebAddPurchasePaymentDocument,
  type WebAddPurchasePaymentMutation,
  WebApproveDeviceDocument,
  type WebApproveDeviceMutation,
  WebApproveOpnameDocument,
  type WebApproveOpnameMutation,
  WebAuditEventsDocument,
  type WebAuditEventsQuery,
  WebCancelPurchaseDocument,
  type WebCancelPurchaseMutation,
  WebCancelTransferDocument,
  type WebCancelTransferMutation,
  WebCashFlowsDocument,
  type WebCashFlowsQuery,
  WebCategoriesDocument,
  type WebCategoriesQuery,
  WebChangePasswordDocument,
  type WebChangePasswordMutation,
  WebCloseShiftDocument,
  type WebCloseShiftMutation,
  WebCompleteTransferDocument,
  type WebCompleteTransferMutation,
  WebCreateCashFlowDocument,
  type WebCreateCashFlowMutation,
  WebCreateCategoryDocument,
  type WebCreateCategoryMutation,
  WebCreateCustomerDocument,
  type WebCreateCustomerMutation,
  WebCreateOpnameDocument,
  type WebCreateOpnameMutation,
  WebCreateProductDocument,
  type WebCreateProductMutation,
  WebCreatePurchaseDocument,
  type WebCreatePurchaseMutation,
  WebCreateSaleReturnDocument,
  type WebCreateSaleReturnMutation,
  WebCreateSupplierDocument,
  type WebCreateSupplierMutation,
  WebCreateTransferDocument,
  type WebCreateTransferMutation,
  WebCreateUserDocument,
  type WebCreateUserMutation,
  WebCurrentShiftDocument,
  type WebCurrentShiftQuery,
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
  WebOpenShiftDocument,
  type WebOpenShiftMutation,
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
  WebRejectOpnameDocument,
  type WebRejectOpnameMutation,
  WebResetUserPasswordDocument,
  type WebResetUserPasswordMutation,
  WebRevokeDeviceDocument,
  type WebRevokeDeviceMutation,
  WebRevokeSessionDocument,
  type WebRevokeSessionMutation,
  WebSalesDocument,
  type WebSalesQuery,
  WebSalesReportDocument,
  type WebSalesReportQuery,
  WebSessionsDocument,
  type WebSessionsQuery,
  WebSetCustomerActiveDocument,
  type WebSetCustomerActiveMutation,
  WebSetProductActiveDocument,
  type WebSetProductActiveMutation,
  WebSetSupplierActiveDocument,
  type WebSetSupplierActiveMutation,
  WebSetUserActiveDocument,
  type WebSetUserActiveMutation,
  WebShiftsDocument,
  type WebShiftsQuery,
  WebStockBalancesDocument,
  type WebStockBalancesQuery,
  WebStockMovementsDocument,
  type WebStockMovementsQuery,
  WebStoreSettingsDocument,
  type WebStoreSettingsQuery,
  WebSubmitOpnameDocument,
  type WebSubmitOpnameMutation,
  WebSuppliersDocument,
  type WebSuppliersQuery,
  WebTransfersDocument,
  type WebTransfersQuery,
  WebUpdateCategoryDocument,
  type WebUpdateCategoryMutation,
  WebUpdateCustomerDocument,
  type WebUpdateCustomerMutation,
  WebUpdateOpnameDocument,
  type WebUpdateOpnameMutation,
  WebUpdateProductDocument,
  type WebUpdateProductMutation,
  WebUpdateReceiptSettingsDocument,
  type WebUpdateReceiptSettingsMutation,
  WebUpdateStoreSettingsDocument,
  type WebUpdateStoreSettingsMutation,
  WebUpdateSupplierDocument,
  type WebUpdateSupplierMutation,
  WebUpdateUserDocument,
  type WebUpdateUserMutation,
  WebUsersDocument,
  type WebUsersQuery,
  WebVoidSaleDocument,
  type WebVoidSaleMutation,
} from "./gql/graphql";
import {
  type AddPurchasePaymentInput,
  CashFlowCategory,
  CashFlowType,
  type CloseShiftInput,
  type CreateCashFlowInput,
  type CreateOpnameInput,
  type CreateProductInput,
  type CreatePurchaseInput,
  type CreateSaleReturnInput,
  type CreateTransferInput,
  type CreateUserInput,
  type CustomerInput,
  type OpenShiftInput,
  PaymentMethod as ApiPaymentMethod,
  ReceiptPaperSize,
  StockLocation,
  type StockThresholdInput,
  type SupplierInput,
  type UpdateOpnameInput,
  type UpdateProductInput,
  type UpdateReceiptSettingsInput,
  type UpdateStoreSettingsInput,
  type UpdateUserInput,
  UserRole,
} from "./gql/schema";
import { requestGraphQL } from "./graphql/client";
import { AppError } from "./graphql/errors";
import { fetchAllPages, type FetchAllPagesResult } from "./graphql/pagination";
import {
  isUnknownOutcome,
  keyedClientRequestId,
  mapMutationError,
  moneyString,
  MutationOutcomeUnknown,
  PartialSaveError,
  quantityString,
  refundMethodToApi,
  releaseKeyedIntent,
  releaseKeyedIntentForResult,
  rememberKeyedResult,
} from "./mutations";
import type { Repository } from "./repository";
import type {
  CashFlow,
  DashboardData,
  FinanceReportData,
  InventoryReportData,
  Opname,
  PaymentMethod,
  Product,
  Purchase,
  ReceiptSettings,
  Sale,
  SaleReturnResult,
  SalesReportData,
  SalesReportGroup,
  Shift,
  StoreSettings,
  Transfer,
  User,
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

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const optionalText = (value: string | null | undefined) => {
  const text = (value ?? "").trim();
  return text ? text : null;
};

async function categoryIdFor(name: string): Promise<string> {
  const data = await requestGraphQL<WebCategoriesQuery>(WebCategoriesDocument);
  const category = data.categories.find((entry) => entry.name === name.trim());
  if (!category) throw new Error("Kategori produk tidak ditemukan.");
  return category.id;
}

async function supplierIdFor(name: string): Promise<string> {
  const result = await fetchAllPages<
    WebSuppliersQuery["suppliers"]["items"][number]
  >(async (page, pageSize) => {
    const data = await requestGraphQL<WebSuppliersQuery>(WebSuppliersDocument, {
      page: { page, pageSize },
      sort: { field: "name", direction: "ASC" },
    });
    return data.suppliers;
  });
  const supplier = complete(result, "Supplier").find(
    (entry) => entry.name === name.trim(),
  );
  if (!supplier) throw new Error("Supplier tidak ditemukan.");
  return supplier.id;
}

function productUnitsInput(product: Product) {
  const units =
    product.units && product.units.length > 0
      ? product.units
      : [
          {
            id: "",
            name: product.unit,
            conversionQty: 1,
            sellingPrice: product.price,
            barcode: product.barcode,
          },
        ];

  return units.map((unit) => ({
    ...(UUID_PATTERN.test(unit.id) ? { productUnitId: unit.id } : {}),
    unitName: unit.name.trim(),
    conversionQty: quantityString(unit.conversionQty),
    sellingPrice: moneyString(unit.sellingPrice) ?? "0.00",
    barcode: optionalText(unit.barcode),
  }));
}

function productThresholds(product: Product): StockThresholdInput[] {
  if (product.minStock === null || product.minStoreStock === null) {
    throw new Error("Stok minimum gudang dan toko wajib diisi.");
  }

  return [
    {
      location: StockLocation.Warehouse,
      minQty: quantityString(product.minStock),
    },
    {
      location: StockLocation.Store,
      minQty: quantityString(product.minStoreStock),
    },
  ];
}

function createProductInput(
  product: Product,
  categoryId: string,
): CreateProductInput {
  return {
    sku: product.sku.trim(),
    name: product.name.trim(),
    categoryId,
    baseUnit: product.unit.trim(),
    units: productUnitsInput(product),
    thresholds: productThresholds(product),
  };
}

function updateProductInput(
  product: Product,
  categoryId: string,
): UpdateProductInput {
  return {
    name: product.name.trim(),
    categoryId,
    baseUnit: product.unit.trim(),
    units: productUnitsInput(product),
    thresholds: productThresholds(product),
  };
}

function customerInput(customer: {
  name: string;
  phone: string;
  address: string;
  notes: string;
}): CustomerInput {
  return {
    name: customer.name.trim(),
    phone: optionalText(customer.phone),
    address: optionalText(customer.address),
    notes: optionalText(customer.notes),
  };
}

function supplierInput(supplier: {
  name: string;
  phone: string;
  address: string;
  notes: string;
}): SupplierInput {
  return {
    name: supplier.name.trim(),
    phone: optionalText(supplier.phone),
    address: optionalText(supplier.address),
    notes: optionalText(supplier.notes),
  };
}

const apiPaymentMethod = (method: PaymentMethod): ApiPaymentMethod => {
  const mapped = refundMethodToApi(method);
  if (!mapped) throw new Error("Metode pembayaran tidak didukung server.");
  return mapped;
};

async function runMutation<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw mapMutationError(error);
  }
}

/**
 * Refreshes the affected lists after an unknown mutation outcome so the user
 * can inspect the committed state before deciding whether to submit again.
 * Keyed creates (product, category, customer, supplier, user, purchase,
 * purchase payment, cash flow) keep their clientRequestId for replay through
 * this wrapper. Updates and non-keyed writes cannot be replayed safely, so a
 * duplicate submit could duplicate their effects.
 */
async function runMutationWithRefresh<T>(
  work: () => Promise<T>,
  refresh: Array<() => Promise<unknown>>,
): Promise<T> {
  try {
    return await runMutation(work);
  } catch (error) {
    if (isUnknownOutcome(error)) {
      await Promise.allSettled(refresh.map((load) => load()));
    }
    throw error;
  }
}

async function runKeyedCreate<T>(
  operation: string,
  payload: unknown,
  work: (clientRequestId: string) => Promise<T>,
  refresh: Array<() => Promise<unknown>>,
): Promise<T> {
  const clientRequestId = keyedClientRequestId(operation, payload);
  try {
    const result = await runMutationWithRefresh(
      () => work(clientRequestId),
      refresh,
    );
    releaseKeyedIntent(operation, payload);
    return result;
  } catch (error) {
    if (!isUnknownOutcome(error)) {
      releaseKeyedIntent(operation, payload);
    }
    throw error;
  }
}

class OpnameDraftSubmitUnknown extends MutationOutcomeUnknown {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, OpnameDraftSubmitUnknown.prototype);
  }
}

const CREATE_USER_CONFLICT_MESSAGE =
  "Username sudah dipakai atau pengguna sudah tersimpan dengan password berbeda. Muat ulang daftar pengguna; gunakan username lain atau reset password pengguna yang sudah ada.";

async function syncActiveStatus<T>(options: {
  created: boolean;
  savedId: string;
  savedActive: boolean;
  desiredActive: boolean | undefined;
  work: (active: boolean) => Promise<T>;
  refresh: Array<() => Promise<unknown>>;
}): Promise<T | null> {
  const desiredActive = options.desiredActive;
  if (desiredActive === undefined || options.savedActive === desiredActive) {
    return null;
  }

  try {
    return await runMutation(() => options.work(desiredActive));
  } catch (error) {
    await Promise.allSettled(options.refresh.map((load) => load()));
    throw new PartialSaveError(options.savedId, error, options.created);
  }
}

export function createApiRepository(): Repository {
  const api: Repository = {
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

    async createCategory(name: string): Promise<string> {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Nama kategori wajib diisi.");
      const input = { name: trimmed };
      const refresh = [
        () => requestGraphQL<WebCategoriesQuery>(WebCategoriesDocument),
      ];
      const created = await runKeyedCreate(
        "createCategory",
        input,
        async (clientRequestId) => {
          const data = await requestGraphQL<WebCreateCategoryMutation>(
            WebCreateCategoryDocument,
            { input: { ...input, clientRequestId } },
          );
          return data.createCategory;
        },
        refresh,
      );
      return created.name;
    },

    async renameCategory(
      currentName: string,
      newName: string,
    ): Promise<string> {
      const current = currentName.trim();
      const next = newName.trim();
      if (!next) throw new Error("Nama kategori wajib diisi.");
      const categories = await requestGraphQL<WebCategoriesQuery>(
        WebCategoriesDocument,
      );
      const category = categories.categories.find(
        (entry) => entry.name === current,
      );
      if (!category) throw new Error("Kategori tidak ditemukan.");
      const refresh = [
        () => requestGraphQL<WebCategoriesQuery>(WebCategoriesDocument),
        () =>
          requestGraphQL<WebProductsQuery>(WebProductsDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "name", direction: "ASC" },
          }),
      ];
      const updated = await runMutationWithRefresh(async () => {
        const data = await requestGraphQL<WebUpdateCategoryMutation>(
          WebUpdateCategoryDocument,
          { id: category.id, input: { name: next } },
        );
        return data.updateCategory;
      }, refresh);
      return updated.name;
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

    async listMovements(range?: DateRange) {
      const result = await fetchAllPages<
        WebStockMovementsQuery["stockMovements"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebStockMovementsQuery>(
          WebStockMovementsDocument,
          {
            filter: range ? { range: dateRange(range) } : undefined,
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

    async currentShift(): Promise<Shift | null> {
      const data = await requestGraphQL<WebCurrentShiftQuery>(
        WebCurrentShiftDocument,
      );
      return data.currentShift ? mapShift(data.currentShift) : null;
    },

    async listShifts(): Promise<Shift[]> {
      const result = await fetchAllPages<
        WebShiftsQuery["shifts"]["items"][number]
      >(async (page, pageSize) => {
        const data = await requestGraphQL<WebShiftsQuery>(WebShiftsDocument, {
          page: { page, pageSize },
          sort: { field: "openedAt", direction: "DESC" },
        });
        return data.shifts;
      });
      return complete(result, "Shift").map(mapShift);
    },

    async openShift(openingCash: number): Promise<Shift> {
      const openingCashText = moneyString(openingCash);
      if (!openingCashText) throw new Error("Kas awal wajib diisi.");
      const input: OpenShiftInput = { openingCash: openingCashText };
      const data = await runMutation(() =>
        requestGraphQL<WebOpenShiftMutation>(WebOpenShiftDocument, { input }),
      );
      return mapShift(data.openShift);
    },

    async closeShift(shiftId: string, actualCash: number): Promise<Shift> {
      const actualCashText = moneyString(actualCash);
      if (!actualCashText) throw new Error("Kas aktual wajib diisi.");
      const input: CloseShiftInput = {
        shiftId,
        actualCash: actualCashText,
      };
      const data = await runMutation(() =>
        requestGraphQL<WebCloseShiftMutation>(WebCloseShiftDocument, { input }),
      );
      return mapShift(data.closeShift);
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

    async saveProduct(product: Product): Promise<Product> {
      const categoryId = await categoryIdFor(product.category);
      const created = !product.id;
      const refresh = [
        () =>
          requestGraphQL<WebProductsQuery>(WebProductsDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "name", direction: "ASC" },
          }),
        () =>
          requestGraphQL<WebStockBalancesQuery>(WebStockBalancesDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "productName", direction: "ASC" },
          }),
      ];

      const saved = product.id
        ? await runMutationWithRefresh(async () => {
            const data = await requestGraphQL<WebUpdateProductMutation>(
              WebUpdateProductDocument,
              {
                id: product.id,
                input: updateProductInput(product, categoryId),
              },
            );
            return data.updateProduct;
          }, refresh)
        : await (() => {
            const input = createProductInput(product, categoryId);
            return runKeyedCreate(
              "createProduct",
              input,
              async (clientRequestId) => {
                const data = await requestGraphQL<WebCreateProductMutation>(
                  WebCreateProductDocument,
                  { input: { ...input, clientRequestId } },
                );
                return data.createProduct;
              },
              refresh,
            );
          })();

      const mapped = mapProduct(saved);
      const updated = await syncActiveStatus<Product>({
        created,
        savedId: saved.id,
        savedActive: mapped.active === true,
        desiredActive: product.active,
        refresh,
        work: async (active) => {
          const data = await requestGraphQL<WebSetProductActiveMutation>(
            WebSetProductActiveDocument,
            { id: saved.id, active },
          );
          return mapProduct(data.setProductActive);
        },
      });

      return updated ?? mapped;
    },

    async setProductActive(
      id: string,
      active: boolean,
    ): Promise<Product | null> {
      const data = await runMutation(async () =>
        requestGraphQL<WebSetProductActiveMutation>(
          WebSetProductActiveDocument,
          { id, active },
        ),
      );
      return mapProduct(data.setProductActive);
    },

    async saveCustomer(customer): Promise<ReturnType<typeof mapCustomer>> {
      const input = customerInput(customer);
      const created = !customer.id;
      const refresh = [
        () =>
          requestGraphQL<WebCustomersQuery>(WebCustomersDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "name", direction: "ASC" },
          }),
      ];
      const saved = customer.id
        ? await runMutationWithRefresh(async () => {
            const data = await requestGraphQL<WebUpdateCustomerMutation>(
              WebUpdateCustomerDocument,
              { id: customer.id, input },
            );
            return data.updateCustomer;
          }, refresh)
        : await runKeyedCreate(
            "createCustomer",
            input,
            async (clientRequestId) => {
              const data = await requestGraphQL<WebCreateCustomerMutation>(
                WebCreateCustomerDocument,
                { input: { ...input, clientRequestId } },
              );
              return data.createCustomer;
            },
            refresh,
          );

      const mapped = mapCustomer(saved);
      const updated = await syncActiveStatus<ReturnType<typeof mapCustomer>>({
        created,
        savedId: saved.id,
        savedActive: mapped.active,
        desiredActive: customer.active,
        refresh,
        work: async (active) => {
          const data = await requestGraphQL<WebSetCustomerActiveMutation>(
            WebSetCustomerActiveDocument,
            { id: saved.id, active },
          );
          return mapCustomer(data.setCustomerActive);
        },
      });

      return updated ?? mapped;
    },

    async setCustomerActive(id: string, active: boolean) {
      const data = await runMutation(async () =>
        requestGraphQL<WebSetCustomerActiveMutation>(
          WebSetCustomerActiveDocument,
          { id, active },
        ),
      );
      return mapCustomer(data.setCustomerActive);
    },

    async saveSupplier(supplier): Promise<ReturnType<typeof mapSupplier>> {
      const input = supplierInput(supplier);
      const created = !supplier.id;
      const refresh = [
        () =>
          requestGraphQL<WebSuppliersQuery>(WebSuppliersDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "name", direction: "ASC" },
          }),
      ];
      const saved = supplier.id
        ? await runMutationWithRefresh(async () => {
            const data = await requestGraphQL<WebUpdateSupplierMutation>(
              WebUpdateSupplierDocument,
              { id: supplier.id, input },
            );
            return data.updateSupplier;
          }, refresh)
        : await runKeyedCreate(
            "createSupplier",
            input,
            async (clientRequestId) => {
              const data = await requestGraphQL<WebCreateSupplierMutation>(
                WebCreateSupplierDocument,
                { input: { ...input, clientRequestId } },
              );
              return data.createSupplier;
            },
            refresh,
          );

      const mapped = mapSupplier(saved);
      const updated = await syncActiveStatus<ReturnType<typeof mapSupplier>>({
        created,
        savedId: saved.id,
        savedActive: mapped.active,
        desiredActive: supplier.active,
        refresh,
        work: async (active) => {
          const data = await requestGraphQL<WebSetSupplierActiveMutation>(
            WebSetSupplierActiveDocument,
            { id: saved.id, active },
          );
          return mapSupplier(data.setSupplierActive);
        },
      });

      return updated ?? mapped;
    },

    async setSupplierActive(id: string, active: boolean) {
      const data = await runMutation(async () =>
        requestGraphQL<WebSetSupplierActiveMutation>(
          WebSetSupplierActiveDocument,
          { id, active },
        ),
      );
      return mapSupplier(data.setSupplierActive);
    },

    async createPurchase(input): Promise<Purchase> {
      const supplierId = await supplierIdFor(input.supplierName);
      const items = input.items
        .map((item) => {
          const unitCost = moneyString(item.unitCost);
          if (unitCost === null || moneyCompare(unitCost, 0) <= 0) {
            throw new Error("Harga satuan wajib diisi.");
          }
          return {
            productId: item.productId,
            productUnitId: item.productUnitId ?? "",
            qty: quantityString(item.quantity),
            unitCost,
          };
        })
        .sort((left, right) => left.productId.localeCompare(right.productId));
      if (items.some((item) => !item.productUnitId)) {
        throw new Error("Satuan setiap barang wajib dipilih.");
      }

      const basePayload = {
        supplierId,
        supplierInvoiceNo: optionalText(input.invoice),
        dueDate: optionalText(input.due),
        items,
      };
      const requestPayload: CreatePurchaseInput = {
        ...basePayload,
        clientRequestId: keyedClientRequestId("createPurchase", basePayload),
      };

      const data = await runMutationWithRefresh(
        () =>
          requestGraphQL<WebCreatePurchaseMutation>(WebCreatePurchaseDocument, {
            input: requestPayload,
          }),
        [
          () =>
            requestGraphQL<WebPurchasesQuery>(WebPurchasesDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "createdAt", direction: "DESC" },
            }),
          () =>
            requestGraphQL<WebPayablesQuery>(WebPayablesDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "dueDate", direction: "ASC" },
            }),
        ],
      );
      releaseKeyedIntent("createPurchase", basePayload);
      return mapPurchase(data.createPurchase);
    },

    async payPurchase(
      id: string,
      amount: number,
      method: PaymentMethod,
    ): Promise<Purchase> {
      const basePayload = {
        purchaseId: id,
        amount: moneyString(amount) ?? "0.00",
        paymentMethod: apiPaymentMethod(method),
      };
      const input: AddPurchasePaymentInput = {
        ...basePayload,
        clientRequestId: keyedClientRequestId(
          "addPurchasePayment",
          basePayload,
        ),
      };
      const data = await runMutationWithRefresh(
        () =>
          requestGraphQL<WebAddPurchasePaymentMutation>(
            WebAddPurchasePaymentDocument,
            { input },
          ),
        [
          () =>
            requestGraphQL<WebPurchasesQuery>(WebPurchasesDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "createdAt", direction: "DESC" },
            }),
          () =>
            requestGraphQL<WebPayablesQuery>(WebPayablesDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "dueDate", direction: "ASC" },
            }),
        ],
      );
      releaseKeyedIntent("addPurchasePayment", basePayload);
      return mapPurchase(data.addPurchasePayment);
    },

    async cancelPurchase(id: string): Promise<Purchase> {
      const data = await runMutation(() =>
        requestGraphQL<WebCancelPurchaseMutation>(WebCancelPurchaseDocument, {
          id,
        }),
      );
      return mapPurchase(data.cancelPurchase);
    },

    async createSaleReturn(input): Promise<SaleReturnResult> {
      const sorted = [...input.items].sort((left, right) =>
        left.saleItemId.localeCompare(right.saleItemId),
      );
      const payload: CreateSaleReturnInput = {
        clientReturnId:
          input.clientReturnId?.toLowerCase() ?? crypto.randomUUID(),
        saleId: input.saleId,
        reason: input.reason.trim(),
        items: sorted.map((item) => ({
          saleItemId: item.saleItemId,
          qty: quantityString(item.qty),
        })),
        refundMethod: refundMethodToApi(input.refundMethod ?? null),
      };

      const data = await runMutationWithRefresh(
        () =>
          requestGraphQL<WebCreateSaleReturnMutation>(
            WebCreateSaleReturnDocument,
            { input: payload },
          ),
        [
          () =>
            requestGraphQL<WebSalesQuery>(WebSalesDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "createdAt", direction: "DESC" },
            }),
        ],
      );
      const result = data.createSaleReturn;
      return {
        id: result.id,
        returnNo: result.returnNo,
        saleId: result.saleId,
        reason: result.reason,
        totalRefund: moneyToNumber(result.totalRefund),
        cashRefund: moneyToNumber(result.cashRefund),
        refundMethod: result.refundMethod,
        refundedAt: result.refundedAt,
        createdAt: result.createdAt,
      };
    },

    async voidSale(id: string, reason: string): Promise<Sale> {
      const data = await runMutation(() =>
        requestGraphQL<WebVoidSaleMutation>(WebVoidSaleDocument, {
          id,
          reason: reason.trim(),
        }),
      );
      const sales = await api.listSales!();
      const updated = sales.find((entry) => entry.id === data.voidSale.id);
      if (!updated) throw new Error("Transaksi tidak ditemukan.");
      return updated;
    },

    async createTransfer(from, to, items): Promise<Transfer> {
      const payloadItems = items
        .map((item) => ({
          productId: item.productId,
          productUnitId: item.productUnitId ?? "",
          qty: quantityString(item.quantity),
        }))
        .sort((left, right) => left.productId.localeCompare(right.productId));
      if (payloadItems.some((item) => !item.productUnitId)) {
        throw new Error("Satuan mutasi wajib dipilih.");
      }

      const canonical = {
        fromLocation: apiLocations.locationToApi[
          from
        ] as unknown as StockLocation,
        toLocation: apiLocations.locationToApi[to] as unknown as StockLocation,
        items: payloadItems,
      };
      const input: CreateTransferInput = {
        clientRequestId: keyedClientRequestId("createTransfer", canonical),
        ...canonical,
      };

      const data = await runMutation(() =>
        requestGraphQL<WebCreateTransferMutation>(WebCreateTransferDocument, {
          input,
        }),
      );
      releaseKeyedIntent("createTransfer", canonical);
      return mapTransfer(data.createTransfer);
    },

    async completeTransfer(id: string): Promise<void> {
      await runMutation(() =>
        requestGraphQL<WebCompleteTransferMutation>(
          WebCompleteTransferDocument,
          { id },
        ),
      );
    },

    async cancelTransfer(id: string): Promise<void> {
      await runMutation(() =>
        requestGraphQL<WebCancelTransferMutation>(WebCancelTransferDocument, {
          id,
        }),
      );
    },

    async createOpname(input): Promise<Opname> {
      const items = input.items
        .map((item) => ({
          productId: item.productId,
          physicalQty: quantityString(item.physicalQty),
        }))
        .sort((left, right) => left.productId.localeCompare(right.productId));
      const canonical = {
        location: apiLocations.locationToApi[
          input.location
        ] as unknown as StockLocation,
        items,
      };
      const createInput: CreateOpnameInput = {
        clientRequestId: keyedClientRequestId("createOpname", canonical),
        ...canonical,
      };

      const created = await runMutation(() =>
        requestGraphQL<WebCreateOpnameMutation>(WebCreateOpnameDocument, {
          input: createInput,
        }),
      );
      const createdId = created.createOpname.id;

      try {
        const submitted = await runMutation(() =>
          requestGraphQL<WebSubmitOpnameMutation>(WebSubmitOpnameDocument, {
            id: createdId,
          }),
        );
        const opname = mapOpname(submitted.submitOpname);
        releaseKeyedIntent("createOpname", canonical);
        releaseKeyedIntentForResult("createOpname", createdId);
        return opname;
      } catch (error) {
        rememberKeyedResult("createOpname", canonical, createdId);
        const message =
          error instanceof Error ? error.message : "Pengajuan opname gagal.";
        if (isUnknownOutcome(error)) {
          throw new OpnameDraftSubmitUnknown(
            `Opname tersimpan sebagai draf dan belum diajukan: ${message}`,
          );
        }
        throw new Error(
          `Opname tersimpan sebagai draf dan belum diajukan: ${message}`,
        );
      }
    },

    async updateOpname(
      id: string,
      items: Array<{ productId: string; physicalQty: number }>,
    ): Promise<Opname> {
      const input: UpdateOpnameInput = {
        items: items
          .map((item) => ({
            productId: item.productId,
            physicalQty: quantityString(item.physicalQty),
          }))
          .sort((left, right) => left.productId.localeCompare(right.productId)),
      };
      const refresh = [
        () =>
          requestGraphQL<WebOpnamesQuery>(WebOpnamesDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "createdAt", direction: "DESC" },
          }),
      ];
      try {
        const data = await runMutationWithRefresh(
          () =>
            requestGraphQL<WebUpdateOpnameMutation>(WebUpdateOpnameDocument, {
              id,
              input,
            }),
          refresh,
        );
        return mapOpname(data.updateOpname);
      } finally {
        releaseKeyedIntentForResult("createOpname", id);
      }
    },

    async submitOpname(id: string): Promise<Opname> {
      const refresh = [
        () =>
          requestGraphQL<WebOpnamesQuery>(WebOpnamesDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "createdAt", direction: "DESC" },
          }),
      ];
      try {
        const data = await runMutationWithRefresh(
          () =>
            requestGraphQL<WebSubmitOpnameMutation>(WebSubmitOpnameDocument, {
              id,
            }),
          refresh,
        );
        return mapOpname(data.submitOpname);
      } finally {
        releaseKeyedIntentForResult("createOpname", id);
      }
    },

    async setOpnameStatus(id, status): Promise<void> {
      try {
        if (status === "APPROVED") {
          await runMutation(() =>
            requestGraphQL<WebApproveOpnameMutation>(WebApproveOpnameDocument, {
              id,
            }),
          );
          return;
        }
        if (status === "REJECTED") {
          await runMutation(() =>
            requestGraphQL<WebRejectOpnameMutation>(WebRejectOpnameDocument, {
              id,
            }),
          );
          return;
        }
        throw new Error("Status opname hanya dapat disetujui atau ditolak.");
      } finally {
        releaseKeyedIntentForResult("createOpname", id);
      }
    },

    async createCashFlow(input): Promise<CashFlow> {
      const category =
        input.category === "Pengeluaran" || input.category === "EXPENSE"
          ? CashFlowCategory.Expense
          : input.category === "Modal" || input.category === "CAPITAL"
            ? CashFlowCategory.Capital
            : input.category === "Lainnya" || input.category === "OTHER"
              ? CashFlowCategory.Other
              : (() => {
                  throw new Error("Kategori kas manual tidak didukung.");
                })();
      const basePayload = {
        type: input.type === "IN" ? CashFlowType.In : CashFlowType.Out,
        category,
        paymentMethod: apiPaymentMethod(input.method),
        amount: moneyString(input.amount) ?? "0.00",
        notes: optionalText(input.reference),
      };
      const payload: CreateCashFlowInput = {
        ...basePayload,
        clientRequestId: keyedClientRequestId("createCashFlow", basePayload),
      };

      const data = await runMutationWithRefresh(
        () =>
          requestGraphQL<WebCreateCashFlowMutation>(WebCreateCashFlowDocument, {
            input: payload,
          }),
        [
          () =>
            requestGraphQL<WebCashFlowsQuery>(WebCashFlowsDocument, {
              page: { page: 1, pageSize: 100 },
              sort: { field: "createdAt", direction: "DESC" },
            }),
        ],
      );
      releaseKeyedIntent("createCashFlow", basePayload);
      return mapCashFlow(data.createCashFlow);
    },

    async saveUser(user, password): Promise<User> {
      if (!user.id && !password) {
        throw new Error("Password awal wajib diisi.");
      }
      const created = !user.id;
      const refresh = [
        () =>
          requestGraphQL<WebUsersQuery>(WebUsersDocument, {
            page: { page: 1, pageSize: 100 },
            sort: { field: "name", direction: "ASC" },
          }),
      ];
      const saved = user.id
        ? await runMutationWithRefresh(async () => {
            const input: UpdateUserInput = {
              name: user.name.trim(),
              role: user.role as unknown as UserRole,
            };
            const data = await requestGraphQL<WebUpdateUserMutation>(
              WebUpdateUserDocument,
              { id: user.id, input },
            );
            return data.updateUser;
          }, refresh)
        : await (async () => {
            const baseInput = {
              name: user.name.trim(),
              username: user.username.trim().toLowerCase(),
              role: user.role as unknown as UserRole,
            };
            try {
              return await runKeyedCreate(
                "createUser",
                baseInput,
                async (clientRequestId) => {
                  const input: CreateUserInput = {
                    ...baseInput,
                    password: password!,
                    clientRequestId,
                  };
                  const data = await requestGraphQL<WebCreateUserMutation>(
                    WebCreateUserDocument,
                    { input },
                  );
                  return data.createUser;
                },
                refresh,
              );
            } catch (error) {
              if (error instanceof AppError && error.code === "CONFLICT") {
                throw new AppError(
                  "CONFLICT",
                  CREATE_USER_CONFLICT_MESSAGE,
                  error.status,
                );
              }
              throw error;
            }
          })();

      const mapped = mapUser(saved);
      const updated = await syncActiveStatus<User>({
        created,
        savedId: saved.id,
        savedActive: mapped.active,
        desiredActive: user.active,
        refresh,
        work: async (active) => {
          const data = await requestGraphQL<WebSetUserActiveMutation>(
            WebSetUserActiveDocument,
            { id: saved.id, active },
          );
          return mapUser(data.setUserActive);
        },
      });

      return updated ?? mapped;
    },

    async setUserActive(id: string, active: boolean): Promise<void> {
      await runMutation(() =>
        requestGraphQL<WebSetUserActiveMutation>(WebSetUserActiveDocument, {
          id,
          active,
        }),
      );
    },

    async resetUserPassword(id: string): Promise<string> {
      const data = await runMutation(() =>
        requestGraphQL<WebResetUserPasswordMutation>(
          WebResetUserPasswordDocument,
          { id },
        ),
      );
      return data.resetUserPassword.temporaryPassword;
    },

    async changePassword(
      currentPassword: string,
      newPassword: string,
    ): Promise<void> {
      await runMutation(() =>
        requestGraphQL<WebChangePasswordMutation>(WebChangePasswordDocument, {
          input: { currentPassword, newPassword },
        }),
      );
    },

    async saveSettings(settingsValue): Promise<StoreSettings> {
      const payload: UpdateStoreSettingsInput = {
        storeName: settingsValue.name.trim(),
        tagline: optionalText(settingsValue.tagline),
        address: optionalText(settingsValue.address),
        city: optionalText(settingsValue.city),
        phone: optionalText(settingsValue.phone),
        npwp: optionalText(settingsValue.taxId),
        defaultLocation: apiLocations.locationToApi[
          settingsValue.defaultLocation
        ] as unknown as StockLocation,
        lowStockGuidance: optionalText(settingsValue.lowStockGuidance),
      };
      const data = await runMutation(() =>
        requestGraphQL<WebUpdateStoreSettingsMutation>(
          WebUpdateStoreSettingsDocument,
          { input: payload },
        ),
      );
      return mapStoreSettings(data.updateStoreSettings);
    },

    async saveReceiptSettings(value): Promise<ReceiptSettings> {
      const payload: UpdateReceiptSettingsInput = {
        paperSize:
          value.paperSize === "80mm"
            ? ReceiptPaperSize.Mm80
            : ReceiptPaperSize.Mm58,
        showPrice: value.showPrice,
        footerText: optionalText(value.footer),
        autoPrint: value.autoPrint,
      };
      const data = await runMutation(() =>
        requestGraphQL<WebUpdateReceiptSettingsMutation>(
          WebUpdateReceiptSettingsDocument,
          { input: payload },
        ),
      );
      return mapReceiptSettings(data.updateReceiptSettings);
    },

    async setDeviceStatus(id, status): Promise<void> {
      if (status === "APPROVED") {
        await runMutation(() =>
          requestGraphQL<WebApproveDeviceMutation>(WebApproveDeviceDocument, {
            deviceId: id,
          }),
        );
        return;
      }
      if (status === "REVOKED") {
        await runMutation(() =>
          requestGraphQL<WebRevokeDeviceMutation>(WebRevokeDeviceDocument, {
            deviceId: id,
          }),
        );
        return;
      }
      throw new Error("Status perangkat tidak didukung.");
    },

    async revokeSession(id: string): Promise<void> {
      await runMutation(() =>
        requestGraphQL<WebRevokeSessionMutation>(WebRevokeSessionDocument, {
          sessionId: id,
        }),
      );
    },
  };

  return api;
}
