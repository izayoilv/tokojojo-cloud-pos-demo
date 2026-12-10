// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import type { AppBootstrap } from "../lib/bindings/AppBootstrap";
import type { SaleRequestView } from "../lib/bindings/SaleRequestView";
import { IpcError } from "../lib/ipc";
import { createPosStore, PENDING_ORDER_STORAGE_KEY } from "./store";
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
    expect(commands).not.toContain("pos_users");
  });

  it("selects the first local user when bootstrap has none selected", async () => {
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

    expect(store.state.session()?.id).toBe("user-1");
    expect(store.state.screen()).toBe("OPEN_SHIFT");
    expect(
      ipc.calls.find((call) => call.command === "select_user")?.args,
    ).toEqual({ id: "user-1" });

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
        expect(localStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toContain(
          request.clientOrderId,
        );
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
    expect(localStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toContain(first!);

    await store.actions.completeSale();

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(first);
    expect(localStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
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
    expect(localStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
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
    expect(localStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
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
    expect(store.state.sales()[0]?.invoice).toBe("sale-1");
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
