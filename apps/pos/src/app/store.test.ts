// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppBootstrap } from "../lib/bindings/AppBootstrap";
import type { SaleRequestView } from "../lib/bindings/SaleRequestView";
import { IpcError } from "../lib/ipc";
import { createPosStore, pendingOrderStorageKey } from "./store";
import {
  createFakeIpc,
  type FakeIpc,
  testAuth,
  testBootstrap,
  testCustomer,
  testProduct,
  testSaleView,
  testSettings,
  testShift,
  testSyncStatus,
  testUser,
} from "./testIpc";

afterEach(() => {
  window.localStorage.clear();
});

function unlockedBootstrap(
  overrides: Partial<AppBootstrap> = {},
): AppBootstrap {
  const user = testUser();
  const shift = testShift();
  return testBootstrap({
    auth: testAuth({
      unlocked: true,
      userId: "device-1",
      hasAccess: true,
      hasRefresh: true,
      hasOffline: true,
    }),
    session: { user, shift },
    users: [user],
    connection: "ONLINE",
    sync: testSyncStatus({ connection: "ONLINE", accepted: 4, pending: 1 }),
    state: {
      connection: "ONLINE",
      posState: "ONLINE",
      reason: null,
    },
    ...overrides,
  });
}

function saleRequest(ipc: FakeIpc): SaleRequestView {
  const call = ipc.calls
    .filter((entry) => entry.command === "create_sale")
    .at(-1);
  expect(call).toBeDefined();
  return (call!.args as { request: SaleRequestView }).request;
}

async function sellingStore() {
  const ipc = createFakeIpc();
  ipc.setHandler("bootstrap", () => unlockedBootstrap({ users: [testUser()] }));
  ipc.setHandler("products", () => [testProduct()]);
  ipc.setHandler("customers", () => [testCustomer()]);
  const store = createPosStore({ ipc });
  await store.actions.refresh();
  store.actions.addProduct("product-1", "unit-1");
  return { ipc, store };
}

describe("bootstrap", () => {
  it("populates device, auth, users, catalog, and sync state from IPC", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        deviceName: "POS-BATAM-01",
        users: [testUser(), testUser({ id: "user-2", name: "Siti" })],
        sync: testSyncStatus({
          accepted: 12,
          pending: 2,
          lastSyncAt: "2026-12-11T11:00:00.000Z",
        }),
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => [testCustomer()]);

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.device().name).toBe("POS-BATAM-01");
    expect(store.state.device().status).toBe("ACTIVE");
    expect(store.state.authUnlocked()).toBe(true);
    expect(store.state.session()?.id).toBe("user-1");
    expect(store.state.users()).toHaveLength(2);
    expect(store.state.products()[0]?.category).toBe("Sembako");
    expect(store.state.customers()[0]?.name).toBe("Warung Bu Sari");
    expect(store.state.queue().accepted).toBe(12);
    expect(store.state.queue().pending).toBe(2);
    expect(store.state.screen()).toBe("SELL");

    const commands = ipc.calls.map((call) => call.command);
    expect(commands).toContain("bootstrap");
    expect(commands).toContain("products");
    expect(commands).toContain("customers");
    expect(commands).toContain("pos_users");
  });

  it("shows the cashier picker when bootstrap has no persisted user", async () => {
    const ipc = createFakeIpc();
    const first = testUser();
    const second = testUser({ id: "user-2", name: "Siti" });
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: null,
        users: [first, second],
        state: { connection: "ONLINE", posState: "ONLINE", reason: null },
      }),
    );
    ipc.setHandler("select_user", () => first);
    ipc.setHandler("current_shift", () => null);

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.session()).toBeNull();
    expect(store.state.users()).toHaveLength(2);
    expect(store.state.screen()).toBe("LOCK");
    expect(ipc.calls.some((call) => call.command === "select_user")).toBe(
      false,
    );

    ipc.setHandler("select_user", () => second);
    await store.actions.selectUser("user-2");
    expect(store.state.session()?.name).toBe("Siti");
  });
});

