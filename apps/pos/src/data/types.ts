import type { ConnectionState } from "../lib/bindings/ConnectionState";
import type { DeviceStatus } from "../lib/bindings/DeviceStatus";
import type { PaperSize } from "../lib/bindings/PaperSize";
import type { PaymentMethod } from "../lib/bindings/PaymentMethod";
import type { PosStateView } from "../lib/bindings/PosStateView";
import type { Role } from "../lib/bindings/Role";
import type { SaleReturnSummary } from "../lib/bindings/SaleReturnSummary";
import type { SaleSettlement } from "../lib/bindings/SaleSettlement";
import type { SaleSource } from "../lib/bindings/SaleSource";
import type { SaleStatus } from "../lib/bindings/SaleStatus";
import type { ShiftSource } from "../lib/bindings/ShiftSource";
import type { ShiftStatus } from "../lib/bindings/ShiftStatus";
import type { SyncState } from "../lib/bindings/SyncState";
import type { TextScale } from "../lib/bindings/TextScale";
import type { Theme } from "../lib/bindings/Theme";

export type {
  DeviceStatus,
  PaperSize,
  PaymentMethod,
  PosStateView,
  Role,
  SaleSettlement,
  SaleSource,
  SaleStatus,
  ShiftSource,
  ShiftStatus,
  SyncState,
  TextScale,
  Theme,
};

export type PosConnection = ConnectionState;

export type PosScreen =
  | "ENROLLMENT"
  | "LOCK"
  | "OPEN_SHIFT"
  | "SELL"
  | "PAYMENT"
  | "RECEIPT"
  | "HISTORY"
  | "CLOSE_SHIFT"
  | "SYNC"
  | "SETTINGS"
  | "HARD_LOCK";

export type PosDevice = {
  name: string | null;
  status: DeviceStatus | null;
};

export type UserSession = {
  id: string;
  username: string;
  name: string;
  role: Role;
};

export type PaymentRail = PaymentMethod;

/** UI payment modes; `HUTANG` is a DEBT settlement, never a wire payment. */
export type PaymentMode = PaymentRail | "HUTANG" | "CAMPURAN";

export type PosProductUnit = {
  id: string;
  name: string;
  conversionQty: number;
  sellingPrice: number;
  barcode: string | null;
};

export type PosProduct = {
  id: string;
  sku: string;
  barcode: string;
  name: string;
  categoryId: string;
  category: string;
  baseUnit: string;
  stock: number;
  isActive: boolean;
  units: PosProductUnit[];
};

export type Customer = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  notes: string | null;
  isActive: boolean;
  outstandingReceivable: number;
  createdAt: string;
  updatedAt: string;
};

export type CartLine = {
  id: string;
  productId: string;
  name: string;
  unitId: string;
  unitName: string;
  quantity: number;
  unitPrice: number;
  discount: number;
  /** Server `SaleItem.id` once the sale mirror has been refreshed. */
  serverItemId?: string;
};

export type CartTotals = {
  subtotal: number;
  discount: number;
  total: number;
  itemCount: number;
};

export type Payment = {
  method: PaymentRail;
  amount: number;
  reference?: string;
};

export type PosSale = {
  id: string;
  clientOrderId: string;
  localNo: string;
  serverId?: string;
  invoiceNo: string | null;
  invoice: string;
  time: string;
  cashier: string;
  userId: string;
  shiftId: string;
  customerId?: string;
  customer?: string;
  items: CartLine[];
  subtotal: number;
  discount: number;
  total: number;
  payments: Payment[];
  change: number;
  status: SaleStatus;
  settlement: SaleSettlement;
  source: SaleSource;
  syncState: SyncState;
  pending: boolean;
  outstanding?: number;
  flaggedForReview?: boolean;
  refundedAmount: number;
  voidedAt?: string;
  voidReason?: string;
  returns: SaleReturnSummary[];
  mirrorRefreshPending: boolean;
  syncError?: { code: string | null; message: string | null };
};

export type Shift = {
  id: string;
  serverId?: string;
  userId: string;
  username: string;
  userName: string;
  status: ShiftStatus;
  source: ShiftSource;
  openingCash: number;
  expectedCash?: number;
  actualCash?: number;
  difference?: number;
  openedAt: string;
  closedAt?: string;
  syncState: SyncState;
  pending: boolean;
};

export type HeldCart = {
  id: string;
  label: string;
  lines: CartLine[];
  createdAt: string;
};

export type QuarantineEntry = {
  id: string;
  itemType: string;
  reason: string;
};

export type RejectedEntry = {
  id: string;
  code: string | null;
  message: string | null;
};

export type SyncSnapshot = {
  connection: PosConnection;
  lastSyncAt: string | null;
  pending: number;
  accepted: number;
  duplicate: number;
  flagged: number;
  rejected: number;
  quarantineCount: number;
  quarantine: QuarantineEntry[];
  rejectedItems: RejectedEntry[];
  queueWarning: boolean;
  queueBlocked: boolean;
  deviceStatus: DeviceStatus | null;
  serverTime: string | null;
  offlineExpiresAt: string | null;
  graceUntil: string | null;
};

export type PosSettings = {
  paperSize: PaperSize;
  autoPrint: boolean;
  theme: Theme;
  textScale: TextScale;
};
