import { batch, createMemo, createSignal } from "solid-js";

import type {
  CartLine,
  HeldCart,
  PaymentMode,
  PosDevice,
  PosProduct,
  PosSale,
  PosScreen,
  PosSettings,
  Shift,
  SyncSnapshot,
  UserSession,
} from "../data/types";
import type { AppBootstrap } from "../lib/bindings/AppBootstrap";
import type { AuthEvent } from "../lib/bindings/AuthEvent";
import type { AuthOutcome } from "../lib/bindings/AuthOutcome";
import type { CatalogEvent } from "../lib/bindings/CatalogEvent";
import type { CatalogSyncOutcome } from "../lib/bindings/CatalogSyncOutcome";
import type { CustomerInputView } from "../lib/bindings/CustomerInputView";
import type { DiscardPendingReturnView } from "../lib/bindings/DiscardPendingReturnView";
import type { EnrollmentView } from "../lib/bindings/EnrollmentView";
import type { LocalSettingsUpdateView } from "../lib/bindings/LocalSettingsUpdateView";
import type { PendingReturnView } from "../lib/bindings/PendingReturnView";
import type { PosStateView } from "../lib/bindings/PosStateView";
import type { PosUserView } from "../lib/bindings/PosUserView";
import type { ReceiptPrintView } from "../lib/bindings/ReceiptPrintView";
import type { SaleEvent } from "../lib/bindings/SaleEvent";
import type { SaleItemRequestView } from "../lib/bindings/SaleItemRequestView";
import type { SaleMutationOutcome } from "../lib/bindings/SaleMutationOutcome";
import type { SaleOutcome } from "../lib/bindings/SaleOutcome";
import type { SalePaymentRequestView } from "../lib/bindings/SalePaymentRequestView";
import type { SaleRequestView } from "../lib/bindings/SaleRequestView";
import type { SaleReturnRequestView } from "../lib/bindings/SaleReturnRequestView";
import type { SalesFilterView } from "../lib/bindings/SalesFilterView";
import type { SaleView } from "../lib/bindings/SaleView";
import type { ShiftView } from "../lib/bindings/ShiftView";
import type { SyncStatusView } from "../lib/bindings/SyncStatusView";
import type { UnlockOutcome } from "../lib/bindings/UnlockOutcome";
import { createTauriIpc, IpcError, type PosIpc, toIpcError } from "../lib/ipc";
import {
  emptySyncStatus,
  isServerFirst,
  mapCustomer,
  mapProduct,
  mapSale,
  mapSettings,
  mapShift,
  mapSyncStatus,
  mapUser,
  moneyString,
  paymentPlanToWire,
} from "../lib/ipcMap";
import { cartTotals, paymentMethodsFor } from "../lib/posCalc";

export const PENDING_ORDER_STORAGE_KEY = "pos.pendingClientOrderId";
const PENDING_ORDER_TOMBSTONE = "tombstone";

export const pendingOrderStorageKey = (userId: string, shiftId: string) =>
  `${PENDING_ORDER_STORAGE_KEY}.${userId}.${shiftId}`;

const IDLE_LOCK_MINUTES = 5;

const DEFAULT_SETTINGS: PosSettings = {
  paperSize: "MM80",
  autoPrint: false,
  theme: "SYSTEM",
  textScale: "NORMAL",
};

type CatalogInfo = {
  products: number;
  customers: number;
  syncedAt: string | null;
  applied: boolean;
  warnings: string[];
};

type PendingOrder = {
  clientOrderId: string;
  fingerprint: string;
  userId: string;
  shiftId: string;
};

const cloneLines = (lines: CartLine[]): CartLine[] =>
  lines.map((line) => ({ ...line }));

const storage = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

const memoryPendingOrders = new Map<string, PendingOrder>();
const memoryOnlyOrderKeys = new Set<string>();
const clearedOrderKeys = new Set<string>();

const readPendingOrder = (key: string): PendingOrder | null => {
  const memory = memoryPendingOrders.get(key) ?? null;
  if (memoryOnlyOrderKeys.has(key)) return memory;

  const store = storage();
  if (clearedOrderKeys.has(key)) {
    if (store) {
      try {
        store.removeItem(key);
        clearedOrderKeys.delete(key);
      } catch {
        // Keep the in-memory tombstone when storage refuses the removal.
      }
    }
    return null;
  }

  if (!store) return memory;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    if (raw === PENDING_ORDER_TOMBSTONE) {
      try {
        store.removeItem(key);
      } catch {
        clearedOrderKeys.add(key);
      }
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<PendingOrder>;
    if (
      typeof parsed.clientOrderId !== "string" ||
      typeof parsed.fingerprint !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.shiftId !== "string"
    ) {
      return null;
    }
    return {
      clientOrderId: parsed.clientOrderId,
      fingerprint: parsed.fingerprint,
      userId: parsed.userId,
      shiftId: parsed.shiftId,
    };
  } catch {
    return memory;
  }
};

const writePendingOrder = (key: string, order: PendingOrder) => {
  memoryPendingOrders.set(key, order);
  clearedOrderKeys.delete(key);
  const store = storage();
  if (!store) {
    memoryOnlyOrderKeys.add(key);
    return;
  }
  try {
    store.setItem(key, JSON.stringify(order));
    memoryOnlyOrderKeys.delete(key);
  } catch {
    memoryOnlyOrderKeys.add(key);
  }
};

const clearPendingOrder = (key: string) => {
  memoryPendingOrders.delete(key);
  memoryOnlyOrderKeys.delete(key);
  clearedOrderKeys.add(key);
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(key);
    clearedOrderKeys.delete(key);
  } catch {
    try {
      store.setItem(key, PENDING_ORDER_TOMBSTONE);
    } catch {
      // Both storage operations failed; the in-memory tombstone is the last
      // resort for this process.
    }
  }
};

const clearPendingOrderIfOwned = (key: string, clientOrderId: string) => {
  const pending = readPendingOrder(key);
  if (pending?.clientOrderId === clientOrderId) {
    clearPendingOrder(key);
  }
};

const newClientOrderId = (): string => crypto.randomUUID();

const requestFingerprint = (
  request: SaleRequestView,
  discount: number,
  userId: string,
  shiftId: string,
): string =>
  JSON.stringify({
    userId,
    shiftId,
    customerId: request.customerId,
    items: request.items,
    payments: request.payments,
    discount,
  });

