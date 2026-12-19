import {
  decimalToScaled,
  moneyToNumber,
  moneyToScaled,
  percentToNumber,
  quantityCompare,
  quantityToNumber,
  quantityToScaled,
  scaledPercentage,
  scaledSubtract,
  scaledToNumber,
} from "../lib/decimal";
import type {
  WebAuditEventsQuery,
  WebCashFlowsQuery,
  WebCustomersQuery,
  WebDashboardSummaryQuery,
  WebDevicesQuery,
  WebFinanceReportQuery,
  WebInventoryReportQuery,
  WebOpnamesQuery,
  WebPayablesQuery,
  WebProductsQuery,
  WebPurchasesQuery,
  WebReceiptSettingsQuery,
  WebReceivablesQuery,
  WebSalesQuery,
  WebSalesReportQuery,
  WebSessionsQuery,
  WebShiftFieldsFragment,
  WebStockBalancesQuery,
  WebStockMovementsQuery,
  WebStoreSettingsQuery,
  WebSuppliersQuery,
  WebTransfersQuery,
  WebUsersQuery,
} from "./gql/graphql";
import type {
  AuditEvent,
  CashFlow,
  Customer,
  DashboardData,
  Device,
  FinanceReportData,
  FinanceReportRow,
  InventoryReportData,
  LocationCode,
  Opname,
  Payable,
  PaymentMethod,
  Product,
  ProductUnit,
  Purchase,
  ReceiptSettings,
  Receivable,
  Sale,
  SalesReportData,
  SalesReportRow,
  SaleStatus,
  Shift,
  StockMovement,
  StockStatus,
  StoreSettings,
  Supplier,
  Transfer,
  User,
  WebSession,
} from "./types";

type ApiProductNode = WebProductsQuery["products"]["items"][number];
type ApiBalanceNode = WebStockBalancesQuery["stockBalances"]["items"][number];

const locationFromApi: Record<string, LocationCode> = {
  WAREHOUSE: "WH-BACK",
  STORE: "STORE-FRONT",
};

const locationToApi: Record<LocationCode, "WAREHOUSE" | "STORE"> = {
  "WH-BACK": "WAREHOUSE",
  "STORE-FRONT": "STORE",
};

const stockStatusFromApi: Record<string, StockStatus> = {
  OK: "AMAN",
  LOW: "MENIPIS",
  OUT: "HABIS",
};

const paymentMethodFromApi: Record<string, PaymentMethod> = {
  CASH: "TUNAI",
  QRIS: "QRIS",
  TRANSFER: "TRANSFER",
  DEBIT: "DEBIT",
  DEBT: "HUTANG",
  MIXED: "CAMPURAN",
};

const cashFlowCategoryLabels: Record<string, string> = {
  CAPITAL: "Modal",
  DEBT_PAYMENT: "Pembayaran hutang",
  EXPENSE: "Pengeluaran",
  OTHER: "Lainnya",
  PURCHASE: "Pembelian",
  REFUND: "Retur",
  SALES: "Penjualan",
};

const paymentStatusFromApi = (status: string) =>
  status === "PAID" || status === "PARTIAL" ? status : "UNPAID";

/**
 * conversionQty is a numeric(12,3) string. At scale 3, 1000n is 1.000, the
 * single base unit required by the server catalog invariant.
 */
const BASE_CONVERSION_SCALED = 1000n;

function baseUnitNode(
  units: ApiProductNode["units"],
): ApiProductNode["units"][number] | undefined {
  return (
    units.find(
      (unit) => quantityToScaled(unit.conversionQty) === BASE_CONVERSION_SCALED,
    ) ??
    units.reduce<ApiProductNode["units"][number] | undefined>(
      (base, unit) =>
        !base ||
        quantityToScaled(unit.conversionQty) <
          quantityToScaled(base.conversionQty)
          ? unit
          : base,
      undefined,
    )
  );
}

function mapUnits(node: ApiProductNode): ProductUnit[] {
  return node.units.map((unit) => ({
    id: unit.id,
    name: unit.unitName,
    conversionQty: quantityToNumber(unit.conversionQty),
    sellingPrice: moneyToNumber(unit.sellingPrice),
    barcode: unit.barcode ?? "",
    isBase: quantityCompare(unit.conversionQty, 1) === 0,
  }));
}