describe("auth", () => {
  it("uses Rust unlock attempts and lockout instead of counting in the webview", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => testBootstrap());
    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 3,
      attemptsRemaining: 7,
      lockedUntil: null,
      supportRequired: false,
    }));

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    await store.actions.unlock("1111");
    await store.actions.unlock("2222");

    expect(store.state.pinAttempts()).toBe(3);
    expect(store.state.pinError()).toContain("PIN salah");
    expect(store.state.screen()).toBe("LOCK");
    expect(ipc.calls.filter((call) => call.command === "unlock")).toHaveLength(
      2,
    );
  });

  it("shows the Rust lockout deadline and support requirement", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => testBootstrap());
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 5,
      attemptsRemaining: 5,
      lockedUntil: until,
      supportRequired: false,
    }));

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    await store.actions.unlock("0000");

    expect(store.state.pinLockedUntil()).toBe(Date.parse(until));
    expect(store.state.pinError()).toContain("menit");

    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 10,
      attemptsRemaining: 0,
      lockedUntil: null,
      supportRequired: true,
    }));
    await store.actions.unlock("0000");

    expect(store.state.pinSupportRequired()).toBe(true);
    expect(store.state.pinError()).toContain("Hubungi admin");
    expect(store.state.posState()).toBe("BLOCKED");
    expect(store.state.screen()).toBe("HARD_LOCK");
  });

  it("opens the shift screen after a successful unlock", async () => {
    const ipc = createFakeIpc();
    let unlocked = false;
    ipc.setHandler("bootstrap", () =>
      unlocked
        ? unlockedBootstrap({
            session: { user: testUser(), shift: testShift({ status: "OPEN" }) },
          })
        : testBootstrap(),
    );
    ipc.setHandler("unlock", () => {
      unlocked = true;
      return {
        unlocked: true,
        failedAttempts: 0,
        attemptsRemaining: 10,
        lockedUntil: null,
        supportRequired: false,
      };
    });
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    expect(store.state.screen()).toBe("LOCK");

    await store.actions.unlock("123456");

    expect(store.state.pinError()).toBeNull();
    expect(store.state.session()?.name).toBe("Dewi Lestari");
    expect(store.state.screen()).toBe("SELL");
  });

  it("clears the session and boots LOCK on lock and logout", async () => {
    const ipc = createFakeIpc();
    let locked = false;
    ipc.setHandler("bootstrap", () =>
      locked ? testBootstrap({ auth: testAuth() }) : unlockedBootstrap(),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("lock", () => {
      locked = true;
      return undefined;
    });
    ipc.setHandler("logout", () => {
      locked = true;
      return undefined;
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    expect(store.state.screen()).toBe("SELL");

    await store.actions.lock();
    expect(ipc.calls.some((call) => call.command === "lock")).toBe(true);
    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("LOCK");

    locked = false;
    await store.actions.refresh();
    expect(store.state.screen()).toBe("SELL");

    await store.actions.logout();
    expect(ipc.calls.some((call) => call.command === "logout")).toBe(true);
    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("LOCK");
  });
});

describe("events", () => {
  it("applies state, sync, catalog, and sale events; cleanup unlistens", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    const stop = await store.actions.start();
    expect(store.state.screen()).toBe("SELL");

    ipc.emit("state", {
      connection: "OFFLINE",
      posState: "OFFLINE",
      reason: "network lost",
    });
    expect(store.state.connection()).toBe("OFFLINE");
    expect(store.state.posState()).toBe("OFFLINE");
    expect(store.state.stateReason()).toBe("network lost");

    ipc.emit("sync", {
      status: testSyncStatus({
        connection: "ONLINE",
        pending: 3,
        quarantine: [{ itemType: "SALE", itemId: "sale-q", reason: "stok" }],
      }),
    });
    expect(store.state.connection()).toBe("ONLINE");
    expect(store.state.queue().pending).toBe(3);
    expect(store.state.queue().quarantine[0]?.id).toBe("sale-q");

    ipc.emit("catalog", {
      products: 9,
      customers: 4,
      syncedAt: "2026-12-11T12:00:00.000Z",
      applied: true,
      warnings: ["stok tertunda"],
    });
    expect(store.state.catalogInfo().products).toBe(9);
    expect(store.state.catalogInfo().warnings).toEqual(["stok tertunda"]);

    ipc.emit("sale", {
      sale: testSaleView({ clientOrderId: "sale-event" }),
      duplicate: false,
      synced: true,
    });
    expect(store.state.sales()[0]?.clientOrderId).toBe("sale-event");

    ipc.emit("auth", {
      session: null,
      auth: testAuth(),
    });
    expect(store.state.screen()).toBe("LOCK");

    stop();
    ipc.emit("state", {
      connection: "ONLINE",
      posState: "ONLINE",
      reason: "ignored",
    });
    expect(store.state.connection()).toBe("ONLINE");
  });
});

describe("payments", () => {
  it("maps CASH to a CASH payment with the received amount", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    }));

    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(50000);
    await store.actions.completeSale();

    const request = saleRequest(ipc);
    expect(request.payments).toEqual([
      {
        method: "CASH",
        amount: "20000",
        cashReceived: "50000",
        paymentRef: null,
      },
    ]);
    expect(store.state.receipt()?.change).toBe(0);
  });

  it("maps HUTANG to a DEBT settlement, never a DEBT payment", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({
        settlement: "DEBT",
        payments: [],
        outstanding: "20000",
      }),
      duplicate: false,
      synced: true,
    }));

    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    await store.actions.completeSale();

    const request = saleRequest(ipc);
    expect(request.customerId).toBe("customer-1");
    expect(request.payments).toEqual([]);
    expect(store.state.receipt()?.settlement).toBe("DEBT");
    expect(store.state.receipt()?.outstanding).toBe(20000);
  });

  it("supports a partial HUTANG with one CASH payment below the total", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({
        settlement: "DEBT",
        payments: [
          {
            method: "CASH",
            amount: "5000",
            cashReceived: "5000",
            change: "0",
            reference: null,
            paidAt: "2026-12-11T10:00:00.000Z",
          },
        ],
        outstanding: "15000",
      }),
      duplicate: false,
      synced: true,
    }));

    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    store.actions.setCashReceived(5000);
    await store.actions.completeSale();

    expect(saleRequest(ipc).payments).toEqual([
      {
        method: "CASH",
        amount: "5000",
        cashReceived: "5000",
        paymentRef: null,
      },
    ]);
  });

  it("maps CAMPURAN to rail payments only", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({ settlement: "MIXED" }),
      duplicate: false,
      synced: true,
    }));

    store.actions.selectPaymentMethod("CAMPURAN");
    store.actions.setSplitCash(10000);
    store.actions.setPaymentReference("QRIS-SPLIT-1");
    await store.actions.completeSale();

    const request = saleRequest(ipc);
    expect(request.payments).toEqual([
      {
        method: "CASH",
        amount: "10000",
        cashReceived: "10000",
        paymentRef: null,
      },
      {
        method: "QRIS",
        amount: "10000",
        cashReceived: null,
        paymentRef: "QRIS-SPLIT-1",
      },
    ]);
    expect(
      (request.payments as Array<{ method: string }>).some(
        (payment) => payment.method === "DEBT",
      ),
    ).toBe(false);
  });
});

