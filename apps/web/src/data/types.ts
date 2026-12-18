export type Role = "OWNER" | "ADMIN" | "CASHIER" | "WAREHOUSE";

export type LocationCode = "WH-BACK" | "STORE-FRONT";

export type User = {
  id: string;
  name: string;
  username: string;
  role: Role;
  email: string;
  phone: string;
  active: boolean;
  lastLogin: string;
};

export type ProductUnit = {
  id: string;
  name: string;
  conversionQty: number;
  sellingPrice: number;
  barcode: string;
  isBase?: boolean;
};

export type Product = {
  id: string;
  sku: string;
  barcode: string;
  name: string;
  category: string;
  brand: string;
  unit: string;
  cost: number | null;
  price: number;
  warehouseStock: number;
  storeStock: number;
  hasWarehouseStock?: boolean;
  hasStoreStock?: boolean;
  minStock: number | null;
  minStoreStock: number | null;
  color: string;
  units?: ProductUnit[];
  active?: boolean;
  status?: StockStatus;
};

export type SaleItem = {
  id: string;
  productId: string;
  name: string;
  productUnitId?: string;
  unit: string;
  quantity: number;
  price: number;
  cost?: number;
  discount: number;
  returned: number;
  subtotal?: number;
  remainingSubtotal?: number;
  remainingQuantity?: number;
};

export type SaleStatus = "COMPLETED" | "PARTIAL_RETURN" | "RETURNED" | "VOIDED";
export type PaymentMethod =
  "TUNAI" | "QRIS" | "DEBIT" | "TRANSFER" | "HUTANG" | "CAMPURAN";

export type SalePayment = {
  id: string;
  method: PaymentMethod;
  amount: number;
  cashReceived: number;
  paidAt: string;
};

export type Sale = {
  id: string;
  number: string;
  time: string;
  cashier: string;
  terminal: string;
  method: PaymentMethod;
  status: SaleStatus;
  received: number;
  cashTendered?: number;
  paid: number | null;
  netTotal?: number;
  totalRefund?: number;
  items: SaleItem[];
  payments?: SalePayment[];
  totals?: SaleTotals;
};

export type SaleReturnResult = {
  id: string;
  returnNo: string;
  saleId: string;
  reason: string;
  totalRefund: number;
  cashRefund: number;
  refundMethod: string | null;
  refundedAt: string | null;
  createdAt: string;
};

export type TransferItem = {
  productId: string;
  productName: string;
  productUnitId?: string;
  unit: string;
  quantity: number;
};

export type Transfer = {
  id: string;
  number: string;
  from: LocationCode;
  to: LocationCode;
  status: "PENDING" | "COMPLETED" | "CANCELLED";
  created: string;
  completed: string | null;
  createdBy: string;
  approvedBy: string | null;
  itemCount: number;
  items?: TransferItem[];
};

export type Payable = {
  id: string;
  supplierName: string;
  invoice: string;
  due: string;
  total: number;
  paid: number;
  status: "PARTIAL" | "UNPAID" | "PAID";
  outstanding?: number;
};

export type StoreSettings = {
  name: string;
  tagline: string;
  address: string;
  city: string;
  phone: string;
  taxId: string;
  receiptSize: string;
  showPrice: boolean;
  defaultLocation: LocationCode;
  lowStockGuidance: string;
};

export type SaleTotals = {
  subtotal: number;
  discount: number;
  grandTotal: number;
  cogs?: number;
};

export type StockStatus = "AMAN" | "MENIPIS" | "HABIS";

export type SalesKpis = {
  revenue: number;
  cogs: number | null;
  grossProfit: number | null;
  margin: number | null;
};

export type Supplier = {
  id: string;
  name: string;
  phone: string;
  address: string;
  notes: string;
  payable: number;
  active: boolean;
};

export type Customer = {
  id: string;
  name: string;
  phone: string;
  address: string;
  notes: string;
  outstanding: number;
  active: boolean;
};

export type PurchaseStatus = "RECEIVED" | "ORDERED" | "CANCELLED";

export type PurchaseItem = {
  productId: string;
  productName: string;
  productUnitId?: string;
  unitName?: string;
  quantity: number;
  unitCost: number;
  /** Raw input text; absent means the legacy numeric value is the source. */
  unitCostText?: string;
};

export type Purchase = {
  id: string;
  number: string;
  supplierName: string;
  invoice: string;
  date: string;
  due: string;
  total: number;
  paid: number;
  status: PurchaseStatus;
  payStatus: "PAID" | "PARTIAL" | "UNPAID";
  itemCount: number;
  items?: PurchaseItem[];
  outstanding?: number;
};