function statusFromBalances(
  balances: Array<{ status: StockStatus }>,
): StockStatus | undefined {
  if (balances.some((balance) => balance.status === "HABIS")) return "HABIS";
  if (balances.some((balance) => balance.status === "MENIPIS"))
    return "MENIPIS";
  if (balances.length > 0) return "AMAN";
  return undefined;
}

export function mapProduct(
  node: ApiProductNode,
  balances: Array<{
    location: LocationCode;
    qty: number;
    minQty: number | null;
    status: StockStatus;
  }> = [],
): Product {
  const units = mapUnits(node);
  const base = baseUnitNode(node.units);
  const warehouse = balances.find((balance) => balance.location === "WH-BACK");
  const store = balances.find((balance) => balance.location === "STORE-FRONT");
  const warehouseThreshold = node.thresholds.find(
    (threshold) => threshold.location === "WAREHOUSE",
  );
  const storeThreshold = node.thresholds.find(
    (threshold) => threshold.location === "STORE",
  );

  return {
    id: node.id,
    sku: node.sku,
    barcode: base?.barcode ?? "",
    name: node.name,
    category: node.category.name,
    brand: "",
    unit: node.baseUnit,
    cost: node.avgCost === null ? null : moneyToNumber(node.avgCost),
    price: base ? moneyToNumber(base.sellingPrice) : 0,
    warehouseStock: warehouse?.qty ?? 0,
    storeStock: store?.qty ?? 0,
    hasWarehouseStock:
      warehouse !== undefined && quantityCompare(warehouse.qty, 0) > 0,
    hasStoreStock: store !== undefined && quantityCompare(store.qty, 0) > 0,
    minStock: warehouseThreshold
      ? quantityToNumber(warehouseThreshold.minQty)
      : (warehouse?.minQty ?? null),
    minStoreStock: storeThreshold
      ? quantityToNumber(storeThreshold.minQty)
      : (store?.minQty ?? null),
    color: "",
    units,
    active: node.isActive,
    status: statusFromBalances(balances),
  };
}

export function mapProducts(
  products: ApiProductNode[],
  balances: ApiBalanceNode[],
): Product[] {
  const byProduct = new Map<
    string,
    Array<{
      location: LocationCode;
      qty: number;
      minQty: number | null;
      status: StockStatus;
    }>
  >();

  for (const balance of balances) {
    const list = byProduct.get(balance.productId) ?? [];
    list.push({
      location: locationFromApi[balance.location] ?? "WH-BACK",
      qty: quantityToNumber(balance.qty),
      minQty: balance.minQty === null ? null : quantityToNumber(balance.minQty),
      status: stockStatusFromApi[balance.status] ?? "AMAN",
    });
    byProduct.set(balance.productId, list);
  }

  return products.map((product) =>
    mapProduct(product, byProduct.get(product.id)),
  );
}

export function mapCategories(nodes: Array<{ name: string }>): string[] {
  return [...new Set(nodes.map((node) => node.name))];
}

type ReturnNode = WebSalesQuery["sales"]["items"][number]["returns"][number];

