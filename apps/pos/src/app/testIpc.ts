import type { AppBootstrap } from "../lib/bindings/AppBootstrap";
import type { AuthSessionView } from "../lib/bindings/AuthSessionView";
import type { CustomerView } from "../lib/bindings/CustomerView";
import type { LocalSettingsView } from "../lib/bindings/LocalSettingsView";
import type { PinLockoutView } from "../lib/bindings/PinLockoutView";
import type { PosUserView } from "../lib/bindings/PosUserView";
import type { ProductView } from "../lib/bindings/ProductView";
import type { SaleView } from "../lib/bindings/SaleView";
import type { ShiftView } from "../lib/bindings/ShiftView";
import type { SyncStatusView } from "../lib/bindings/SyncStatusView";
import {
  type IpcCommandArgs,
  type IpcCommandName,
  type IpcCommandResults,
  IpcError,
  type PosEventName,
  type PosEventPayloads,
  type PosIpc,
  type Unlisten,
} from "../lib/ipc";

export type FakeIpcHandler = (args: unknown) => unknown | Promise<unknown>;

export type FakeIpc = PosIpc & {
  calls: Array<{ command: IpcCommandName; args: unknown }>;
  setHandler: (command: IpcCommandName, handler: FakeIpcHandler) => void;
  failListen: (event: PosEventName) => void;
  emit: <K extends PosEventName>(
    event: K,
    payload: PosEventPayloads[K],
  ) => void;
};

export function testAuth(
  overrides: Partial<AuthSessionView> = {},
): AuthSessionView {
  return {
    unlocked: false,
    userId: null,
    deviceId: "device-1",
    deviceStatus: "ACTIVE",
    accessExpiresAt: null,
    refreshExpiresAt: null,
    offlineExpiresAt: null,
    graceUntil: null,
    serverTime: null,
    hasAccess: false,
    hasRefresh: false,
    hasOffline: false,
    ...overrides,
  };
}

export function testPinLockout(
  overrides: Partial<PinLockoutView> = {},
): PinLockoutView {
  return {
    failedAttempts: 0,
    attemptsRemaining: 10,
    lockedUntil: null,
    supportRequired: false,
    ...overrides,
  };
}

export function testSyncStatus(
  overrides: Partial<SyncStatusView> = {},
): SyncStatusView {
  return {
    connection: "ONLINE",
    lastSyncAt: "2026-12-11T10:00:00.000Z",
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
    deviceStatus: "ACTIVE",
    serverTime: "2026-12-11T10:00:00.000Z",
    offlineExpiresAt: null,
    graceUntil: null,
    ...overrides,
  };
}

export function testBootstrap(
  overrides: Partial<AppBootstrap> = {},
): AppBootstrap {
  return {
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    enrollmentResetAvailable: false,
    enrollmentReconcileRequired: false,
    session: null,
    auth: testAuth(),
    users: [],
    connection: "LOCKED",
    sync: testSyncStatus({ connection: "LOCKED" }),
    supportPhone: null,
    supportQr: null,
    pinLockout: testPinLockout(),
    state: {
      connection: "LOCKED",
      posState: "LOCK",
      reason: null,
    },
    ...overrides,
  };
}

export function testUser(overrides: Partial<PosUserView> = {}): PosUserView {
  return {
    id: "user-1",
    username: "dewi.lestari",
    name: "Dewi Lestari",
    role: "CASHIER",
    ...overrides,
  };
}

export function testShift(overrides: Partial<ShiftView> = {}): ShiftView {
  return {
    id: "shift-1",
    serverId: "server-shift-1",
    userId: "user-1",
    username: "dewi.lestari",
    userName: "Dewi Lestari",
    status: "OPEN",
    source: "ONLINE",
    openingCash: "100000",
    expectedCash: "100000",
    actualCash: null,
    difference: null,
    openedAt: "2026-12-11T08:00:00.000Z",
    closedAt: null,
    syncState: "SYNCED",
    ...overrides,
  };
}