export type StockMovementType =
  | "PURCHASE"
  | "PURCHASE_CANCEL"
  | "SALE"
  | "TRANSFER_OUT"
  | "TRANSFER_IN"
  | "OPNAME"
  | "RETURN"
  | "SALE_VOID"
  | "ADJUSTMENT";

export type StockMovement = {
  id: string;
  time: string;
  productId: string;
  productName: string;
  location: LocationCode;
  type: StockMovementType;
  quantity: number;
  reference: string;
  note: string;
  createdBy: string;
};

export type CashFlow = {
  id: string;
  time: string;
  type: "IN" | "OUT";
  category: string;
  method: PaymentMethod;
  amount: number;
  reference: string;
  source: "AUTO" | "MANUAL";
  createdBy: string;
};

export type Receivable = {
  id: string;
  customerName: string;
  invoice: string;
  due: string;
  total: number;
  paid: number;
  outstanding?: number;
};

export type AuditEvent = {
  id: string;
  time: string;
  actor: string;
  role: Role;
  event: string;
  entity: string;
  summary: string;
};

export type DeviceStatus = "APPROVED" | "PENDING" | "REVOKED";

export type Device = {
  id: string;
  name: string;
  platform: "WEB" | "POS" | "ANDROID";
  status: DeviceStatus;
  lastSeen: string;
};

export type WebSession = {
  id: string;
  device: string;
  created: string;
  lastSeen: string;
  current: boolean | null;
};

export type Shift = {
  id: string;
  userId: string;
  userName: string;
  status: "OPEN" | "CLOSED";
  source: "ONLINE" | "OFFLINE";
  openedAt: string;
  closedAt: string | null;
  openingCash: number;
  expectedCash: number | null;
  actualCash: number | null;
};

export type ReceiptSettings = {
  paperSize: "58mm" | "80mm";
  showPrice: boolean;
  footer: string;
  autoPrint: boolean;
};

export type OpnameItem = {
  productId: string;
  productName: string;
  systemQty: number;
  physicalQty: number;
};

export type Opname = {
  id: string;
  number: string;
  location: LocationCode;
  status: "DRAFT" | "PENDING_REVIEW" | "APPROVED" | "REJECTED";
  created: string;
  createdBy: string;
  reviewedBy: string | null;
  items: OpnameItem[];
};

export type DashboardLowStockItem = {
  productId: string;
  productName: string;
  sku: string;
  location: LocationCode;
  qty: number;
  minQty: number | null;
  status: StockStatus;
};

export type DashboardData = {
  asOf: string;
  salesTotal: number;
  salesSeries: Array<{ date: string; total: number; saleCount: number }>;
  cogsTotal: number | null;
  grossProfit: number | null;
  marginPercent: number | null;
  hppPercent: number | null;
  lowStock: DashboardLowStockItem[];
  stockStatus: { aman: number; menipis: number; habis: number };
  recentSales: Sale[];
};

export type SalesReportGroup = "DAY" | "PRODUCT" | "CASHIER";

export type SalesReportRow = {
  groupKey: string;
  groupLabel: string;
  qtyBase: number;
  saleCount: number;
  sales: number;
  cogs: number;
  grossProfit: number;
  discount: number;
  returns: number;
};

export type SalesReportData = {
  generatedAt: string;
  salesTotal: number;
  cogsTotal: number;
  grossProfitTotal: number;
  discountTotal: number;
  returnsTotal: number;
  saleCount: number;
  marginPercent: number | null;
  rows: SalesReportRow[];
};

export type InventoryReportRow = {
  productId: string;
  productName: string;
  sku: string;
  location: LocationCode;
  openingQty: number;
  receivedQty: number;
  soldQty: number;
  adjustedQty: number;
  closingQty: number;
  minQty: number | null;
  status: StockStatus;
  avgCost: number;
  value: number;
};

export type InventoryReportData = {
  generatedAt: string;
  totalValue: number;
  lowCount: number;
  outCount: number;
  rows: InventoryReportRow[];
};

export type FinanceReportRow = {
  category: string;
  type: "IN" | "OUT";
  amount: number;
  count: number;
};

export type FinanceReportData = {
  generatedAt: string;
  cashIn: number;
  cashOut: number;
  netCash: number;
  payablesOutstanding: number;
  receivablesOutstanding: number;
  byCategory: FinanceReportRow[];
};