describe("server-first client order ids", () => {
  it("persists a clientOrderId before invoke, reuses it on retry, and clears it after success", async () => {
    const { ipc, store } = await sellingStore();
    let attempt = 0;
    const seen: Array<string | null> = [];
    ipc.setHandler("create_sale", (args) => {
      attempt += 1;
      const request = (args as { request: SaleRequestView }).request;
      seen.push(request.clientOrderId);
      if (attempt === 1) {
        expect(
          localStorage.getItem(pendingOrderStorageKey("user-1", "shift-1")),
        ).toContain(request.clientOrderId);
        throw new IpcError("API_UNAVAILABLE", "server down", true);
      }
      return {
        sale: testSaleView({
          settlement: "QRIS",
          payments: [
            {
              method: "QRIS",
              amount: "20000",
              cashReceived: null,
              change: null,
              reference: "QRIS-1",
              paidAt: "2026-12-11T10:00:00.000Z",
            },
          ],
        }),
        duplicate: false,
        synced: true,
      };
    });

    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-1");
    await store.actions.completeSale();

    expect(store.state.errorCode()).toBe("API_UNAVAILABLE");
    const first = seen[0];
    expect(first).toBeTruthy();
    expect(
      localStorage.getItem(pendingOrderStorageKey("user-1", "shift-1")),
    ).toContain(first!);

    await store.actions.completeSale();

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(first);
    expect(
      localStorage.getItem(pendingOrderStorageKey("user-1", "shift-1")),
    ).toBeNull();
    expect(store.state.screen()).toBe("RECEIPT");
  });

  it("clears the pending id after a definitive rejection", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => {
      throw new IpcError("SALE_REJECTED", "stok berubah", false);
    });

    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-1");
    await store.actions.completeSale();

    expect(store.state.error()).toBe("stok berubah");
    expect(store.state.errorCode()).toBe("SALE_REJECTED");
    expect(
      localStorage.getItem(pendingOrderStorageKey("user-1", "shift-1")),
    ).toBeNull();
  });

  it("omits clientOrderId for local-first CASH sales", async () => {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    }));

    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();

    expect(saleRequest(ipc).clientOrderId).toBeNull();
    expect(
      localStorage.getItem(pendingOrderStorageKey("user-1", "shift-1")),
    ).toBeNull();
  });
});

describe("history, customers, sync, and settings", () => {
  it("maps sales, customers, sync status, and settings from IPC", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => [testCustomer()]);
    ipc.setHandler("sales", () => ({
      items: [
        testSaleView({
          clientOrderId: "sale-1",
          invoiceNo: null,
          syncState: "PENDING",
          settlement: "DEBT",
          outstanding: "20000",
          payments: [],
          customerId: "customer-1",
          customerName: "Warung Bu Sari",
        }),
      ],
      total: 1,
    }));
    ipc.setHandler("sync_status", () =>
      testSyncStatus({
        connection: "GRACE",
        pending: 2,
        quarantine: [{ itemType: "SALE", itemId: "sale-q", reason: "stok" }],
        rejectedItems: [
          { itemId: "sale-r", code: "REJECTED", message: "ditolak" },
        ],
        deviceStatus: "PENDING",
      }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    const page = await store.actions.loadSales();

    expect(page?.total).toBe(1);
    expect(store.state.sales()[0]?.invoice).toBe("POS-7");
    expect(store.state.sales()[0]?.pending).toBe(true);
    expect(store.state.sales()[0]?.settlement).toBe("DEBT");
    expect(store.state.sales()[0]?.customer).toBe("Warung Bu Sari");
    expect(store.state.customers()[0]?.outstandingReceivable).toBe(0);

    await store.actions.syncStatus();
    expect(store.state.queue().connection).toBe("GRACE");
    expect(store.state.queue().pending).toBe(2);
    expect(store.state.queue().quarantine[0]?.reason).toBe("stok");
    expect(store.state.queue().rejectedItems[0]?.code).toBe("REJECTED");
    expect(store.state.device().status).toBe("PENDING");

    ipc.setHandler("update_settings", (args) => {
      const update = (args as { update: { paperSize: string | null } }).update;
      return testSettings({
        paperSize: update.paperSize === "MM58" ? "MM58" : "MM80",
      });
    });
    await store.actions.updateSettings({ paperSize: "MM58" });
    expect(store.state.settings().paperSize).toBe("MM58");
    expect(
      ipc.calls.find((call) => call.command === "update_settings")?.args,
    ).toEqual({
      update: {
        paperSize: "MM58",
        autoPrint: null,
        theme: null,
        textScale: null,
      },
    });
  });

  it("creates a customer through IPC", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("create_customer", () =>
      testCustomer({ id: "customer-9", name: "Pak Andi" }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    const customer = await store.actions.createCustomer({
      name: "Pak Andi",
      phone: null,
      address: null,
      notes: null,
    });

    expect(customer?.id).toBe("customer-9");
    expect(store.state.customers()[0]?.name).toBe("Pak Andi");
    expect(ipc.calls.some((call) => call.command === "create_customer")).toBe(
      true,
    );
  });
});

describe("errors and shifts", () => {
  it("keeps IpcError codes and messages", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => {
      throw new IpcError("DB_QUERY_FAILED", "checkpoint busy", true);
    });
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    await store.actions.loadProducts();

    expect(store.state.error()).toBe("checkpoint busy");
    expect(store.state.errorCode()).toBe("DB_QUERY_FAILED");

    store.actions.clearError();
    expect(store.state.error()).toBeNull();
    expect(store.state.errorCode()).toBeNull();
  });

  it("opens and closes shifts through IPC with decimal strings", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: { user: testUser(), shift: null },
        state: { connection: "ONLINE", posState: "ONLINE", reason: null },
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("open_shift", () => testShift({ id: "shift-open" }));
    ipc.setHandler("close_shift", () =>
      testShift({
        id: "shift-open",
        status: "CLOSED",
        expectedCash: "150000",
        actualCash: "150000",
        difference: "0",
        closedAt: "2026-12-11T12:00:00.000Z",
      }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    expect(store.state.screen()).toBe("OPEN_SHIFT");

    await store.actions.openShift(100000);
    expect(
      ipc.calls.find((call) => call.command === "open_shift")?.args,
    ).toEqual({ openingCash: "100000" });
    expect(store.state.screen()).toBe("SELL");

    await store.actions.closeShift(150000);
    expect(
      ipc.calls.find((call) => call.command === "close_shift")?.args,
    ).toEqual({ actualCash: "150000" });
    expect(store.state.shift()?.status).toBe("CLOSED");
    expect(store.state.shift()?.difference).toBe(0);
    expect(store.state.screen()).toBe("LOCK");
  });

  it("locks after five idle minutes", async () => {
    vi.useFakeTimers();
    try {
      const ipc = createFakeIpc();
      ipc.setHandler("bootstrap", () => unlockedBootstrap());
      ipc.setHandler("products", () => [testProduct()]);
      ipc.setHandler("customers", () => []);
      const store = createPosStore({ ipc });
      await store.actions.refresh();
      store.actions.noteActivity();

      vi.advanceTimersByTime(5 * 60_000 + 1_000);
      expect(store.actions.checkIdleLock()).toBe(true);
      expect(store.state.screen()).toBe("LOCK");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("review: pending recovery ownership", () => {
  it("keeps an unresolved server-first id across unrelated successful sales", async () => {
    const { ipc, store } = await sellingStore();
    const key = pendingOrderStorageKey("user-1", "shift-1");
    let qrisAttempts = 0;
    let firstId: string | null = null;

    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      if (request.payments.some((payment) => payment.method === "QRIS")) {
        qrisAttempts += 1;
        if (qrisAttempts === 1) {
          throw new IpcError("API_UNAVAILABLE", "lost response", true);
        }
        firstId = request.clientOrderId;
        return {
          sale: testSaleView({ settlement: "QRIS" }),
          duplicate: false,
          synced: true,
        };
      }
      return {
        sale: testSaleView(),
        duplicate: false,
        synced: true,
      };
    });

    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-1");
    await store.actions.completeSale();
    const pendingId = JSON.parse(localStorage.getItem(key) ?? "{}")
      .clientOrderId as string;
    expect(pendingId).toBeTruthy();

    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();
    expect(store.state.screen()).toBe("RECEIPT");
    expect(JSON.parse(localStorage.getItem(key) ?? "{}").clientOrderId).toBe(
      pendingId,
    );

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-1");
    await store.actions.completeSale();

    expect(firstId).toBe(pendingId);
  });
});

describe("review: session epoch and logout shape", () => {
  it("does not adopt a bootstrap session in LOCK or AUTH_REQUIRED", async () => {
    const ipc = createFakeIpc();
    const user = testUser();
    const shift = testShift();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        session: { user, shift },
        users: [user],
        connection: "LOCKED",
        sync: testSyncStatus({ connection: "LOCKED" }),
        state: { connection: "LOCKED", posState: "LOCK", reason: "logged out" },
      }),
    );
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("LOCK");

    ipc.emit("auth", {
      session: { user, shift },
      auth: testAuth({ unlocked: true, userId: "device-1" }),
    });

    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("LOCK");
  });

  it("does not adopt a bootstrap session in AUTH_REQUIRED", async () => {
    const ipc = createFakeIpc();
    const user = testUser();
    const shift = testShift();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        session: { user, shift },
        users: [user],
        connection: "LOCKED",
        sync: testSyncStatus({ connection: "LOCKED" }),
        state: {
          connection: "LOCKED",
          posState: "AUTH_REQUIRED",
          reason: "logged out",
        },
      }),
    );
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("HARD_LOCK");

    ipc.emit("auth", {
      session: { user, shift },
      auth: testAuth({ unlocked: true, userId: "device-1" }),
    });

    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("HARD_LOCK");
  });

  it("does not apply a delayed sale after lock", async () => {
    const ipc = createFakeIpc();
    let locked = false;
    let resolveSale: (value: unknown) => void = () => undefined;
    ipc.setHandler("bootstrap", () =>
      locked ? testBootstrap() : unlockedBootstrap(),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("lock", () => {
      locked = true;
      return undefined;
    });
    ipc.setHandler(
      "create_sale",
      () =>
        new Promise((resolve) => {
          resolveSale = resolve;
        }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);

    const sale = store.actions.completeSale();
    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "create_sale")).toBe(
        true,
      ),
    );

    await store.actions.lock();
    resolveSale({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    });
    await sale;

    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.receipt()).not.toBeNull();
  });
});