const blocksSession = (state: PosStateView): boolean =>
  state === "BOOT" ||
  state === "ENROLLMENT" ||
  state === "PENDING" ||
  state === "LOCK" ||
  state === "AUTH_REQUIRED" ||
  state === "HARD_LOCK" ||
  state === "BLOCKED";

const clearsSaleState = (state: PosStateView): boolean => state !== "LOCK";

const screenFromState = (
  state: PosStateView,
  hasSession: boolean,
  shiftOpen: boolean,
): PosScreen => {
  switch (state) {
    case "BOOT":
      return "LOCK";
    case "ENROLLMENT":
    case "PENDING":
      return "ENROLLMENT";
    case "BLOCKED":
    case "AUTH_REQUIRED":
    case "HARD_LOCK":
      return "HARD_LOCK";
    case "LOCK":
      return "LOCK";
    case "ONLINE":
    case "ONLINE_SYNCING":
    case "OFFLINE":
    case "GRACE":
      if (!hasSession) return "LOCK";
      return shiftOpen ? "SELL" : "OPEN_SHIFT";
  }
};

const unlockMessage = (outcome: UnlockOutcome): string => {
  if (outcome.supportRequired) {
    return "Batas PIN tercapai. Hubungi admin untuk membuka perangkat.";
  }
  if (outcome.lockedUntil) {
    const remaining = Date.parse(outcome.lockedUntil) - Date.now();
    const minutes = Math.max(1, Math.ceil(remaining / 60_000));
    return `Terlalu banyak percobaan. Coba lagi dalam ${minutes} menit.`;
  }
  if (outcome.attemptsRemaining <= 2) {
    return `PIN salah. Sisa ${outcome.attemptsRemaining} percobaan.`;
  }
  return "PIN salah";
};

const saleToRequestItem = (line: CartLine): SaleItemRequestView => ({
  productId: line.productId,
  productUnitId: line.unitId,
  qty: String(line.quantity),
  unitPrice: moneyString(line.unitPrice),
  discount: line.discount > 0 ? moneyString(line.discount) : null,
});

export type CreatePosStoreOptions = {
  ipc?: PosIpc;
};