function returnedBySaleItem(returns: ReturnNode[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();

  for (const entry of returns) {
    for (const item of entry.items) {
      totals.set(
        item.saleItemId,
        (totals.get(item.saleItemId) ?? 0n) + quantityToScaled(item.qty),
      );
    }
  }

  return totals;
}

function refundedBySaleItem(returns: ReturnNode[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();

  for (const entry of returns) {
    for (const item of entry.items) {
      totals.set(
        item.saleItemId,
        (totals.get(item.saleItemId) ?? 0n) + moneyToScaled(item.refundAmount),
      );
    }
  }

  return totals;
}

type SaleItemCore = {
  id: string;
  qty: string;
};

function saleStatus(
  status: string,
  items: SaleItemCore[],
  returns: ReturnNode[],
): SaleStatus {
  if (status === "VOIDED") return "VOIDED";

  const returned = returnedBySaleItem(returns);
  let anyReturned = false;
  let allReturned = items.length > 0;

  for (const item of items) {
    const sold = quantityToScaled(item.qty);
    const back = returned.get(item.id) ?? 0n;
    if (back > 0n) anyReturned = true;
    if (sold === 0n || back < sold) allReturned = false;
  }

  if (allReturned) return "RETURNED";
  return anyReturned ? "PARTIAL_RETURN" : "COMPLETED";
}

type SaleItemCoreNode = {
  id: string;
  productId: string;
  productName: string;
  productUnitId: string;
  qty: string;
  unitName: string;
  unitPrice: string;
  discount: string;
  subtotal: string;
};

function mapSaleCoreItem(
  item: SaleItemCoreNode,
  returned: bigint,
  refunded: bigint,
) {
  const subtotal = moneyToScaled(item.subtotal);
  const remaining = scaledSubtract(subtotal, refunded);

  return {
    id: item.id,
    productId: item.productId,
    name: item.productName,
    productUnitId: item.productUnitId,
    unit: item.unitName,
    quantity: quantityToNumber(item.qty),
    price: moneyToNumber(item.unitPrice),
    discount: moneyToNumber(item.discount),
    returned: returned === 0n ? 0 : scaledToNumber(returned, 3),
    remainingQuantity: scaledToNumber(
      scaledSubtract(quantityToScaled(item.qty), returned),
      3,
    ),
    subtotal: scaledToNumber(subtotal, 2),
    remainingSubtotal: scaledToNumber(remaining, 2),
  };
}

type SaleCoreNode = {
  id: string;
  invoiceNo: string;
  createdAt: string;
  status: string;
  settlementMethod: string;
  subtotal: string;
  discount: string;
  totalAmount: string;
  paid: string | null;
  user: { id: string; name: string };
  device: { id: string; name: string } | null;
  items: Array<{
    id: string;
    productId: string;
    productName: string;
    productUnitId: string;
    qty: string;
    unitName: string;
    unitPrice: string;
    discount: string;
    subtotal: string;
  }>;
};

function mapSaleCore(
  node: SaleCoreNode,
  returns: ReturnNode[],
  payments: Array<{
    id: string;
    method: string;
    amount: string;
    cashReceived: string;
    paidAt: string;
  }>,
): Sale {
  const returned = returnedBySaleItem(returns);
  const refunded = refundedBySaleItem(returns);
  const items = node.items.map((item) => {
    const back = returned.get(item.id) ?? 0n;
    const refund = refunded.get(item.id) ?? 0n;
    return mapSaleCoreItem(item, back, refund);
  });
  const received = payments.reduce((total, payment) => {
    return total + moneyToScaled(payment.amount);
  }, 0n);
  const cashTendered = payments.reduce((total, payment) => {
    return total + moneyToScaled(payment.cashReceived);
  }, 0n);
  const totalRefunded = returns.reduce(
    (sum, entry) => sum + moneyToScaled(entry.totalRefund),
    0n,
  );

  return {
    id: node.id,
    number: node.invoiceNo,
    time: node.createdAt,
    cashier: node.user.name,
    terminal: node.device?.name ?? "",
    method: paymentMethodFromApi[node.settlementMethod] ?? "TUNAI",
    status: saleStatus(node.status, node.items, returns),
    received: scaledToNumber(received, 2),
    cashTendered: scaledToNumber(cashTendered, 2),
    paid: node.paid === null ? null : moneyToNumber(node.paid),
    netTotal: scaledToNumber(
      scaledSubtract(moneyToScaled(node.totalAmount), totalRefunded),
      2,
    ),
    totalRefund: scaledToNumber(totalRefunded, 2),
    items,
    payments: payments.map((payment) => ({
      id: payment.id,
      method: paymentMethodFromApi[payment.method] ?? "TUNAI",
      amount: moneyToNumber(payment.amount),
      cashReceived: moneyToNumber(payment.cashReceived),
      paidAt: payment.paidAt,
    })),
    totals: {
      subtotal: moneyToNumber(node.subtotal),
      discount: moneyToNumber(node.discount),
      grandTotal: moneyToNumber(node.totalAmount),
    },
  };
}

export function mapSale(node: WebSalesQuery["sales"]["items"][number]): Sale {
  return mapSaleCore(node, node.returns, node.payments);
}

export function mapRecentSale(
  node: WebDashboardSummaryQuery["dashboardSummary"]["recentSales"][number],
): Sale {
  return mapSaleCore(node, node.returns, node.payments);
}

export function mapPurchase(
  node: WebPurchasesQuery["purchases"]["items"][number],
): Purchase {
  return {
    id: node.id,
    number: node.purchaseNo,
    supplierName: node.supplierName,
    invoice: node.supplierInvoiceNo ?? node.purchaseNo,
    date: node.receivedAt ?? node.createdAt,
    due: node.dueDate ?? "",
    total: moneyToNumber(node.totalAmount),
    paid: moneyToNumber(node.paid),
    status: node.status === "CANCELLED" ? "CANCELLED" : "RECEIVED",
    payStatus: paymentStatusFromApi(node.paymentStatus),
    itemCount: node.items.length,
    outstanding: moneyToNumber(node.outstanding),
    items: node.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      productUnitId: item.productUnitId,
      unitName: item.unitName,
      quantity: quantityToNumber(item.qty),
      unitCost: moneyToNumber(item.unitCost),
    })),
  };
}