describe("review: stock and customer state", () => {
  it("reloads product stock after a sale", async () => {
    const ipc = createFakeIpc();
    let sold = false;
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [
      testProduct({ stock: sold ? "0" : "1" }),
    ]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("create_sale", () => {
      sold = true;
      return {
        sale: testSaleView(),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();

    expect(store.state.products()[0]?.stock).toBe(0);
    store.actions.addProduct("product-1", "unit-1");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.error()).toContain("Stok");
  });

  it("resets the customer selection after a sale and on user switch", async () => {
    const ipc = createFakeIpc();
    const customerB = testCustomer({ id: "customer-2", name: "Pak Andi" });
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => [testCustomer(), customerB]);
    let lastCustomerId: string | null = null;
    ipc.setHandler("create_sale", (args) => {
      lastCustomerId = (args as { request: SaleRequestView }).request
        .customerId;
      return {
        sale: testSaleView({ settlement: "DEBT" }),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    await store.actions.completeSale();

    expect(lastCustomerId).toBe("customer-1");
    expect(store.state.selectedCustomerId()).toBeNull();

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    store.actions.setPaymentReference("Pak Andi");
    await store.actions.completeSale();

    expect(lastCustomerId).toBe("customer-2");

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectCustomer("customer-1");
    ipc.setHandler("select_user", () =>
      testUser({ id: "user-2", name: "Siti" }),
    );
    ipc.setHandler("current_shift", () =>
      testShift({ userId: "user-2", userName: "Siti" }),
    );
    await store.actions.selectUser("user-2");

    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.selectedCustomerId()).toBeNull();
  });
});

describe("review: settings and sync counts", () => {
  it("loads persisted local settings during bootstrap", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("local_settings", () =>
      testSettings({ paperSize: "MM58", autoPrint: true }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.settings().paperSize).toBe("MM58");
    expect(store.state.settings().autoPrint).toBe(true);
    expect(
      ipc.calls.filter((call) => call.command === "local_settings"),
    ).toHaveLength(1);

    ipc.setHandler("local_settings", () =>
      testSettings({ paperSize: "MM80", autoPrint: false }),
    );
    ipc.setHandler("update_settings", () =>
      testSettings({ paperSize: "MM80", autoPrint: false }),
    );
    await store.actions.updateSettings({
      paperSize: "MM80",
      autoPrint: false,
    });
    await store.actions.refresh();

    expect(store.state.settings().paperSize).toBe("MM80");
    expect(store.state.settings().autoPrint).toBe(false);
  });

  it("does not add a second queue delta after the sale event", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("sync_status", () =>
      testSyncStatus({ accepted: 1, pending: 0 }),
    );
    ipc.setHandler("create_sale", () => {
      ipc.emit("sync", {
        status: testSyncStatus({ accepted: 1, pending: 0 }),
      });
      return {
        sale: testSaleView(),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();

    expect(store.state.queue().accepted).toBe(1);
    expect(store.state.queue().pending).toBe(0);
  });
});

describe("review: pending order scoping and storage fallback", () => {
  it("does not reuse or overwrite another cashier's pending id", async () => {
    const ipc = createFakeIpc();
    let bootstrap = unlockedBootstrap();
    ipc.setHandler("bootstrap", () => bootstrap);
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    let attempts = 0;
    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      attempts += 1;
      if (attempts <= 2) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView({ clientOrderId: request.clientOrderId ?? "new" }),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();

    const keyA = pendingOrderStorageKey("user-1", "shift-1");
    const idA = JSON.parse(localStorage.getItem(keyA) ?? "{}")
      .clientOrderId as string;
    expect(idA).toBeTruthy();

    const userB = testUser({ id: "user-2", name: "Siti" });
    bootstrap = unlockedBootstrap({
      session: {
        user: userB,
        shift: testShift({
          userId: "user-2",
          userName: "Siti",
        }),
      },
      users: [userB],
    });
    ipc.setHandler("select_user", () => userB);
    ipc.setHandler("current_shift", () =>
      testShift({ userId: "user-2", userName: "Siti" }),
    );
    await store.actions.selectUser("user-2");
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();

    const keyB = pendingOrderStorageKey("user-2", "shift-1");
    const idB = JSON.parse(localStorage.getItem(keyB) ?? "{}")
      .clientOrderId as string;
    expect(idB).toBeTruthy();
    expect(idB).not.toBe(idA);
    expect(JSON.parse(localStorage.getItem(keyA) ?? "{}").clientOrderId).toBe(
      idA,
    );
  });

  it("falls back to memory when localStorage writes fail", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: {
          user: testUser({ id: "user-mem" }),
          shift: testShift({ id: "shift-mem", userId: "user-mem" }),
        },
        users: [testUser({ id: "user-mem" })],
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    let attempts = 0;
    const ids: Array<string | null> = [];
    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      ids.push(request.clientOrderId);
      attempts += 1;
      if (attempts === 1) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView(),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-MEM");
    const failingStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {
        throw new Error("quota exceeded");
      },
    } as unknown as Storage;
    vi.stubGlobal("localStorage", failingStorage);

    try {
      await store.actions.completeSale();
      await store.actions.completeSale();
    } finally {
      vi.unstubAllGlobals();
    }

    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(store.state.screen()).toBe("RECEIPT");
  });
});

describe("review: catalog failures and blocked state", () => {
  it("surfaces a startup product reload failure", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => {
      throw new IpcError("DB_QUERY_FAILED", "catalog down", true);
    });
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.error()).toBe("catalog down");
    expect(store.state.errorCode()).toBe("DB_QUERY_FAILED");
  });

  it("surfaces a product reload failure after catalog sync", async () => {
    const ipc = createFakeIpc();
    let failProducts = false;
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => {
      if (failProducts) {
        throw new IpcError("DB_QUERY_FAILED", "price refresh failed", true);
      }
      return [testProduct()];
    });
    ipc.setHandler("customers", () => []);
    ipc.setHandler("catalog_sync", () => ({
      applied: true,
      products: 1,
      categories: 1,
      stockBalances: 1,
      customers: 0,
      warnings: [],
      serverTime: "2026-12-11T10:00:00.000Z",
    }));

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    failProducts = true;
    const outcome = await store.actions.catalogSync();

    expect(outcome).toBeNull();
    expect(store.state.error()).toBe("price refresh failed");
    expect(store.state.errorCode()).toBe("DB_QUERY_FAILED");
  });

  it("routes BLOCKED with an active device to the hard-lock screen", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceStatus: "ACTIVE",
        state: {
          connection: "ONLINE",
          posState: "BLOCKED",
          reason: "unlock attempts exhausted",
        },
      }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();

    expect(store.state.screen()).toBe("HARD_LOCK");
    expect(store.state.session()).toBeNull();
  });
});