export function createPosStore(options: CreatePosStoreOptions = {}) {
  const ipc = options.ipc ?? createTauriIpc();

  const [screen, setScreen] = createSignal<PosScreen>("LOCK");
  const [busy, setBusy] = createSignal(false);
  const [device, setDevice] = createSignal<PosDevice>({
    name: null,
    status: null,
  });
  const [connection, setConnectionSignal] =
    createSignal<SyncSnapshot["connection"]>("LOCKED");
  const [posState, setPosState] = createSignal<PosStateView>("BOOT");
  const [enrollmentResetAvailable, setEnrollmentResetAvailable] =
    createSignal(false);
  const [enrollmentReconcileRequired, setEnrollmentReconcileRequired] =
    createSignal(false);
  const [stateReason, setStateReason] = createSignal<string | null>(null);
  const [authUnlocked, setAuthUnlocked] = createSignal(false);
  const [session, setSession] = createSignal<UserSession | null>(null);
  const [users, setUsers] = createSignal<UserSession[]>([]);
  const [selectedUser, setSelectedUser] = createSignal<UserSession | null>(
    null,
  );
  const [pinError, setPinError] = createSignal<string | null>(null);
  const [pinAttempts, setPinAttempts] = createSignal(0);
  const [pinAttemptsRemaining, setPinAttemptsRemaining] = createSignal(0);
  const [pinLockedUntil, setPinLockedUntil] = createSignal<number | null>(null);
  const [pinSupportRequired, setPinSupportRequired] = createSignal(false);
  const [lastActivityAt, setLastActivityAt] = createSignal(Date.now());
  const [shift, setShift] = createSignal<Shift | null>(null);
  const [cart, setCart] = createSignal<CartLine[]>([]);
  const [heldCarts, setHeldCarts] = createSignal<HeldCart[]>([]);
  const [sales, setSales] = createSignal<PosSale[]>([]);
  const [salesTotal, setSalesTotal] = createSignal(0);
  const [products, setProducts] = createSignal<PosProduct[]>([]);
  const [customers, setCustomers] = createSignal<
    ReturnType<typeof mapCustomer>[]
  >([]);
  const [selectedCustomerId, setSelectedCustomerId] = createSignal<
    string | null
  >(null);
  const [paymentMethod, setPaymentMethodSignal] =
    createSignal<PaymentMode | null>(null);
  const [cashReceived, setCashReceivedSignal] = createSignal(0);
  const [splitCash, setSplitCashSignal] = createSignal(0);
  const [splitMethod, setSplitMethodSignal] = createSignal<
    "QRIS" | "DEBIT" | "TRANSFER"
  >("QRIS");
  const [paymentReference, setPaymentReferenceSignal] = createSignal("");
  const [receipt, setReceipt] = createSignal<PosSale | null>(null);
  const [receiptPrint, setReceiptPrint] = createSignal<ReceiptPrintView | null>(
    null,
  );
  const [queue, setQueue] = createSignal<SyncSnapshot>(emptySyncStatus());
  const [settings, setSettings] = createSignal<PosSettings>({
    ...DEFAULT_SETTINGS,
  });
  const [catalogInfo, setCatalogInfo] = createSignal<CatalogInfo>({
    products: 0,
    customers: 0,
    syncedAt: null,
    applied: false,
    warnings: [],
  });
  const [supportPhone, setSupportPhone] = createSignal<string | null>(null);
  const [supportQr, setSupportQr] = createSignal<string | null>(null);
  const [pendingOrder, setPendingOrder] = createSignal<PendingOrder | null>(
    null,
  );
  const [error, setError] = createSignal<string | null>(null);
  const [errorCode, setErrorCode] = createSignal<string | null>(null);

  let lineSequence = 1;
  let heldSequence = 1;
  let sessionEpoch = 0;
  let pendingSelectionId: string | null = null;
  let lockTransition = false;
  let startPromise: Promise<() => void> | null = null;
  let unlisteners: Array<() => void> = [];

  const currentPendingKey = (): string | null => {
    const user = session();
    const currentShift = shift();
    return user && currentShift
      ? pendingOrderStorageKey(user.id, currentShift.id)
      : null;
  };

  const syncPendingOrderState = () => {
    const key = currentPendingKey();
    setPendingOrder(key ? readPendingOrder(key) : null);
  };

  const clearSaleScopedState = () => {
    setCart([]);
    setReceipt(null);
    setReceiptPrint(null);
    clearTransientPayment();
  };

  const fail = (cause: unknown, pin = false): IpcError => {
    const ipcError = toIpcError(cause);
    setErrorCode(ipcError.code);
    if (pin) {
      setPinError(ipcError.message);
    } else {
      setError(ipcError.message);
    }
    return ipcError;
  };

  const clearError = () => {
    setError(null);
    setErrorCode(null);
  };

  /// Clears the surfaced unresolved server-first order after the cashier
  /// confirms it should be abandoned. `pendingOrder` is the conflict surface;
  /// the payment screen owns the confirmation control.
  const discardPendingOrder = () => {
    const key = currentPendingKey();
    if (key) clearPendingOrder(key);
    setPendingOrder(null);
  };

  const noteActivity = () => setLastActivityAt(Date.now());

  const applySyncStatus = (status: SyncStatusView, syncDevice = true) => {
    const mapped = mapSyncStatus(status);
    setQueue(mapped);
    setConnectionSignal(mapped.connection);
    if (syncDevice && mapped.deviceStatus) {
      setDevice((current) => ({ ...current, status: mapped.deviceStatus }));
    }
  };

  const applyBootstrap = (bootstrap: AppBootstrap) => {
    const mappedUsers = bootstrap.users.map(mapUser);
    const blocked = blocksSession(bootstrap.state.posState);
    const sessionUser =
      !blocked && bootstrap.session ? mapUser(bootstrap.session.user) : null;
    const mappedShift =
      !blocked && bootstrap.session?.shift
        ? mapShift(bootstrap.session.shift)
        : null;
    const shiftOpen = mappedShift?.status === "OPEN";

    if (blocked) sessionEpoch += 1;
    if (
      bootstrap.state.posState === "AUTH_REQUIRED" ||
      bootstrap.state.posState === "BLOCKED" ||
      bootstrap.state.posState === "HARD_LOCK"
    ) {
      lockTransition = false;
    }

    batch(() => {
      setDevice({
        name: bootstrap.deviceName,
        status: bootstrap.deviceStatus,
      });
      setAuthUnlocked(bootstrap.auth.unlocked);
      setSession(sessionUser);
      setSelectedUser(sessionUser);
      setUsers(mappedUsers);
      setShift(mappedShift);
      setPosState(bootstrap.state.posState);
      setEnrollmentResetAvailable(bootstrap.enrollmentResetAvailable);
      setEnrollmentReconcileRequired(bootstrap.enrollmentReconcileRequired);
      setStateReason(bootstrap.state.reason);
      setSupportPhone(bootstrap.supportPhone);
      setSupportQr(bootstrap.supportQr);
      setPinAttempts(bootstrap.pinLockout.failedAttempts);
      setPinAttemptsRemaining(bootstrap.pinLockout.attemptsRemaining);
      setPinLockedUntil(
        bootstrap.pinLockout.lockedUntil
          ? Date.parse(bootstrap.pinLockout.lockedUntil)
          : null,
      );
      setPinSupportRequired(bootstrap.pinLockout.supportRequired);
      if (bootstrap.auth.unlocked || !blocksSession(bootstrap.state.posState)) {
        applySyncStatus(bootstrap.sync, false);
      }
      setConnectionSignal(bootstrap.connection);
      if (blocked && clearsSaleState(bootstrap.state.posState)) {
        clearSaleScopedState();
      }
      setScreen(
        screenFromState(
          bootstrap.state.posState,
          sessionUser !== null,
          shiftOpen,
        ),
      );
    });

    syncPendingOrderState();
    return mappedUsers;
  };

  const loadProductsInternal = async (query?: string) => {
    const views = await ipc.invoke("products", {
      query: query ?? undefined,
      limit: 200,
      offset: 0,
    });
    const mapped = views.map(mapProduct);
    setProducts(mapped);
    return mapped;
  };

  const loadCustomersInternal = async (query?: string) => {
    const views = await ipc.invoke("customers", {
      query: query ?? undefined,
      limit: 200,
      offset: 0,
    });
    setCustomers(views.map(mapCustomer));
    return views;
  };

  const loadSettingsInternal = async () => {
    const view = await ipc.invoke("local_settings");
    setSettings(mapSettings(view));
    return view;
  };

  const loadSalesInternal = async (filter?: SalesFilterView) => {
    const page = await ipc.invoke("sales", {
      filter: filter ?? {
        search: null,
        from: null,
        to: null,
        limit: 50,
        offset: 0,
      },
    });
    setSales(page.items.map(mapSale));
    setSalesTotal(page.total);
    return page;
  };

  const selectUserInternal = async (id: string) => {
    if (id === session()?.id) return session();
    lockTransition = false;
    const previousSessionId = session()?.id ?? null;
    const epoch = sessionEpoch;
    pendingSelectionId = id;
    let view: PosUserView;
    let current: ShiftView | null;
    try {
      view = await ipc.invoke("select_user", { id });
      current = await ipc.invoke("current_shift");
    } finally {
      if (pendingSelectionId === id) pendingSelectionId = null;
    }
    const currentUserId = session()?.id ?? null;
    if (
      epoch !== sessionEpoch ||
      (currentUserId !== view.id && currentUserId !== previousSessionId)
    ) {
      return null;
    }
    const user = mapUser(view);
    const mapped = current ? mapShift(current) : null;
    if (previousSessionId !== user.id) {
      sessionEpoch += 1;
      clearSaleScopedState();
    }
    batch(() => {
      setSelectedUser(user);
      setSession(user);
      setShift(mapped);
      setError(null);
      setErrorCode(null);
      setScreen(mapped?.status === "OPEN" ? "SELL" : "OPEN_SHIFT");
    });
    syncPendingOrderState();
    return user;
  };

  const refresh = async (): Promise<AppBootstrap | null> => {
    try {
      const epoch = sessionEpoch;
      const bootstrap = await ipc.invoke("bootstrap");
      if (epoch !== sessionEpoch) return null;
      const mappedUsers = applyBootstrap(bootstrap);
      if (bootstrap.auth.unlocked && !blocksSession(bootstrap.state.posState)) {
        await loadSettingsInternal();
        await loadProductsInternal();
        await loadCustomersInternal();
        await loadSalesInternal();

        const views = await ipc.invoke("pos_users");
        const mapped = views.map(mapUser);
        const available = mapped.length > 0 ? mapped : mappedUsers;
        if (available.length > 0) setUsers(available);
        if (!bootstrap.session && available.length === 1) {
          await selectUserInternal(available[0]!.id);
        }
      }
      clearError();
      return bootstrap;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const applyStateEvent = (event: {
    connection: SyncSnapshot["connection"];
    posState: PosStateView;
    reason: string | null;
  }) => {
    const previousConnection = connection();
    const blocked = blocksSession(event.posState);
    if (blocked) sessionEpoch += 1;
    if (
      event.posState === "AUTH_REQUIRED" ||
      event.posState === "BLOCKED" ||
      event.posState === "HARD_LOCK"
    ) {
      lockTransition = false;
    }

    batch(() => {
      setConnectionSignal(event.connection);
      setPosState(event.posState);
      setStateReason(event.reason);

      if (blocked) {
        setSession(null);
        setShift(null);
        setSelectedUser(null);
        if (clearsSaleState(event.posState)) {
          clearSaleScopedState();
        }
      }

      if (event.posState === "HARD_LOCK" || event.posState === "BLOCKED") {
        setScreen("HARD_LOCK");
        return;
      }
      if (event.posState === "ENROLLMENT" || event.posState === "PENDING") {
        setScreen("ENROLLMENT");
        return;
      }
      if (event.posState === "AUTH_REQUIRED") {
        setScreen("HARD_LOCK");
        return;
      }
      if (event.posState === "LOCK") {
        setScreen("LOCK");
        return;
      }
      if (previousConnection === "LOCKED") {
        const user = session();
        setScreen(
          user ? (shift()?.status === "OPEN" ? "SELL" : "OPEN_SHIFT") : "LOCK",
        );
      }
    });
    syncPendingOrderState();
  };

  const applyAuthEvent = (event: AuthEvent) => {
    const blocked = blocksSession(posState());
    const incoming = event.session ? mapUser(event.session.user) : null;
    const user = blocked ? null : incoming;
    const mappedShift =
      !blocked && event.session?.shift ? mapShift(event.session.shift) : null;
    const previousUserId = session()?.id ?? null;
    const userChanged = previousUserId !== (user?.id ?? null);
    const internalSelection =
      incoming?.id != null && incoming.id === pendingSelectionId;

    if (userChanged && !internalSelection && !lockTransition) {
      sessionEpoch += 1;
    }

    batch(() => {
      setAuthUnlocked(event.auth.unlocked);
      setSession(user);
      setSelectedUser(user);
      setShift(mappedShift);

      if (blocked) {
        if (clearsSaleState(posState()) && !lockTransition) {
          clearSaleScopedState();
        }
        setScreen(screenFromState(posState(), false, false));
        return;
      }

      if (userChanged && !lockTransition) {
        clearSaleScopedState();
      }

      if (user) {
        if (screen() === "LOCK") {
          setScreen(mappedShift?.status === "OPEN" ? "SELL" : "OPEN_SHIFT");
        }
      } else if (
        !lockTransition &&
        screen() !== "LOCK" &&
        screen() !== "ENROLLMENT" &&
        screen() !== "HARD_LOCK"
      ) {
        clearSaleScopedState();
        setScreen("LOCK");
      }
    });
    syncPendingOrderState();
  };

  const applySaleEvent = (event: SaleEvent) => {
    const sale = mapSale(event.sale);
    batch(() => {
      setSales((current) => [
        sale,
        ...current.filter((item) => item.clientOrderId !== sale.clientOrderId),
      ]);
      if (receipt()?.clientOrderId === sale.clientOrderId) {
        setReceipt(sale);
      }
    });
  };

  const applyCatalogEvent = (event: CatalogEvent) => {
    setCatalogInfo({
      products: event.products,
      customers: event.customers,
      syncedAt: event.syncedAt,
      applied: event.applied,
      warnings: [...event.warnings],
    });
  };

  const start = (): Promise<() => void> => {
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const subscriptions = [
        ipc.listen("state", applyStateEvent),
        ipc.listen("auth", applyAuthEvent),
        ipc.listen("catalog", applyCatalogEvent),
        ipc.listen("sale", applySaleEvent),
        ipc.listen("sync", (event) => {
          if (lockTransition) return;
          if (
            !authUnlocked() &&
            (blocksSession(posState()) || event.status.connection === "LOCKED")
          ) {
            return;
          }
          applySyncStatus(event.status);
        }),
      ];

      for (const subscription of subscriptions) {
        try {
          unlisteners.push(await subscription);
        } catch (cause) {
          fail(cause);
        }
      }

      await refresh();

      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        startPromise = null;
        for (const unlisten of unlisteners) unlisten();
        unlisteners = [];
      };
    })();

    return startPromise;
  };

  const enroll = async (input: {
    adminUsername: string;
    adminPassword: string;
    deviceName: string;
    pin: string;
  }): Promise<EnrollmentView | null> => {
    try {
      const outcome = await ipc.invoke("enroll", input);
      await refresh();
      return outcome;
    } catch (cause) {
      await refresh();
      fail(cause);
      return null;
    }
  };

  const resetLocalEnrollment = async (): Promise<string | null> => {
    let quarantineDir: string;
    try {
      quarantineDir = await ipc.invoke("reset_local_enrollment");
    } catch (cause) {
      fail(cause);
      return null;
    }

    // The files are already quarantined. Clear the local flag immediately so a
    // failed bootstrap refresh cannot leave reset enabled for a second attempt.
    setEnrollmentResetAvailable(false);
    try {
      await refresh();
    } catch (cause) {
      // A refresh failure must not hide the successful quarantine result.
      fail(cause);
    }
    return quarantineDir;
  };

  const login = async (
    username: string,
    password: string,
  ): Promise<AuthOutcome | null> => {
    try {
      const outcome = await ipc.invoke("login", { username, password });
      await refresh();
      return outcome;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const unlock = async (pin: string): Promise<UnlockOutcome | null> => {
    try {
      const outcome = await ipc.invoke("unlock", { pin });
      batch(() => {
        setPinAttempts(outcome.failedAttempts);
        setPinAttemptsRemaining(outcome.attemptsRemaining);
        setPinLockedUntil(
          outcome.lockedUntil ? Date.parse(outcome.lockedUntil) : null,
        );
        setPinSupportRequired(outcome.supportRequired);
        setPinError(outcome.unlocked ? null : unlockMessage(outcome));
      });
      if (!outcome.unlocked) {
        if (outcome.supportRequired) {
          setPosState("BLOCKED");
          setStateReason("unlock attempts exhausted");
          setScreen("HARD_LOCK");
        }
        return outcome;
      }
      lockTransition = false;
      clearError();
      await refresh();
      noteActivity();
      return outcome;
    } catch (cause) {
      fail(cause, true);
      return null;
    }
  };

  const clearTransientPayment = () => {
    setPaymentMethodSignal(null);
    setCashReceivedSignal(0);
    setSplitCashSignal(0);
    setSplitMethodSignal("QRIS");
    setPaymentReferenceSignal("");
    setSelectedCustomerId(null);
  };

  const clearLockedSession = () => {
    sessionEpoch += 1;
    batch(() => {
      setSession(null);
      setShift(null);
      setScreen("LOCK");
    });
    setPendingOrder(null);
  };

  const clearSessionState = () => {
    sessionEpoch += 1;
    batch(() => {
      setSession(null);
      setShift(null);
      clearSaleScopedState();
      setScreen("LOCK");
    });
    setPendingOrder(null);
  };

  const lock = async () => {
    lockTransition = true;
    clearLockedSession();
    noteActivity();
    try {
      await ipc.invoke("lock");
      await refresh();
    } catch (cause) {
      fail(cause);
    }
  };

  const logout = async () => {
    lockTransition = false;
    clearSessionState();
    try {
      await ipc.invoke("logout");
      await refresh();
    } catch (cause) {
      fail(cause);
    }
  };

  const rotateKey = async () => {
    try {
      return await ipc.invoke("rotate_key");
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const changePin = async (oldPin: string, newPin: string) => {
    try {
      await ipc.invoke("change_pin", { oldPin, newPin });
      clearError();
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    }
  };

  const posUsers = async () => {
    try {
      const views = await ipc.invoke("pos_users");
      const mapped = views.map(mapUser);
      setUsers(mapped);
      return mapped;
    } catch (cause) {
      fail(cause);
      return [];
    }
  };

  const selectUser = async (id: string) => {
    try {
      return await selectUserInternal(id);
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const catalogSync = async (): Promise<CatalogSyncOutcome | null> => {
    try {
      const outcome = await ipc.invoke("catalog_sync");
      await loadProductsInternal();
      await loadCustomersInternal();
      clearError();
      return outcome;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const loadProducts = async (query?: string) => {
    try {
      return await loadProductsInternal(query);
    } catch (cause) {
      fail(cause);
      return [];
    }
  };

  const loadCustomers = async (query?: string) => {
    try {
      return await loadCustomersInternal(query);
    } catch (cause) {
      fail(cause);
      return [];
    }
  };

  const createCustomer = async (input: CustomerInputView) => {
    try {
      const view = await ipc.invoke("create_customer", { input });
      const customer = mapCustomer(view);
      setCustomers((current) => [
        customer,
        ...current.filter((item) => item.id !== customer.id),
      ]);
      clearError();
      return customer;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const updateSettings = async (patch: Partial<PosSettings>) => {
    const update: LocalSettingsUpdateView = {
      paperSize: patch.paperSize ?? null,
      autoPrint: patch.autoPrint ?? null,
      theme: patch.theme ?? null,
      textScale: patch.textScale ?? null,
    };
    try {
      const view = await ipc.invoke("update_settings", { update });
      setSettings(mapSettings(view));
      clearError();
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    }
  };

  const openShift = async (openingCash: number) => {
    if (!session()) {
      setError("Sesi berakhir. Masuk kembali.");
      setScreen("LOCK");
      return null;
    }
    if (!Number.isFinite(openingCash) || openingCash < 0) {
      setError("Modal awal tidak valid.");
      return null;
    }
    if (shift()?.status === "OPEN") {
      setError("Shift masih terbuka.");
      return null;
    }

    try {
      const view = await ipc.invoke("open_shift", {
        openingCash: moneyString(openingCash),
      });
      const opened = mapShift(view);
      batch(() => {
        setShift(opened);
        clearTransientPayment();
        setReceipt(null);
        setReceiptPrint(null);
        setError(null);
        setErrorCode(null);
        setScreen("SELL");
      });
      noteActivity();
      return opened;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const currentShift = async () => {
    try {
      const view = await ipc.invoke("current_shift");
      const mapped = view ? mapShift(view) : null;
      setShift(mapped);
      return mapped;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const closeShift = async (actualCash: number) => {
    if (!shift()) {
      setError("Tidak ada shift aktif.");
      return null;
    }
    if (!Number.isFinite(actualCash) || actualCash < 0) {
      setError("Uang aktual tidak valid.");
      return null;
    }

    try {
      const view = await ipc.invoke("close_shift", {
        actualCash: moneyString(actualCash),
      });
      const closed = mapShift(view);
      batch(() => {
        setShift(closed);
        setCart([]);
        clearTransientPayment();
        setSession(null);
        setError(null);
        setErrorCode(null);
        setScreen("LOCK");
      });
      return closed;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const allowedMethods = () => paymentMethodsFor(connection());
  const currentTotals = () => cartTotals(cart());

  const baseQtyInCart = (productId: string, excludeLineId?: string) => {
    const product = products().find((item) => item.id === productId);
    if (!product) return 0;

    return cart()
      .filter(
        (line) => line.productId === productId && line.id !== excludeLineId,
      )
      .reduce((sum, line) => {
        const unit = product.units.find((item) => item.id === line.unitId);
        return sum + line.quantity * (unit?.conversionQty ?? 1);
      }, 0);
  };

  const addProduct = (productId: string, unitId?: string) => {
    const product = products().find((item) => item.id === productId);
    if (!product) {
      setError("Produk tidak ditemukan.");
      return;
    }
    if (product.stock <= 0) {
      setError("Stok habis.");
      return;
    }

    const unit = unitId
      ? product.units.find((item) => item.id === unitId)
      : product.units[0];
    if (!unit) {
      setError("Satuan tidak ditemukan.");
      return;
    }

    const existing = cart().find(
      (line) => line.productId === product.id && line.unitId === unit.id,
    );
    const otherBaseQty = baseQtyInCart(product.id, existing?.id);
    if (
      otherBaseQty + ((existing?.quantity ?? 0) + 1) * unit.conversionQty >
      product.stock
    ) {
      setError(`Stok ${product.name} tidak cukup untuk jumlah ini.`);
      return;
    }

    if (existing) {
      setCart((lines) =>
        lines.map((line) =>
          line.id === existing.id
            ? { ...line, quantity: line.quantity + 1 }
            : line,
        ),
      );
    } else {
      setCart((lines) => [
        ...lines,
        {
          id: `LINE-${lineSequence++}`,
          productId: product.id,
          name: product.name,
          unitId: unit.id,
          unitName: unit.name,
          quantity: 1,
          unitPrice: unit.sellingPrice,
          discount: 0,
        },
      ]);
    }
    noteActivity();
    clearError();
  };

  const setQuantity = (lineId: string, quantity: number) => {
    if (!Number.isFinite(quantity)) return;
    const nextQuantity = Math.floor(quantity);
    if (nextQuantity <= 0) {
      setCart((lines) => lines.filter((line) => line.id !== lineId));
      return;
    }

    const line = cart().find((item) => item.id === lineId);
    const product = products().find((item) => item.id === line?.productId);
    const unit = product?.units.find((item) => item.id === line?.unitId);

    if (line && product && unit) {
      const otherBaseQty = baseQtyInCart(product.id, line.id);
      if (otherBaseQty + nextQuantity * unit.conversionQty > product.stock) {
        setError(`Stok ${product.name} tidak cukup untuk jumlah ini.`);
        return;
      }
    }

    setCart((lines) =>
      lines.map((line) =>
        line.id === lineId ? { ...line, quantity: nextQuantity } : line,
      ),
    );
  };

  const removeLine = (lineId: string) => {
    setCart((lines) => lines.filter((line) => line.id !== lineId));
  };

  const clearCart = () => {
    setCart([]);
    clearTransientPayment();
    clearError();
  };

  const holdCart = () => {
    const lines = cart();
    if (lines.length === 0) {
      setError("Keranjang kosong.");
      return;
    }

    const sequence = heldSequence++;
    const held: HeldCart = {
      id: `HOLD-${String(sequence).padStart(3, "0")}`,
      label: `Pesanan #${sequence}`,
      lines: cloneLines(lines),
      createdAt: new Date().toISOString(),
    };

    setHeldCarts((current) => [...current, held]);
    setCart([]);
    clearTransientPayment();
    clearError();
  };

  const recallCart = (id: string) => {
    const held = heldCarts().find((item) => item.id === id);
    if (!held) {
      setError("Pesanan tahanan tidak ditemukan.");
      return;
    }
    if (cart().length > 0) {
      setError("Kosongkan keranjang sebelum memanggil pesanan.");
      return;
    }

    setCart(cloneLines(held.lines));
    setHeldCarts((current) => current.filter((item) => item.id !== id));
    clearTransientPayment();
    clearError();
    setScreen("SELL");
  };

  const go = (next: PosScreen) => {
    noteActivity();
    if (
      connection() === "LOCKED" &&
      (next === "SELL" || next === "PAYMENT" || next === "OPEN_SHIFT")
    ) {
      setError("Terkunci: selesaikan koneksi terlebih dahulu.");
      setScreen("HARD_LOCK");
      return;
    }

    if (next === "SELL" || next === "PAYMENT") {
      if (!session()) {
        setError("Sesi berakhir. Masuk kembali.");
        setScreen("LOCK");
        return;
      }
      if (shift()?.status !== "OPEN") {
        setError("Buka shift terlebih dahulu.");
        setScreen("OPEN_SHIFT");
        return;
      }
    }

    if (next === "OPEN_SHIFT" && !session()) {
      setError("Sesi berakhir. Masuk kembali.");
      setScreen("LOCK");
      return;
    }

    if (next === "PAYMENT") {
      if (cart().length === 0) {
        setError("Keranjang kosong. Tambahkan produk terlebih dahulu.");
        return;
      }
      if (allowedMethods().length === 0) {
        setError("Terkunci: pembayaran tidak tersedia.");
        return;
      }
    }

    clearError();
    setScreen(next);
  };

  const selectPaymentMethod = (method: PaymentMode) => {
    if (!allowedMethods().includes(method)) {
      setError(
        connection() === "LOCKED"
          ? "Terkunci: pembayaran tidak tersedia."
          : connection() === "OFFLINE" || connection() === "GRACE"
            ? "Offline: hanya tunai dan hutang yang tersedia."
            : "Metode pembayaran tidak tersedia.",
      );
      return;
    }

    setPaymentMethodSignal(method);
    setPaymentReferenceSignal("");
    setSplitCashSignal(0);
    setSplitMethodSignal("QRIS");
    if (method === "CASH") {
      setCashReceivedSignal(currentTotals().total);
    } else {
      setCashReceivedSignal(0);
    }
    clearError();
  };

  const setCashReceived = (amount: number) => {
    if (!Number.isFinite(amount)) return;
    setCashReceivedSignal(Math.max(0, Math.round(amount)));
  };

  const setSplitCash = (amount: number) => {
    if (!Number.isFinite(amount)) return;
    setSplitCashSignal(Math.max(0, Math.round(amount)));
  };

  const setSplitMethod = (method: "QRIS" | "DEBIT" | "TRANSFER") => {
    setSplitMethodSignal(method);
  };

  const setPaymentReference = (value: string) => {
    const selected = customers().find(
      (customer) => customer.id === selectedCustomerId(),
    );
    if (
      selected &&
      value.trim().toLowerCase() !== selected.name.trim().toLowerCase()
    ) {
      setSelectedCustomerId(null);
    }
    setPaymentReferenceSignal(value);
  };

  const selectCustomer = (id: string | null) => {
    setSelectedCustomerId(id);
    if (!id) {
      setPaymentReferenceSignal("");
      return;
    }
    const customer = customers().find((item) => item.id === id);
    if (customer) {
      setPaymentReferenceSignal(customer.name);
    }
  };

  const matchesCustomer = (
    customer: ReturnType<typeof customers>[number],
    reference: string,
  ) =>
    customer.name.toLowerCase() === reference.toLowerCase() ||
    customer.phone === reference;

  const resolveCustomer = () => {
    const reference = paymentReference().trim();
    const selected = customers().find(
      (customer) => customer.id === selectedCustomerId(),
    );
    if (selected) {
      if (!reference || matchesCustomer(selected, reference)) {
        return selected;
      }
    }
    if (!reference) return null;
    return (
      customers().find((customer) => matchesCustomer(customer, reference)) ??
      null
    );
  };

  const buildSaleRequest = (
    totals: ReturnType<typeof currentTotals>,
    method: PaymentMode,
  ): { request: SaleRequestView; serverFirst: boolean; cashPaid: number } => {
    const reference = paymentReference().trim();
    let debtCash = 0;

    if (method === "HUTANG") {
      debtCash =
        cashReceived() > 0 && cashReceived() < totals.total
          ? cashReceived()
          : 0;
    }

    const customer = method === "HUTANG" ? resolveCustomer() : null;
    const payments = paymentPlanToWire({
      mode: method,
      total: totals.total,
      cashReceived: cashReceived(),
      splitCash: splitCash(),
      splitMethod: splitMethod(),
      reference,
      debtCash,
    });

    const request: SaleRequestView = {
      clientOrderId: null,
      customerId: customer?.id ?? null,
      items: cart().map(saleToRequestItem),
      payments,
    };

    const cashPaid = payments
      .filter((payment: SalePaymentRequestView) => payment.method === "CASH")
      .reduce((sum, payment) => sum + Number(payment.amount), 0);

    return {
      request,
      serverFirst: isServerFirst(payments, totals.discount),
      cashPaid,
    };
  };

  const completeSale = async (): Promise<PosSale | null> => {
    if (busy()) return null;
    if (connection() === "LOCKED") {
      setError("Terkunci: transaksi baru diblokir.");
      return null;
    }
    const ownerSession = session();
    const ownerShift = shift();
    if (!ownerSession) {
      setError("Sesi berakhir. Masuk kembali.");
      setScreen("LOCK");
      return null;
    }
    if (ownerShift?.status !== "OPEN") {
      setError("Buka shift terlebih dahulu.");
      setScreen("OPEN_SHIFT");
      return null;
    }
    const epoch = sessionEpoch;

    const lines = cart();
    if (lines.length === 0) {
      setError("Keranjang kosong. Tambahkan produk terlebih dahulu.");
      return null;
    }

    const totals = currentTotals();
    if (totals.total <= 0) {
      setError("Total transaksi harus lebih dari nol.");
      return null;
    }

    const method = paymentMethod();
    if (!method || !allowedMethods().includes(method)) {
      setError("Pilih metode pembayaran yang tersedia.");
      return null;
    }

    const reference = paymentReference().trim();
    if (
      (method === "QRIS" || method === "DEBIT" || method === "TRANSFER") &&
      !reference
    ) {
      setError("Referensi pembayaran wajib diisi.");
      return null;
    }
    if (method === "CAMPURAN") {
      const cash = splitCash();
      if (cash <= 0 || cash >= totals.total) {
        setError("Porsi tunai harus lebih dari nol dan kurang dari total.");
        return null;
      }
      if (!reference) {
        setError("Referensi pembayaran wajib diisi.");
        return null;
      }
    }
    if (method === "CASH" && cashReceived() < totals.total) {
      setError("Uang diterima kurang dari total.");
      return null;
    }
    if (method === "HUTANG" && !resolveCustomer()) {
      setError("Pilih pelanggan terdaftar untuk transaksi hutang.");
      return null;
    }

    setBusy(true);
    try {
      const { request, serverFirst, cashPaid } = buildSaleRequest(
        totals,
        method,
      );
      let pendingKey: string | null = null;
      let submittedOrderId: string | null = null;
      if (serverFirst) {
        const key = pendingOrderStorageKey(ownerSession.id, ownerShift.id);
        const fingerprint = requestFingerprint(
          request,
          totals.discount,
          ownerSession.id,
          ownerShift.id,
        );
        const pending = readPendingOrder(key);
        setPendingOrder(pending);
        const reusable =
          pending?.fingerprint === fingerprint &&
          pending.userId === ownerSession.id &&
          pending.shiftId === ownerShift.id
            ? pending
            : null;
        if (pending && !reusable) {
          fail(
            new IpcError(
              "PENDING_ORDER_CONFLICT",
              "Selesaikan atau batalkan transaksi server-first yang tertunda sebelum membuat transaksi baru.",
              false,
            ),
          );
          return null;
        }
        const clientOrderId = reusable?.clientOrderId ?? newClientOrderId();
        if (!reusable) {
          writePendingOrder(key, {
            clientOrderId,
            fingerprint,
            userId: ownerSession.id,
            shiftId: ownerShift.id,
          });
          setPendingOrder(readPendingOrder(key));
        }
        request.clientOrderId = clientOrderId;
        pendingKey = key;
        submittedOrderId = clientOrderId;
      }

      let outcome: SaleOutcome;
      try {
        outcome = await ipc.invoke("create_sale", { request });
      } catch (cause) {
        const ipcError = toIpcError(cause);
        if (pendingKey && submittedOrderId && !ipcError.retryable) {
          clearPendingOrderIfOwned(pendingKey, submittedOrderId);
          syncPendingOrderState();
        }
        if (epoch !== sessionEpoch || session()?.id !== ownerSession.id) {
          return null;
        }
        fail(ipcError);
        if (!serverFirst) {
          await loadSalesInternal().catch(() => undefined);
          await currentShift().catch(() => undefined);
        }
        return null;
      }

      if (pendingKey && submittedOrderId) {
        clearPendingOrderIfOwned(pendingKey, submittedOrderId);
        syncPendingOrderState();
      }

      const sale = mapSale(outcome.sale);
      const ownerStillActive =
        session()?.id === ownerSession.id && shift()?.id === ownerShift.id;
      const terminalLocked = session() === null;

      if (!ownerStillActive && !terminalLocked) {
        setSales((current) => [
          sale,
          ...current.filter(
            (item) => item.clientOrderId !== sale.clientOrderId,
          ),
        ]);
      } else {
        batch(() => {
          setSales((current) => [
            sale,
            ...current.filter(
              (item) => item.clientOrderId !== sale.clientOrderId,
            ),
          ]);
          setReceipt(sale);
          setReceiptPrint(null);
          setCart([]);
          clearTransientPayment();
          setError(null);
          setErrorCode(null);
          if (ownerStillActive) {
            setScreen("RECEIPT");
          }
          setShift((current) =>
            current
              ? {
                  ...current,
                  expectedCash:
                    (current.expectedCash ?? current.openingCash) + cashPaid,
                }
              : current,
          );
        });
      }

      if (!terminalLocked) {
        try {
          await loadProductsInternal();
        } catch (cause) {
          fail(cause);
        }
        try {
          applySyncStatus(await ipc.invoke("sync_status"));
        } catch (cause) {
          fail(cause);
        }
      }
      return sale;
    } catch (cause) {
      fail(cause);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const newTransaction = () => {
    setReceipt(null);
    setReceiptPrint(null);
    clearTransientPayment();
    clearError();
    if (connection() === "LOCKED") {
      setScreen("HARD_LOCK");
      return;
    }
    if (!session()) {
      setScreen("LOCK");
      return;
    }
    setScreen(shift()?.status === "OPEN" ? "SELL" : "OPEN_SHIFT");
  };

  const loadReceipt = async (clientOrderId: string) => {
    try {
      const view = await ipc.invoke("receipt", { clientOrderId });
      setReceiptPrint(view);
      return view;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const loadSales = async (filter?: SalesFilterView) => {
    try {
      return await loadSalesInternal(filter);
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const applySaleView = (view: SaleView) => {
    const sale = mapSale(view);
    batch(() => {
      setSales((current) => [
        sale,
        ...current.filter((item) => item.clientOrderId !== sale.clientOrderId),
      ]);
      if (receipt()?.clientOrderId === sale.clientOrderId) {
        setReceipt(sale);
      }
    });
    return sale;
  };

  const applySaleMutation = (outcome: SaleMutationOutcome) =>
    applySaleView(outcome.sale);

  const createSaleReturn = async (
    request: SaleReturnRequestView,
  ): Promise<SaleMutationOutcome | null> => {
    setBusy(true);
    clearError();
    try {
      const outcome = await ipc.invoke("create_sale_return", { request });
      applySaleMutation(outcome);
      await loadProductsInternal().catch(() => undefined);
      return outcome;
    } catch (cause) {
      fail(cause);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const pendingReturn = async (
    saleId: string,
  ): Promise<PendingReturnView | null> => {
    try {
      return await ipc.invoke("pending_return", { saleId });
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const refreshSale = async (saleId: string): Promise<SaleView | null> => {
    setBusy(true);
    clearError();
    try {
      const view = await ipc.invoke("refresh_sale", { saleId });
      applySaleView(view);
      await loadProductsInternal().catch(() => undefined);
      return view;
    } catch (cause) {
      fail(cause);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const discardPendingReturn = async (
    saleId: string,
  ): Promise<DiscardPendingReturnView | null> => {
    setBusy(true);
    clearError();
    try {
      const outcome = await ipc.invoke("discard_pending_return", { saleId });
      applySaleView(outcome.sale);
      await loadProductsInternal().catch(() => undefined);
      return outcome;
    } catch (cause) {
      fail(cause);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const voidSale = async (
    clientOrderId: string,
    reason: string,
  ): Promise<SaleMutationOutcome | null> => {
    setBusy(true);
    clearError();
    try {
      const outcome = await ipc.invoke("void_sale", {
        clientOrderId,
        reason,
      });
      applySaleMutation(outcome);
      await loadProductsInternal().catch(() => undefined);
      return outcome;
    } catch (cause) {
      fail(cause);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async (): Promise<SyncStatusView | null> => {
    if (connection() !== "ONLINE") {
      setError("Sinkronisasi membutuhkan koneksi online.");
      return null;
    }
    try {
      const status = await ipc.invoke("sync_now");
      applySyncStatus(status);
      await loadSalesInternal();
      clearError();
      return status;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const retryQuarantine = async (): Promise<SyncStatusView | null> => {
    if (connection() !== "ONLINE") {
      setError("Sinkronisasi membutuhkan koneksi online.");
      return null;
    }
    try {
      const status = await ipc.invoke("retry_quarantine");
      applySyncStatus(status);
      await loadSalesInternal();
      clearError();
      return status;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const syncStatus = async () => {
    try {
      const status = await ipc.invoke("sync_status");
      applySyncStatus(status);
      return status;
    } catch (cause) {
      fail(cause);
      return null;
    }
  };

  const checkIdleLock = (now = Date.now()) => {
    if (!session()) return false;
    const current = screen();
    if (
      current === "LOCK" ||
      current === "ENROLLMENT" ||
      current === "HARD_LOCK"
    ) {
      return false;
    }

    const timeout = IDLE_LOCK_MINUTES * 60_000;
    if (now - lastActivityAt() < timeout) return false;

    void lock();
    return true;
  };

  const totals = createMemo(currentTotals);
  const paymentMethods = createMemo(allowedMethods);
  const deviceStatus = createMemo(() => device().status);
  const categories = createMemo(() => [
    "Semua",
    ...Array.from(new Set(products().map((product) => product.category))),
  ]);

  return {
    state: {
      screen,
      busy,
      device,
      deviceStatus,
      connection,
      posState,
      enrollmentResetAvailable,
      enrollmentReconcileRequired,
      stateReason,
      authUnlocked,
      session,
      users,
      selectedUser,
      pinError,
      pinAttempts,
      pinAttemptsRemaining,
      pinLockedUntil,
      pinSupportRequired,
      lastActivityAt,
      shift,
      cart,
      heldCarts,
      sales,
      salesTotal,
      products,
      customers,
      selectedCustomerId,
      paymentMethod,
      cashReceived,
      splitCash,
      splitMethod,
      paymentReference,
      receipt,
      receiptPrint,
      queue,
      settings,
      catalogInfo,
      supportPhone,
      supportQr,
      pendingOrder,
      error,
      errorCode,
      totals,
      paymentMethods,
      categories,
    },
    actions: {
      start,
      refresh,
      enroll,
      resetLocalEnrollment,
      login,
      unlock,
      lock,
      logout,
      rotateKey,
      changePin,
      posUsers,
      selectUser,
      selectCustomer,
      catalogSync,
      loadProducts,
      loadCustomers,
      createCustomer,
      updateSettings,
      openShift,
      currentShift,
      closeShift,
      addProduct,
      setQuantity,
      removeLine,
      clearCart,
      holdCart,
      recallCart,
      go,
      selectPaymentMethod,
      setCashReceived,
      setSplitCash,
      setSplitMethod,
      setPaymentReference,
      completeSale,
      newTransaction,
      loadReceipt,
      loadSales,
      createSaleReturn,
      pendingReturn,
      refreshSale,
      discardPendingReturn,
      voidSale,
      syncNow,
      retryQuarantine,
      syncStatus,
      noteActivity,
      checkIdleLock,
      clearError,
      discardPendingOrder,
    },
  };
}

export type PosStore = ReturnType<typeof createPosStore>;
