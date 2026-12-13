import type {
  CartLine,
  Customer,
  PaymentMode,
  PaymentRail,
  PosProduct,
  PosSale,
  PosSettings,
  Shift,
  SyncSnapshot,
  UserSession,
} from "../data/types";
import type { CartLineView } from "./bindings/CartLineView";
import type { CustomerView } from "./bindings/CustomerView";
import type { LocalSettingsView } from "./bindings/LocalSettingsView";
import type { PosUserView } from "./bindings/PosUserView";
import type { ProductView } from "./bindings/ProductView";
import type { SalePaymentRequestView } from "./bindings/SalePaymentRequestView";
import type { SaleView } from "./bindings/SaleView";
import type { ShiftView } from "./bindings/ShiftView";
import type { SyncStatusView } from "./bindings/SyncStatusView";

export function mapUser(view: PosUserView): UserSession {
  return {
    id: view.id,
    username: view.username,
    name: view.name,
    role: view.role,
  };
}

export function mapProduct(view: ProductView): PosProduct {
  return {
    id: view.id,
    sku: view.sku,
    barcode: view.units.find((unit) => unit.barcode)?.barcode ?? view.sku,
    name: view.name,
    categoryId: view.categoryId,
    category: view.categoryName,
    baseUnit: view.baseUnit,
    stock: Number(view.stock),
    isActive: view.isActive,
    units: view.units.map((unit) => ({
      id: unit.id,
      name: unit.unitName,
      conversionQty: Number(unit.conversionQty),
      sellingPrice: Number(unit.sellingPrice),
      barcode: unit.barcode ?? null,
    })),
  };
}