describe("review: cleanup and retry", () => {
  it("does not change state after stop and cleans up partial subscriptions", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.failListen("sale");

    const store = createPosStore({ ipc });
    const stop = await store.actions.start();
    expect(store.state.screen()).toBe("SELL");

    ipc.emit("state", {
      connection: "OFFLINE",
      posState: "OFFLINE",
      reason: "before stop",
    });
    expect(store.state.posState()).toBe("OFFLINE");

    stop();
    ipc.emit("state", {
      connection: "ONLINE",
      posState: "ONLINE",
      reason: "after stop",
    });

    expect(store.state.posState()).toBe("OFFLINE");
    expect(store.state.stateReason()).toBe("before stop");
  });

  it("returns the active cleanup when start is called twice and can restart", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    const first = await store.actions.start();
    const second = await store.actions.start();
    expect(second).toBe(first);

    second();
    ipc.emit("state", {
      connection: "OFFLINE",
      posState: "OFFLINE",
      reason: "after stop",
    });
    expect(store.state.posState()).toBe("ONLINE");

    const restarted = await store.actions.start();
    ipc.emit("state", {
      connection: "OFFLINE",
      posState: "OFFLINE",
      reason: "after restart",
    });
    expect(store.state.posState()).toBe("OFFLINE");
    restarted();
  });
});