export function mapPayable(
  node: WebPayablesQuery["payables"]["items"][number],
): Payable {
  return {
    id: node.purchase.id,
    supplierName: node.supplier.name,
    invoice: node.supplierInvoiceNo ?? node.purchaseNo,
    due: node.dueDate ?? "",
    total: moneyToNumber(node.totalAmount),
    paid: moneyToNumber(node.paid),
    status: paymentStatusFromApi(node.paymentStatus),
    outstanding: moneyToNumber(node.outstanding),
  };
}

export function mapSupplier(
  node: WebSuppliersQuery["suppliers"]["items"][number],
  payable = 0,
): Supplier {
  return {
    id: node.id,
    name: node.name,
    phone: node.phone ?? "",
    address: node.address ?? "",
    notes: node.notes ?? "",
    payable,
    active: node.isActive,
  };
}

export function mapSuppliersWithPayables(
  suppliers: WebSuppliersQuery["suppliers"]["items"],
  payables: WebPayablesQuery["payables"]["items"],
): Supplier[] {
  const totals = new Map<string, bigint>();

  for (const payable of payables) {
    totals.set(
      payable.supplier.id,
      (totals.get(payable.supplier.id) ?? 0n) +
        moneyToScaled(payable.outstanding),
    );
  }

  return suppliers.map((supplier) => {
    const total = totals.get(supplier.id) ?? 0n;
    return mapSupplier(supplier, scaledToNumber(total, 2));
  });
}

export function mapCustomer(
  node: WebCustomersQuery["customers"]["items"][number],
): Customer {
  return {
    id: node.id,
    name: node.name,
    phone: node.phone ?? "",
    address: node.address ?? "",
    notes: node.notes ?? "",
    outstanding: moneyToNumber(node.outstandingReceivable),
    active: node.isActive,
  };
}

export function mapMovement(
  node: WebStockMovementsQuery["stockMovements"]["items"][number],
): StockMovement {
  return {
    id: node.id,
    time: node.createdAt,
    productId: node.productId,
    productName: node.product.name,
    location: locationFromApi[node.location] ?? "WH-BACK",
    type: node.movementType,
    quantity: quantityToNumber(node.qtyChange),
    reference: node.referenceId ?? "",
    note: node.notes ?? "",
    createdBy: node.createdBy.name,
  };
}

export function mapTransfer(
  node: WebTransfersQuery["transfers"]["items"][number],
): Transfer {
  return {
    id: node.id,
    number: node.transferNo,
    from: locationFromApi[node.fromLocation] ?? "WH-BACK",
    to: locationFromApi[node.toLocation] ?? "STORE-FRONT",
    status: node.status,
    created: node.createdAt,
    completed: node.completedAt ?? null,
    createdBy: node.createdBy.name,
    approvedBy: node.reviewedBy?.name ?? null,
    itemCount: node.items.length,
    items: node.items.map((item) => ({
      productId: item.productId,
      productName: item.product.name,
      productUnitId: item.productUnitId,
      unit: item.unit.unitName,
      quantity: quantityToNumber(item.qty),
    })),
  };
}

export function mapOpname(
  node: WebOpnamesQuery["opnames"]["items"][number],
): Opname {
  const status =
    node.status === "PENDING"
      ? node.submittedAt
        ? "PENDING_REVIEW"
        : "DRAFT"
      : node.status;

  return {
    id: node.id,
    number: node.opnameNo,
    location: locationFromApi[node.location] ?? "WH-BACK",
    status,
    created: node.createdAt,
    createdBy: node.createdBy.name,
    reviewedBy: node.reviewedBy?.name ?? null,
    items: node.items.map((item) => ({
      productId: item.productId,
      productName: item.product.name,
      systemQty: quantityToNumber(item.systemQty),
      physicalQty: quantityToNumber(item.physicalQty),
    })),
  };
}