export function mapCustomer(view: CustomerView): Customer {
  return {
    id: view.id,
    name: view.name,
    phone: view.phone ?? null,
    address: view.address ?? null,
    notes: view.notes ?? null,
    isActive: view.isActive,
    outstandingReceivable: Number(view.outstandingReceivable),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

export function mapShift(view: ShiftView): Shift {
  return {
    id: view.id,
    serverId: view.serverId ?? undefined,
    userId: view.userId,
    username: view.username,
    userName: view.userName,
    status: view.status,
    source: view.source,
    openingCash: Number(view.openingCash),
    expectedCash:
      view.expectedCash === null ? undefined : Number(view.expectedCash),
    actualCash: view.actualCash === null ? undefined : Number(view.actualCash),
    difference: view.difference === null ? undefined : Number(view.difference),
    openedAt: view.openedAt,
    closedAt: view.closedAt ?? undefined,
    syncState: view.syncState,
    pending: view.syncState === "PENDING",
  };
}

export function mapSaleLine(view: CartLineView): CartLine {
  return {
    id: view.id,
    productId: view.productId,
    name: view.productName,
    unitId: view.productUnitId,
    unitName: view.unitName,
    quantity: Number(view.qty),
    unitPrice: Number(view.unitPrice),
    discount: Number(view.discount),
    serverItemId: view.serverItemId ?? undefined,
  };
}

export function mapSale(view: SaleView): PosSale {
  return {
    id: view.clientOrderId,
    clientOrderId: view.clientOrderId,
    localNo: view.localNo,
    serverId: view.serverId ?? undefined,
    invoiceNo: view.invoiceNo,
    invoice: view.invoiceNo ?? view.localNo,
    time: view.createdAt || view.clientCreatedAt,
    cashier: view.userName,
    userId: view.userId,
    shiftId: view.shiftId,
    customerId: view.customerId ?? undefined,
    customer: view.customerName ?? undefined,
    items: view.items.map(mapSaleLine),
    subtotal: Number(view.subtotal),
    discount: Number(view.discount),
    total: Number(view.totalAmount),
    payments: view.payments.map((payment) => ({
      method: payment.method,
      amount: Number(payment.amount),
      reference: payment.reference ?? undefined,
    })),
    change: Number(view.change),
    status: view.status,
    settlement: view.settlement,
    source: view.source,
    syncState: view.syncState,
    pending: view.syncState === "PENDING",
    outstanding:
      view.outstanding === null ? undefined : Number(view.outstanding),
    flaggedForReview: view.source === "GRACE",
    refundedAmount: Number(view.refundedAmount),
    voidedAt: view.voidedAt ?? undefined,
    voidReason: view.voidReason ?? undefined,
    returns: view.returns,
    mirrorRefreshPending: view.mirrorRefreshPending,
    syncError:
      view.syncErrorCode === null && view.syncErrorMessage === null
        ? undefined
        : {
            code: view.syncErrorCode,
            message: view.syncErrorMessage,
          },
  };
}

export function mapSyncStatus(status: SyncStatusView): SyncSnapshot {
  return {
    connection: status.connection,
    lastSyncAt: status.lastSyncAt,
    pending: status.pending,
    accepted: status.accepted,
    duplicate: status.duplicate,
    flagged: status.flagged,
    rejected: status.rejected,
    quarantineCount: status.quarantineCount,
    quarantine: status.quarantine.map((item) => ({
      id: item.itemId,
      itemType: item.itemType,
      reason: item.reason,
    })),
    rejectedItems: status.rejectedItems.map((item) => ({
      id: item.itemId,
      code: item.code,
      message: item.message,
    })),
    queueWarning: status.queueWarning,
    queueBlocked: status.queueBlocked,
    deviceStatus: status.deviceStatus,
    serverTime: status.serverTime,
    offlineExpiresAt: status.offlineExpiresAt,
    graceUntil: status.graceUntil,
  };
}

export function mapSettings(view: LocalSettingsView): PosSettings {
  return {
    paperSize: view.paperSize,
    autoPrint: view.autoPrint,
    theme: view.theme,
    textScale: view.textScale,
  };
}

export function emptySyncStatus(
  connection: SyncSnapshot["connection"] = "LOCKED",
): SyncSnapshot {
  return {
    connection,
    lastSyncAt: null,
    pending: 0,
    accepted: 0,
    duplicate: 0,
    flagged: 0,
    rejected: 0,
    quarantineCount: 0,
    quarantine: [],
    rejectedItems: [],
    queueWarning: false,
    queueBlocked: false,
    deviceStatus: null,
    serverTime: null,
    offlineExpiresAt: null,
    graceUntil: null,
  };
}

export function moneyString(value: number): string {
  return String(Math.round(value));
}

export type PaymentPlan = {
  mode: PaymentMode;
  total: number;
  cashReceived: number;
  splitCash: number;
  splitMethod: PaymentRail;
  reference: string;
  debtCash: number;
};

/**
 * Maps UI payment modes to wire payments.
 *
 * `HUTANG` never sends a `DEBT` payment; it is either an empty payment list
 * (full debt) or one CASH payment below the total (partial debt).
 */
export function paymentPlanToWire(plan: PaymentPlan): SalePaymentRequestView[] {
  const total = moneyString(plan.total);
  const reference = plan.reference.trim();

  switch (plan.mode) {
    case "CASH":
      return [
        {
          method: "CASH",
          amount: total,
          cashReceived: moneyString(plan.cashReceived),
          paymentRef: null,
        },
      ];
    case "HUTANG":
      if (plan.debtCash <= 0) return [];
      return [
        {
          method: "CASH",
          amount: moneyString(plan.debtCash),
          cashReceived: moneyString(plan.debtCash),
          paymentRef: null,
        },
      ];
    case "CAMPURAN": {
      const remainder = plan.total - plan.splitCash;
      return [
        {
          method: "CASH",
          amount: moneyString(plan.splitCash),
          cashReceived: moneyString(plan.splitCash),
          paymentRef: null,
        },
        {
          method: plan.splitMethod,
          amount: moneyString(remainder),
          cashReceived: null,
          paymentRef: reference,
        },
      ];
    }
    default:
      return [
        {
          method: plan.mode,
          amount: total,
          cashReceived: null,
          paymentRef: reference,
        },
      ];
  }
}

export function isServerFirst(
  payments: SalePaymentRequestView[],
  discount: number,
): boolean {
  return discount > 0 || payments.some((payment) => payment.method !== "CASH");
}