describe("review 2: cashier switch clears sale state", () => {
  it("clears A's cart, customer, payment, and receipt when selecting B", async () => {
    const { ipc, store } = await sellingStore();
    const stop = await store.actions.start();
    const userB = testUser({ id: "user-2", name: "Siti" });
    const shiftB = testShift({ userId: "user-2", userName: "Siti" });
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({ settlement: "DEBT" }),
      duplicate: false,
      synced: true,
    }));
    ipc.setHandler("select_user", () => {
      ipc.emit("auth", {
        session: { user: userB, shift: shiftB },
        auth: testAuth({ unlocked: true, userId: "device-1" }),
      });
      return userB;
    });
    ipc.setHandler("current_shift", () => shiftB);

    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    await store.actions.completeSale();
    expect(store.state.receipt()).not.toBeNull();

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");

    await store.actions.selectUser("user-2");

    expect(store.state.session()?.id).toBe("user-2");
    expect(store.state.screen()).toBe("SELL");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.selectedCustomerId()).toBeNull();
    expect(store.state.paymentMethod()).toBeNull();
    expect(store.state.receipt()).toBeNull();
    stop();
  });
});

describe("review 2: hard lock and refresh gating", () => {
  it("does not apply a delayed sale after hard lock", async () => {
    const ipc = createFakeIpc();
    let resolveSale: (value: unknown) => void = () => undefined;
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler(
      "create_sale",
      () =>
        new Promise((resolve) => {
          resolveSale = resolve;
        }),
    );

    const store = createPosStore({ ipc });
    const stop = await store.actions.start();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);

    const sale = store.actions.completeSale();
    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "create_sale")).toBe(
        true,
      ),
    );

    ipc.emit("state", {
      connection: "LOCKED",
      posState: "HARD_LOCK",
      reason: "offline authorization expired",
    });
    resolveSale({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    });
    await sale;

    expect(store.state.screen()).toBe("HARD_LOCK");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.receipt()).not.toBeNull();
    stop();
  });

  it("discards a bootstrap snapshot that resolves after lock", async () => {
    const { ipc, store } = await sellingStore();
    let calls = 0;
    let resolveBootstrap: (value: unknown) => void = () => undefined;
    ipc.setHandler("bootstrap", () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveBootstrap = resolve;
        });
      }
      return testBootstrap({ auth: testAuth({ unlocked: true }) });
    });
    ipc.setHandler("lock", () => undefined);

    const delayedRefresh = store.actions.refresh();
    await vi.waitFor(() => expect(resolveBootstrap).toBeDefined());

    await store.actions.lock();
    resolveBootstrap(unlockedBootstrap());
    await delayedRefresh;

    expect(store.state.session()).toBeNull();
    expect(store.state.screen()).toBe("LOCK");
  });
});

describe("review 2: pending order conflicts", () => {
  it("refuses a different server-first cart until the pending sale is retried", async () => {
    const { ipc, store } = await sellingStore();
    const key = pendingOrderStorageKey("user-1", "shift-1");
    let attempts = 0;
    const ids: Array<string | null> = [];
    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      ids.push(request.clientOrderId);
      attempts += 1;
      if (attempts === 1) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView({ settlement: "QRIS" }),
        duplicate: false,
        synced: true,
      };
    });

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();
    const pendingId = JSON.parse(localStorage.getItem(key) ?? "{}")
      .clientOrderId as string;
    expect(store.state.pendingOrder()?.clientOrderId).toBe(pendingId);

    store.actions.setPaymentReference("QRIS-B");
    await store.actions.completeSale();
    expect(store.state.errorCode()).toBe("PENDING_ORDER_CONFLICT");
    expect(attempts).toBe(1);
    expect(store.state.pendingOrder()?.clientOrderId).toBe(pendingId);
    expect(JSON.parse(localStorage.getItem(key) ?? "{}").clientOrderId).toBe(
      pendingId,
    );

    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();
    expect(ids[1]).toBe(pendingId);
    expect(localStorage.getItem(key)).toBeNull();
    expect(store.state.pendingOrder()).toBeNull();
  });

  it("allows a new cart after explicitly discarding the pending sale", async () => {
    const { ipc, store } = await sellingStore();
    const key = pendingOrderStorageKey("user-1", "shift-1");
    let attempts = 0;
    const ids: Array<string | null> = [];
    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      ids.push(request.clientOrderId);
      attempts += 1;
      if (attempts === 1) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView({ settlement: "QRIS" }),
        duplicate: false,
        synced: true,
      };
    });

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();
    const pendingId = JSON.parse(localStorage.getItem(key) ?? "{}")
      .clientOrderId as string;

    store.actions.discardPendingOrder();
    expect(store.state.pendingOrder()).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();

    store.actions.setPaymentReference("QRIS-B");
    await store.actions.completeSale();
    expect(store.state.error()).toBeNull();
    expect(ids[1]).toBeTruthy();
    expect(ids[1]).not.toBe(pendingId);
  });
});