export function mapCashFlow(
  node: WebCashFlowsQuery["cashFlows"]["items"][number],
): CashFlow {
  return {
    id: node.id,
    time: node.createdAt,
    type: node.type,
    category: cashFlowCategoryLabels[node.category] ?? node.category,
    method: paymentMethodFromApi[node.paymentMethod] ?? "TUNAI",
    amount: moneyToNumber(node.amount),
    reference: node.referenceId ?? node.notes ?? "",
    source: node.source,
    createdBy: node.createdBy.name,
  };
}

export function mapReceivable(
  node: WebReceivablesQuery["receivables"]["items"][number],
): Receivable {
  return {
    id: node.sale.id,
    customerName: node.customer.name,
    invoice: node.invoiceNo,
    due: "",
    total: moneyToNumber(node.totalAmount),
    paid: moneyToNumber(node.paid),
    outstanding: moneyToNumber(node.outstanding),
  };
}

export function mapUser(node: WebUsersQuery["users"]["items"][number]): User {
  return {
    id: node.id,
    name: node.name,
    username: node.username,
    role: node.role,
    email: "",
    phone: "",
    active: node.isActive,
    lastLogin: node.lastLoginAt ?? "",
  };
}

export function mapAuditEvent(
  node: WebAuditEventsQuery["auditEvents"]["items"][number],
): AuditEvent {
  return {
    id: node.id,
    time: node.createdAt,
    actor: node.actor?.name ?? "",
    role: node.actor?.role ?? "CASHIER",
    event: node.eventType,
    entity: node.entityType ?? node.entityId ?? "",
    summary: node.metadata,
  };
}

const deviceStatusFromApi = (status: string) =>
  status === "ACTIVE"
    ? "APPROVED"
    : status === "PENDING"
      ? "PENDING"
      : "REVOKED";

export function mapDevice(
  node: WebDevicesQuery["devices"]["items"][number],
): Device {
  return {
    id: node.id,
    name: node.name,
    platform: node.platform === "TAURI" ? "POS" : "ANDROID",
    status: deviceStatusFromApi(node.status),
    lastSeen: node.lastSeenAt ?? "",
  };
}

export function mapSession(
  node: WebSessionsQuery["sessions"][number],
): WebSession {
  return {
    id: node.id,
    device: "",
    created: node.createdAt,
    lastSeen: node.lastSeenAt ?? node.createdAt,
    current: null,
  };
}

export function mapShift(node: WebShiftFieldsFragment): Shift {
  return {
    id: node.id,
    userId: node.userId,
    userName: node.user.name,
    status: node.status === "OPEN" ? "OPEN" : "CLOSED",
    source: node.source === "OFFLINE" ? "OFFLINE" : "ONLINE",
    openedAt: node.openedAt,
    closedAt: node.closedAt,
    openingCash: moneyToNumber(node.openingCash),
    expectedCash:
      node.expectedCash === null ? null : moneyToNumber(node.expectedCash),
    actualCash:
      node.actualCash === null ? null : moneyToNumber(node.actualCash),
  };
}

export function mapStoreSettings(
  node: WebStoreSettingsQuery["storeSettings"],
): StoreSettings {
  return {
    name: node.storeName,
    tagline: node.tagline ?? "",
    address: node.address ?? "",
    city: node.city ?? "",
    phone: node.phone ?? "",
    taxId: node.npwp ?? "",
    receiptSize: "",
    showPrice: false,
    defaultLocation: locationFromApi[node.defaultLocation] ?? "WH-BACK",
    lowStockGuidance: node.lowStockGuidance ?? "",
  };
}

export function mapReceiptSettings(
  node: WebReceiptSettingsQuery["receiptSettings"],
): ReceiptSettings {
  return {
    paperSize: node.paperSize === "MM80" ? "80mm" : "58mm",
    showPrice: node.showPrice,
    footer: node.footerText ?? "",
    autoPrint: node.autoPrint,
  };
}

function hppPercentFromMargin(margin: string | null): number | null {
  if (margin === null) return null;

  return scaledToNumber(
    scaledSubtract(decimalToScaled("100", 4), decimalToScaled(margin, 4)),
    4,
  );
}