export function testSaleView(overrides: Partial<SaleView> = {}): SaleView {
  return {
    clientOrderId: "018f5a2e-0000-7000-8000-000000000001",
    localNo: "POS-7",
    serverId: "server-sale-1",
    invoiceNo: "INV/2026/12/00001",
    shiftId: "shift-1",
    userId: "user-1",
    username: "dewi.lestari",
    userName: "Dewi Lestari",
    customerId: null,
    customerName: null,
    settlement: "CASH",
    source: "ONLINE",
    status: "COMPLETED",
    subtotal: "20000",
    discount: "0",
    totalAmount: "20000",
    refundedAmount: "0",
    voidedAt: null,
    voidReason: null,
    returns: [],
    mirrorRefreshPending: false,
    change: "0",
    outstanding: null,
    syncState: "SYNCED",
    syncErrorCode: null,
    syncErrorMessage: null,
    clientCreatedAt: "2026-12-11T10:00:00.000Z",
    createdAt: "2026-12-11T10:00:00.000Z",
    serverReceivedAt: "2026-12-11T10:00:00.000Z",
    items: [
      {
        id: "item-1",
        productId: "product-1",
        productUnitId: "unit-1",
        sku: "SKU-1",
        productName: "Beras",
        unitName: "Karung",
        qty: "1",
        qtyBase: "1",
        unitPrice: "20000",
        discount: "0",
        subtotal: "20000",
        serverItemId: "server-item-1",
      },
    ],
    payments: [
      {
        method: "CASH",
        amount: "20000",
        cashReceived: "20000",
        change: "0",
        reference: null,
        paidAt: "2026-12-11T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

export function testProduct(overrides: Partial<ProductView> = {}): ProductView {
  return {
    id: "product-1",
    sku: "SKU-1",
    name: "Beras",
    categoryId: "category-1",
    categoryName: "Sembako",
    baseUnit: "kg",
    stock: "10",
    isActive: true,
    units: [
      {
        id: "unit-1",
        unitName: "Karung",
        conversionQty: "1",
        sellingPrice: "20000",
        barcode: "899000000001",
      },
    ],
    ...overrides,
  };
}

export function testCustomer(
  overrides: Partial<CustomerView> = {},
): CustomerView {
  return {
    id: "customer-1",
    name: "Warung Bu Sari",
    phone: "0811000111",
    address: null,
    notes: null,
    isActive: true,
    outstandingReceivable: "0",
    createdAt: "2026-12-11T09:00:00.000Z",
    updatedAt: "2026-12-11T09:00:00.000Z",
    ...overrides,
  };
}

export const testSettings = (
  overrides: Partial<LocalSettingsView> = {},
): LocalSettingsView => ({
  paperSize: "MM80",
  autoPrint: false,
  theme: "SYSTEM",
  textScale: "NORMAL",
  ...overrides,
});

export function createFakeIpc(): FakeIpc {
  const calls: FakeIpc["calls"] = [];
  const handlers = new Map<IpcCommandName, FakeIpcHandler>();
  const listenFailures = new Set<PosEventName>();
  const listeners = new Map<PosEventName, Set<(payload: unknown) => void>>();

  const defaults: Partial<Record<IpcCommandName, FakeIpcHandler>> = {
    bootstrap: () => testBootstrap(),
    products: () => [],
    customers: () => [],
    sales: () => ({ items: [], total: 0 }),
    current_shift: () => null,
    sync_status: () => testSyncStatus(),
    sync_now: () => testSyncStatus(),
    retry_quarantine: () => testSyncStatus(),
    local_settings: () => testSettings(),
    update_settings: () => testSettings(),
    create_sale_return: () => ({
      sale: testSaleView(),
      warning: null,
    }),
    pending_return: () => null,
    refresh_sale: () => testSaleView(),
    discard_pending_return: () => ({
      applied: false,
      sale: testSaleView(),
    }),
    void_sale: () => ({
      sale: testSaleView({ status: "VOIDED" }),
      warning: null,
    }),
    lock: () => undefined,
    logout: () => undefined,
    change_pin: () => undefined,
    pos_users: () => [],
    reset_local_enrollment: () => "/tmp/enrollment-quarantine",
  };

  return {
    calls,

    setHandler(command, handler) {
      handlers.set(command, handler);
    },

    failListen(event) {
      listenFailures.add(event);
    },

    async invoke<K extends IpcCommandName>(
      command: K,
      args?: IpcCommandArgs[K],
    ): Promise<IpcCommandResults[K]> {
      calls.push({ command, args });
      const handler = handlers.get(command) ?? defaults[command];
      if (!handler) {
        throw new IpcError(
          "TEST_NOT_CONFIGURED",
          `the fake IPC has no handler for ${command}`,
        );
      }
      return (await handler(args)) as IpcCommandResults[K];
    },

    async listen<K extends PosEventName>(
      event: K,
      handler: (payload: PosEventPayloads[K]) => void,
    ): Promise<Unlisten> {
      if (listenFailures.delete(event)) {
        throw new IpcError(
          "IPC_LISTEN_FAILED",
          `the fake IPC cannot listen to ${event}`,
        );
      }
      const set = listeners.get(event) ?? new Set<(payload: unknown) => void>();
      set.add(handler as (payload: unknown) => void);
      listeners.set(event, set);
      return () => {
        set.delete(handler as (payload: unknown) => void);
      };
    },

    emit<K extends PosEventName>(event: K, payload: PosEventPayloads[K]) {
      for (const handler of listeners.get(event) ?? []) {
        handler(payload);
      }
    },
  };
}