describe("review 2: pending storage memory and removal failures", () => {
  it("prefers memory after a write failure and ignores stale stored ids", async () => {
    const ipc = createFakeIpc();
    const user = testUser({ id: "user-mem2" });
    const shift = testShift({ id: "shift-mem2", userId: "user-mem2" });
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: { user, shift },
        users: [user],
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const ids: Array<string | null> = [];
    let attempts = 0;
    ipc.setHandler("create_sale", (args) => {
      const request = (args as { request: SaleRequestView }).request;
      ids.push(request.clientOrderId);
      attempts += 1;
      if (attempts <= 2) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView(),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();

    const key = pendingOrderStorageKey("user-mem2", "shift-mem2");
    const storedX = localStorage.getItem(key);
    const brokenStorage = {
      getItem: (name: string) => (name === key ? storedX : null),
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {
        throw new Error("quota exceeded");
      },
    } as unknown as Storage;
    vi.stubGlobal("localStorage", brokenStorage);

    try {
      store.actions.discardPendingOrder();
      store.actions.setPaymentReference("QRIS-B");
      await store.actions.completeSale();
      await store.actions.completeSale();
    } finally {
      vi.unstubAllGlobals();
    }

    const idB = ids[1];
    expect(idB).toBeTruthy();
    expect(idB).not.toBe(JSON.parse(storedX ?? "{}").clientOrderId);
    expect(ids[2]).toBe(idB);
  });
});

describe("review 2: lock preserves sale state", () => {
  it("keeps cart, receipt, and customer across lock and unlock", async () => {
    const ipc = createFakeIpc();
    let locked = false;
    ipc.setHandler("bootstrap", () =>
      locked ? testBootstrap() : unlockedBootstrap(),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => [testCustomer()]);
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    }));
    ipc.setHandler("lock", () => {
      locked = true;
      return undefined;
    });
    ipc.setHandler("unlock", () => {
      locked = false;
      return {
        unlocked: true,
        failedAttempts: 0,
        attemptsRemaining: 10,
        lockedUntil: null,
        supportRequired: false,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();
    expect(store.state.receipt()).not.toBeNull();

    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");

    await store.actions.lock();
    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.cart()).toHaveLength(1);
    expect(store.state.selectedCustomerId()).toBe("customer-1");
    expect(store.state.receipt()).not.toBeNull();

    await store.actions.unlock("1234");
    expect(store.state.screen()).toBe("SELL");
    expect(store.state.cart()).toHaveLength(1);
    expect(store.state.selectedCustomerId()).toBe("customer-1");
    expect(store.state.receipt()).not.toBeNull();
  });
});

describe("review 2: duplicate customer names", () => {
  it("uses the selected customer id when names collide and clears the reference", async () => {
    const ipc = createFakeIpc();
    const first = testCustomer({ id: "customer-1", name: "Sama" });
    const second = testCustomer({ id: "customer-2", name: "Sama" });
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => [first, second]);
    let lastCustomerId: string | null = null;
    ipc.setHandler("create_sale", (args) => {
      lastCustomerId = (args as { request: SaleRequestView }).request
        .customerId;
      return {
        sale: testSaleView({ settlement: "DEBT" }),
        duplicate: false,
        synced: true,
      };
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-2");
    await store.actions.completeSale();

    expect(lastCustomerId).toBe("customer-2");

    store.actions.selectCustomer("customer-1");
    expect(store.state.paymentReference()).toBe("Sama");
    store.actions.selectCustomer(null);
    expect(store.state.selectedCustomerId()).toBeNull();
    expect(store.state.paymentReference()).toBe("");

    store.actions.selectCustomer("customer-1");
    store.actions.setPaymentReference("Berbeda");
    expect(store.state.selectedCustomerId()).toBeNull();
  });
});

describe("review 3: locked sale results", () => {
  async function deferredSale(
    synced: boolean,
    saleOverrides: Parameters<typeof testSaleView>[0] = {},
  ) {
    const ipc = createFakeIpc();
    let locked = false;
    let sold = false;
    let productCalls = 0;
    let syncCalls = 0;
    let resolveSale: (value: unknown) => void = () => undefined;
    ipc.setHandler("bootstrap", () => {
      if (locked) return testBootstrap({ auth: testAuth() });
      if (sold) {
        return unlockedBootstrap({
          sync: testSyncStatus(
            synced
              ? { connection: "ONLINE", accepted: 7, pending: 0 }
              : { connection: "ONLINE", accepted: 0, pending: 1 },
          ),
        });
      }
      return unlockedBootstrap();
    });
    ipc.setHandler("products", () => {
      productCalls += 1;
      if (locked) {
        throw new IpcError("SESSION_LOCKED", "terminal locked", false);
      }
      return [testProduct({ stock: sold ? "0" : "1" })];
    });
    ipc.setHandler("customers", () => [testCustomer()]);
    ipc.setHandler("sync_status", () => {
      syncCalls += 1;
      if (locked) {
        return testSyncStatus({
          connection: "LOCKED",
          accepted: 0,
          pending: 0,
        });
      }
      return testSyncStatus(
        synced ? { accepted: 7, pending: 0 } : { accepted: 0, pending: 1 },
      );
    });
    ipc.setHandler("lock", () => {
      locked = true;
      return undefined;
    });
    ipc.setHandler("unlock", () => {
      locked = false;
      return {
        unlocked: true,
        failedAttempts: 0,
        attemptsRemaining: 10,
        lockedUntil: null,
        supportRequired: false,
      };
    });
    ipc.setHandler(
      "create_sale",
      () =>
        new Promise((resolve) => {
          resolveSale = resolve;
        }),
    );

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    const initialProductCalls = productCalls;
    const initialSyncCalls = syncCalls;
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    store.actions.selectCustomer("customer-1");

    const sale = store.actions.completeSale();
    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "create_sale")).toBe(
        true,
      ),
    );
    await store.actions.lock();

    resolveSale({
      sale: testSaleView({
        syncState: synced ? "SYNCED" : "PENDING",
        ...saleOverrides,
      }),
      duplicate: false,
      synced,
    });
    await sale;
    sold = true;

    return {
      ipc,
      store,
      productCalls: () => productCalls,
      syncCalls: () => syncCalls,
      initialProductCalls,
      initialSyncCalls,
    };
  }

  it("applies a successful sale after lock without reloading products or sync", async () => {
    const {
      store,
      productCalls,
      syncCalls,
      initialProductCalls,
      initialSyncCalls,
    } = await deferredSale(true);

    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.selectedCustomerId()).toBeNull();
    expect(store.state.paymentMethod()).toBeNull();
    expect(store.state.receipt()?.clientOrderId).toBe(
      testSaleView().clientOrderId,
    );
    expect(store.state.sales()).toHaveLength(1);
    expect(productCalls()).toBe(initialProductCalls);
    expect(syncCalls()).toBe(initialSyncCalls);
    expect(store.state.error()).toBeNull();
    expect(store.state.errorCode()).toBeNull();
    expect(store.state.queue().accepted).toBe(4);
    expect(store.state.queue().pending).toBe(1);

    await store.actions.unlock("1234");

    expect(store.state.screen()).toBe("SELL");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.products()[0]?.stock).toBe(0);
    expect(store.state.queue().accepted).toBe(7);
    expect(store.state.queue().pending).toBe(0);
  });

  it("applies a local-first synced=false sale after lock without zeroing the queue", async () => {
    const { store, productCalls, syncCalls } = await deferredSale(false);

    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.receipt()?.pending).toBe(true);
    expect(store.state.sales()).toHaveLength(1);
    expect(store.state.error()).toBeNull();
    expect(store.state.queue().pending).toBe(1);
    expect(store.state.queue().accepted).toBe(4);
    expect(productCalls()).toBe(1);
    expect(syncCalls()).toBe(0);

    await store.actions.unlock("1234");

    expect(store.state.screen()).toBe("SELL");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.products()[0]?.stock).toBe(0);
    expect(store.state.queue().pending).toBe(1);
    expect(store.state.queue().accepted).toBe(0);
  });
});