export function mapDashboardSummary(
  node: WebDashboardSummaryQuery["dashboardSummary"],
): DashboardData {
  return {
    asOf: node.asOf,
    salesTotal: moneyToNumber(node.salesTotal),
    salesSeries: node.salesSeries.map((point) => ({
      date: point.date,
      total: moneyToNumber(point.total),
      saleCount: point.saleCount,
    })),
    cogsTotal: node.cogsTotal === null ? null : moneyToNumber(node.cogsTotal),
    grossProfit:
      node.grossProfit === null ? null : moneyToNumber(node.grossProfit),
    marginPercent:
      node.marginPercent === null ? null : percentToNumber(node.marginPercent),
    hppPercent: hppPercentFromMargin(node.marginPercent),
    lowStock: node.lowStock.map((balance) => ({
      productId: balance.productId,
      productName: balance.product.name,
      sku: balance.product.sku,
      location: locationFromApi[balance.location] ?? "WH-BACK",
      qty: quantityToNumber(balance.qty),
      minQty: balance.minQty === null ? null : quantityToNumber(balance.minQty),
      status: stockStatusFromApi[balance.status] ?? "AMAN",
    })),
    stockStatus: {
      aman: node.stockStatus.ok,
      menipis: node.stockStatus.low,
      habis: node.stockStatus.out,
    },
    recentSales: node.recentSales.map(mapRecentSale),
  };
}

export function mapSalesReport(
  node: WebSalesReportQuery["salesReport"],
): SalesReportData {
  const rows: SalesReportRow[] = node.rows.map((row) => ({
    groupKey: row.groupKey,
    groupLabel: row.groupLabel,
    qtyBase: quantityToNumber(row.qtyBase),
    saleCount: row.saleCount,
    sales: moneyToNumber(row.sales),
    cogs: moneyToNumber(row.cogs),
    grossProfit: moneyToNumber(row.grossProfit),
    discount: moneyToNumber(row.discount),
    returns: moneyToNumber(row.returns),
  }));

  return {
    generatedAt: node.generatedAt,
    salesTotal: moneyToNumber(node.salesTotal),
    cogsTotal: moneyToNumber(node.cogsTotal),
    grossProfitTotal: moneyToNumber(node.grossProfitTotal),
    discountTotal: moneyToNumber(node.discountTotal),
    returnsTotal: moneyToNumber(node.returnsTotal),
    saleCount: node.saleCount,
    marginPercent: scaledPercentage(
      moneyToScaled(node.grossProfitTotal),
      scaledSubtract(
        moneyToScaled(node.salesTotal),
        moneyToScaled(node.returnsTotal),
      ),
    ),
    rows,
  };
}

export function mapInventoryReport(
  node: WebInventoryReportQuery["inventoryReport"],
): InventoryReportData {
  return {
    generatedAt: node.generatedAt,
    totalValue: moneyToNumber(node.totalValue),
    lowCount: node.lowCount,
    outCount: node.outCount,
    rows: node.rows.map((row) => ({
      productId: row.product.id,
      productName: row.product.name,
      sku: row.product.sku,
      location: locationFromApi[row.location] ?? "WH-BACK",
      openingQty: quantityToNumber(row.openingQty),
      receivedQty: quantityToNumber(row.receivedQty),
      soldQty: quantityToNumber(row.soldQty),
      adjustedQty: quantityToNumber(row.adjustedQty),
      closingQty: quantityToNumber(row.closingQty),
      minQty: row.minQty === null ? null : quantityToNumber(row.minQty),
      status: stockStatusFromApi[row.status] ?? "AMAN",
      avgCost: moneyToNumber(row.avgCost),
      value: moneyToNumber(row.value),
    })),
  };
}

export function mapFinanceReport(
  node: WebFinanceReportQuery["financeReport"],
): FinanceReportData {
  const byCategory: FinanceReportRow[] = node.byCategory.map((row) => ({
    category: cashFlowCategoryLabels[row.category] ?? row.category,
    type: row.type,
    amount: moneyToNumber(row.amount),
    count: row.count,
  }));

  return {
    generatedAt: node.generatedAt,
    cashIn: moneyToNumber(node.cashIn),
    cashOut: moneyToNumber(node.cashOut),
    netCash: moneyToNumber(node.netCash),
    payablesOutstanding: moneyToNumber(node.payablesOutstanding),
    receivablesOutstanding: moneyToNumber(node.receivablesOutstanding),
    byCategory,
  };
}

export const apiLocations = { locationFromApi, locationToApi };