describe("review 3: user selection failures", () => {
  async function selectedStore() {
    const { ipc, store } = await sellingStore();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    }));
    store.actions.selectPaymentMethod("CASH");
    store.actions.setCashReceived(20000);
    await store.actions.completeSale();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("HUTANG");
    store.actions.selectCustomer("customer-1");
    return { ipc, store };
  }

  it("keeps the old cashier's state when select_user fails", async () => {
    const { ipc, store } = await selectedStore();
    ipc.setHandler("select_user", () => {
      throw new IpcError("USER_DISABLED", "cashier disabled", false);
    });

    await store.actions.selectUser("user-2");

    expect(store.state.session()?.id).toBe("user-1");
    expect(store.state.cart()).toHaveLength(1);
    expect(store.state.selectedCustomerId()).toBe("customer-1");
    expect(store.state.paymentMethod()).toBe("HUTANG");
    expect(store.state.receipt()).not.toBeNull();
    expect(store.state.errorCode()).toBe("USER_DISABLED");
  });

  it("is a no-op when selecting the current user", async () => {
    const { ipc, store } = await selectedStore();
    const callsBefore = ipc.calls.filter(
      (call) => call.command === "select_user",
    ).length;

    await store.actions.selectUser("user-1");

    expect(
      ipc.calls.filter((call) => call.command === "select_user"),
    ).toHaveLength(callsBefore);
    expect(store.state.session()?.id).toBe("user-1");
    expect(store.state.cart()).toHaveLength(1);
    expect(store.state.selectedCustomerId()).toBe("customer-1");
    expect(store.state.receipt()).not.toBeNull();
  });
});

describe("review 3: durable pending tombstones", () => {
  it("ignores a stale id in a fresh store when removeItem fails but setItem works", async () => {
    const ipc = createFakeIpc();
    const user = testUser({ id: "user-tomb" });
    const shift = testShift({ id: "shift-tomb", userId: "user-tomb" });
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: { user, shift },
        users: [user],
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("create_sale", () => {
      throw new IpcError("API_UNAVAILABLE", "lost response", true);
    });

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    store.actions.addProduct("product-1", "unit-1");
    store.actions.selectPaymentMethod("QRIS");
    store.actions.setPaymentReference("QRIS-A");
    await store.actions.completeSale();

    const key = pendingOrderStorageKey("user-tomb", "shift-tomb");
    const staleRaw = localStorage.getItem(key);
    const staleId = JSON.parse(staleRaw ?? "{}").clientOrderId as string;
    expect(staleId).toBeTruthy();

    let stored = staleRaw;
    const removeFails = {
      getItem: (name: string) => (name === key ? stored : null),
      setItem: (name: string, value: string) => {
        if (name === key) stored = value;
      },
      removeItem: () => {
        throw new Error("remove blocked");
      },
    } as unknown as Storage;
    vi.stubGlobal("localStorage", removeFails);

    try {
      store.actions.discardPendingOrder();
      expect(stored).not.toBeNull();
      expect(stored).not.toBe(staleRaw);

      vi.resetModules();
      const fresh = await import("./store");
      const freshStore = fresh.createPosStore({ ipc });
      await freshStore.actions.refresh();

      expect(freshStore.state.pendingOrder()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("review 4: locked sync snapshots", () => {
  it("preserves the queue and catalog on a locked bootstrap", async () => {
    const ipc = createFakeIpc();
    let productCalls = 0;
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => {
      productCalls += 1;
      return [testProduct({ stock: "1" })];
    });
    ipc.setHandler("customers", () => [testCustomer()]);

    const store = createPosStore({ ipc });
    await store.actions.refresh();
    expect(store.state.queue().accepted).toBe(4);
    expect(store.state.queue().pending).toBe(1);
    expect(store.state.products()[0]?.stock).toBe(1);

    ipc.emit("state", {
      connection: "LOCKED",
      posState: "HARD_LOCK",
      reason: "offline authorization expired",
    });
    const callsBefore = productCalls;

    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        state: { connection: "LOCKED", posState: "LOCK", reason: "locked" },
        sync: testSyncStatus({
          connection: "LOCKED",
          accepted: 0,
          pending: 0,
        }),
      }),
    );
    await store.actions.refresh();

    expect(store.state.queue().accepted).toBe(4);
    expect(store.state.queue().pending).toBe(1);
    expect(store.state.products()[0]?.stock).toBe(1);
    expect(store.state.customers()).toHaveLength(1);
    expect(productCalls).toBe(callsBefore);
  });

  it("ignores a locked zero sync event and applies the unlocked one", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);

    const store = createPosStore({ ipc });
    const stop = await store.actions.start();
    expect(store.state.queue().accepted).toBe(4);
    expect(store.state.queue().pending).toBe(1);

    ipc.emit("state", {
      connection: "LOCKED",
      posState: "LOCK",
      reason: "locked",
    });
    ipc.emit("auth", {
      session: null,
      auth: testAuth({ unlocked: false }),
    });
    ipc.emit("sync", {
      status: testSyncStatus({
        connection: "LOCKED",
        accepted: 0,
        pending: 0,
      }),
    });

    expect(store.state.queue().accepted).toBe(4);
    expect(store.state.queue().pending).toBe(1);

    ipc.emit("state", {
      connection: "ONLINE",
      posState: "ONLINE",
      reason: null,
    });
    ipc.emit("sync", {
      status: testSyncStatus({
        connection: "ONLINE",
        accepted: 7,
        pending: 0,
      }),
    });

    expect(store.state.queue().accepted).toBe(7);
    expect(store.state.queue().pending).toBe(0);
    stop();
  });
});
