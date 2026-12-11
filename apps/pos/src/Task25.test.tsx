// @vitest-environment happy-dom
import { PreferencesProvider, ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { PosProvider } from "./app/PosProvider";
import { createPosStore } from "./app/store";
import {
  createFakeIpc,
  type FakeIpc,
  testAuth,
  testBootstrap,
  testProduct,
  testSaleView,
  testSettings,
  testShift,
  testSyncStatus,
  testUser,
} from "./app/testIpc";
import { IpcError } from "./lib/ipc";

const printMock = vi.hoisted(() => vi.fn());
vi.mock("./lib/print", () => ({
  printReceiptHtml: printMock,
}));

const click = (element: Element) => {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );
};

const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(label),
  );

const inputByLabel = (root: HTMLElement, label: string) =>
  root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

let dispose: (() => void) | undefined;

function mount(ipc: FakeIpc) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = createPosStore({ ipc });

  dispose = render(
    () => (
      <PreferencesProvider defaultTheme="light">
        <ToastProvider>
          <PosProvider store={store}>
            <App />
          </PosProvider>
        </ToastProvider>
      </PreferencesProvider>
    ),
    root,
  );

  return { root, store };
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  window.localStorage.clear();
  printMock.mockReset();
});

function unlockedBootstrap(overrides = {}) {
  const user = testUser();
  return testBootstrap({
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    auth: testAuth({ unlocked: true, userId: "device-1" }),
    session: { user, shift: testShift() },
    users: [user],
    connection: "ONLINE",
    state: { connection: "ONLINE", posState: "ONLINE", reason: null },
    sync: testSyncStatus({ connection: "ONLINE" }),
    ...overrides,
  });
}

const queueStatus = (overrides = {}) =>
  testSyncStatus({
    connection: "ONLINE",
    lastSyncAt: "2026-12-11T10:00:00.000Z",
    pending: 2,
    accepted: 3,
    duplicate: 1,
    flagged: 1,
    rejected: 1,
    quarantine: [{ itemType: "SALE", itemId: "sale-q", reason: "stok" }],
    rejectedItems: [{ itemId: "sale-r", code: "REJECTED", message: "ditolak" }],
    queueWarning: true,
    queueBlocked: false,
    offlineExpiresAt: "2026-12-18T10:00:00.000Z",
    graceUntil: "2026-12-25T10:00:00.000Z",
    ...overrides,
  });

async function openSync(ipc: FakeIpc) {
  ipc.setHandler("bootstrap", () => unlockedBootstrap({ sync: queueStatus() }));
  ipc.setHandler("products", () => [testProduct()]);
  ipc.setHandler("customers", () => []);
  ipc.setHandler("sales", () => ({ items: [], total: 0 }));
  const { root, store } = mount(ipc);
  await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
  store.actions.go("SYNC");
  await vi.waitFor(() => expect(store.state.screen()).toBe("SYNC"));
  return { root, store };
}

describe("sync screen", () => {
  it("renders live queue stats, quarantine, rejected items, warnings, and renewals", async () => {
    const ipc = createFakeIpc();
    const { root } = await openSync(ipc);

    for (const text of [
      "Antrean",
      "Diterima",
      "Duplikat",
      "Ditandai",
      "Ditolak",
    ]) {
      expect(root.textContent).toContain(text);
    }
    expect(root.textContent).toContain("sale-q");
    expect(root.textContent).toContain("stok");
    expect(root.textContent).toContain("sale-r");
    expect(root.textContent).toContain("ditolak");
    expect(root.textContent).toContain("mendekati batas");
    expect(root.textContent).toContain("Perpanjangan offline");
    expect(root.textContent).toContain("Masa tenggang");
  });

  it("runs syncNow and reports the accepted delta from IPC", async () => {
    const ipc = createFakeIpc();
    const { root } = await openSync(ipc);
    ipc.setHandler("sync_now", () =>
      queueStatus({ accepted: 5, pending: 0, queueWarning: false }),
    );

    click(findButton(root, "Sinkron sekarang")!);

    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "sync_now")).toBe(true),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain("2 transaksi diterima"),
    );
  });

  it("shows a typed syncNow failure without claiming success", async () => {
    const ipc = createFakeIpc();
    const { root } = await openSync(ipc);
    ipc.setHandler("sync_now", () => {
      throw new IpcError("API_UNAVAILABLE", "Server tidak tersedia", true);
    });

    click(findButton(root, "Sinkron sekarang")!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain("Server tidak tersedia"),
    );
    expect(root.textContent).not.toContain("transaksi diterima");
  });

  it("retries quarantine without an admin gate and shows errors", async () => {
    const ipc = createFakeIpc();
    const { root, store } = await openSync(ipc);
    expect(store.state.session()?.role).toBe("CASHIER");
    ipc.setHandler("retry_quarantine", () =>
      queueStatus({
        quarantine: [],
        pending: 1,
        queueWarning: false,
      }),
    );

    click(findButton(root, "Coba ulang")!);
    await vi.waitFor(() =>
      expect(
        ipc.calls.some((call) => call.command === "retry_quarantine"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain("dikembalikan ke antrean"),
    );

    ipc.setHandler("sync_status", () => queueStatus());
    await store.actions.syncStatus();
    await vi.waitFor(() =>
      expect(findButton(root, "Coba ulang")).toBeDefined(),
    );
    ipc.setHandler("retry_quarantine", () => {
      throw new IpcError("API_UNAVAILABLE", "Karantina gagal", true);
    });
    click(findButton(root, "Coba ulang")!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Karantina gagal"),
    );
  });

  it("disables actions offline and while locked", async () => {
    const offline = createFakeIpc();
    offline.setHandler("bootstrap", () =>
      unlockedBootstrap({
        connection: "OFFLINE",
        state: { connection: "OFFLINE", posState: "OFFLINE", reason: null },
        sync: queueStatus({ connection: "OFFLINE" }),
      }),
    );
    offline.setHandler("products", () => [testProduct()]);
    offline.setHandler("customers", () => []);
    offline.setHandler("sales", () => ({ items: [], total: 0 }));
    const first = mount(offline);
    await vi.waitFor(() => expect(first.store.state.screen()).toBe("SELL"));
    first.store.actions.go("SYNC");
    await vi.waitFor(() => expect(first.store.state.screen()).toBe("SYNC"));
    expect(
      (findButton(first.root, "Sinkron sekarang") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (findButton(first.root, "Coba ulang") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(first.root.textContent).toContain("membutuhkan koneksi online");

    dispose?.();
    dispose = undefined;
    document.body.innerHTML = "";

    const locked = createFakeIpc();
    locked.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "HARD_LOCK",
          reason: "offline authorization expired",
        },
        sync: queueStatus({ connection: "LOCKED" }),
      }),
    );
    const second = mount(locked);
    await vi.waitFor(() =>
      expect(second.store.state.screen()).toBe("HARD_LOCK"),
    );
    second.store.actions.go("SYNC");
    await vi.waitFor(() => expect(second.store.state.screen()).toBe("SYNC"));
    expect(
      (findButton(second.root, "Sinkron sekarang") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("hard lock live queue", () => {
  it("renders the real queue when HARD_LOCK still has an unlocked DB", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "HARD_LOCK",
          reason: "offline authorization expired",
        },
        sync: queueStatus({
          connection: "LOCKED",
          pending: 2,
          lastSyncAt: "2026-12-11T10:00:00.000Z",
        }),
      }),
    );
    ipc.setHandler("sales", () => ({ items: [], total: 0 }));

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));
    await vi.waitFor(() => expect(store.state.queue().pending).toBe(2));

    expect(root.textContent).toContain("2 transaksi");
    expect(root.textContent).toContain("11 Des 2026");

    store.actions.go("SYNC");
    await vi.waitFor(() => expect(store.state.screen()).toBe("SYNC"));
    expect(root.textContent).toContain("2 transaksi siap dikirim");
    expect(root.textContent).toContain("11 Des 2026");
  });

  it("applies a live sync event while HARD_LOCK is unlocked", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "HARD_LOCK",
          reason: "offline authorization expired",
        },
        sync: queueStatus({ connection: "LOCKED", pending: 1 }),
      }),
    );
    ipc.setHandler("sales", () => ({ items: [], total: 0 }));
    const { store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));

    ipc.emit("sync", {
      status: queueStatus({
        connection: "LOCKED",
        pending: 3,
        lastSyncAt: "2026-12-11T11:00:00.000Z",
      }),
    });

    expect(store.state.queue().pending).toBe(3);
    expect(store.state.queue().lastSyncAt).toBe("2026-12-11T11:00:00.000Z");
  });

  it("does not apply an auth-locked zero snapshot", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: false }),
        state: {
          connection: "LOCKED",
          posState: "HARD_LOCK",
          reason: "session locked",
        },
        sync: queueStatus({ connection: "LOCKED", pending: 0 }),
      }),
    );
    const { store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));
    const before = store.state.queue().accepted;

    const stop = await store.actions.start();
    ipc.emit("sync", {
      status: queueStatus({
        connection: "LOCKED",
        pending: 0,
        accepted: 0,
      }),
    });

    expect(store.state.queue().pending).toBe(0);
    expect(store.state.queue().accepted).toBe(before);
    stop();
  });
});

const receiptView = (
  localNo: string,
  invoiceNo: string | null,
  html: string,
  paperSize: "MM58" | "MM80" = "MM80",
) => ({
  receipt: {
    localNo,
    invoiceNo,
    store: null,
    receiptSettings: {
      paperSize,
      showPrice: true,
      footerText: null,
      autoPrint: false,
      updatedAt: null,
    },
    items: [],
    payments: [],
    subtotal: "20000",
    discount: "0",
    totalAmount: "20000",
    refundedAmount: "0",
    paid: "20000",
    change: "0",
    outstanding: null,
    settlement: "MIXED",
    source: "ONLINE",
    status: "COMPLETED",
    syncState: "SYNCED",
    customerName: null,
    cashierName: "Dewi Lestari",
    clientCreatedAt: "2026-12-11T10:00:00.000Z",
    createdAt: "2026-12-11T10:00:00.000Z",
    serverReceivedAt: "2026-12-11T10:00:00.000Z",
  },
  document: {
    text: "STRUK",
    html,
    paperSize,
    autoPrint: false,
  },
});

describe("history screen", () => {
  const pendingSale = testSaleView({
    clientOrderId: "sale-pending",
    localNo: "POS-12",
    invoiceNo: null,
    syncState: "PENDING",
    source: "GRACE",
    settlement: "DEBT",
    outstanding: "5000",
    customerName: "Warung Bu Sari",
    totalAmount: "20000",
  });
  const syncedSale = testSaleView({
    clientOrderId: "sale-synced",
    localNo: "POS-13",
    invoiceNo: "INV/2026/12/00013",
    syncState: "SYNCED",
    source: "ONLINE",
    settlement: "MIXED",
    outstanding: null,
  });

  async function openHistory(ipc: FakeIpc) {
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("HISTORY");
    await vi.waitFor(() => expect(store.state.screen()).toBe("HISTORY"));
    return { root, store };
  }

  it("shows local numbers, invoices, sync/source/settlement, outstanding, and flags", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("sales", () => ({
      items: [pendingSale, syncedSale],
      total: 2,
    }));
    const { root, store } = await openHistory(ipc);
    await vi.waitFor(() => expect(root.textContent).toContain("POS-12"));

    expect(root.textContent).toContain("POS-13");
    expect(root.textContent).toContain("INV/2026/12/00013");
    expect(root.textContent).toContain("Menunggu");
    expect(root.textContent).toContain("Sinkron");
    expect(root.textContent).toContain("GRACE");
    expect(root.textContent).toContain("Hutang");

    click(root.querySelector('[data-sale-id="sale-pending"]')!);
    await vi.waitFor(() => expect(root.textContent).toContain("Sisa hutang"));
    expect(root.textContent).toContain("Rp 5.000");
    expect(root.textContent).toContain("ditandai");
    expect(findButton(root, "Retur")).toBeUndefined();
    expect(findButton(root, "Void")).toBeUndefined();
    expect(root.textContent).not.toContain("Retur/void");
    expect(store.state.sales()).toHaveLength(2);
  });

  it("passes filters and pagination to the sales IPC", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("sales", () => ({ items: [syncedSale], total: 45 }));
    const { root, store } = await openHistory(ipc);
    await vi.waitFor(() => expect(store.state.sales()).toHaveLength(1));
    await vi.waitFor(() =>
      expect(
        (findButton(root, "Terapkan filter") as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    const search = inputByLabel(root, "Cari transaksi")!;
    const from = inputByLabel(root, "Dari tanggal")!;
    const to = inputByLabel(root, "Sampai tanggal")!;
    setInput(search, "Budi");
    setInput(from, "2026-12-01");
    setInput(to, "2026-12-11");
    expect(search.value).toBe("Budi");
    expect(from.value).toBe("2026-12-01");
    expect(to.value).toBe("2026-12-11");
    click(findButton(root, "Terapkan filter")!);

    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "sales")
        .at(-1);
      expect(call?.args).toEqual({
        filter: {
          search: "Budi",
          from: "2026-12-01",
          to: "2026-12-11",
          limit: 20,
          offset: 0,
        },
      });
    });

    await vi.waitFor(() =>
      expect(
        (findButton(root, "Berikutnya") as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    click(findButton(root, "Berikutnya")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "sales")
        .at(-1);
      expect(call?.args).toEqual({
        filter: {
          search: "Budi",
          from: "2026-12-01",
          to: "2026-12-11",
          limit: 20,
          offset: 20,
        },
      });
    });
    expect(store.state.salesTotal()).toBe(45);
  });

  it("reprints through the receipt command and print helper", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("sales", () => ({ items: [syncedSale], total: 1 }));
    ipc.setHandler("receipt", () => ({
      receipt: {
        localNo: "POS-13",
        invoiceNo: "INV/2026/12/00013",
        store: null,
        receiptSettings: {
          paperSize: "MM58",
          showPrice: true,
          footerText: null,
          autoPrint: false,
          updatedAt: null,
        },
        items: [],
        payments: [],
        subtotal: "20000",
        discount: "0",
        totalAmount: "20000",
        refundedAmount: "0",
        paid: "20000",
        change: "0",
        outstanding: null,
        settlement: "MIXED",
        source: "ONLINE",
        status: "COMPLETED",
        syncState: "SYNCED",
        customerName: null,
        cashierName: "Dewi Lestari",
        clientCreatedAt: "2026-12-11T10:00:00.000Z",
        createdAt: "2026-12-11T10:00:00.000Z",
        serverReceivedAt: "2026-12-11T10:00:00.000Z",
      },
      document: {
        text: "STRUK",
        html: "<html><body>REPRINT</body></html>",
        paperSize: "MM80",
        autoPrint: false,
      },
    }));
    const { root } = await openHistory(ipc);
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-synced"]')).not.toBeNull(),
    );

    click(root.querySelector('[data-sale-id="sale-synced"]')!);
    click(findButton(root, "Cetak")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Cetak ulang struk"),
    );
    expect(document.body.textContent).toContain("No. Lokal: POS-13");
    expect(document.body.textContent).toContain("Invoice: INV/2026/12/00013");
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('[aria-label="Pratinjau struk MM58"]'),
      ).not.toBeNull(),
    );
    click(findButton(document.body as HTMLElement, "Siapkan struk")!);

    await vi.waitFor(() =>
      expect(printMock).toHaveBeenCalledWith(
        "<html><body>REPRINT</body></html>",
      ),
    );
  });

  it("ignores a late receipt load after switching reprint targets", async () => {
    const ipc = createFakeIpc();
    const saleA = testSaleView({
      clientOrderId: "sale-a",
      localNo: "POS-A",
      invoiceNo: null,
    });
    const saleB = testSaleView({
      clientOrderId: "sale-b",
      localNo: "POS-B",
      invoiceNo: "INV/B",
    });
    ipc.setHandler("sales", () => ({ items: [saleA, saleB], total: 2 }));
    const resolvers = new Map<string, (value: unknown) => void>();
    ipc.setHandler(
      "receipt",
      (args) =>
        new Promise((resolve) => {
          const id = (args as { clientOrderId: string }).clientOrderId;
          resolvers.set(id, resolve);
        }),
    );
    const { root } = await openHistory(ipc);
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-a"]')).not.toBeNull(),
    );

    click(root.querySelector('[data-sale-id="sale-a"]')!);
    click(findButton(root, "Cetak")!);
    await vi.waitFor(() => expect(resolvers.has("sale-a")).toBe(true));
    click(document.querySelector('[aria-label="Tutup"]')!);

    click(root.querySelector('[data-sale-id="sale-b"]')!);
    click(findButton(root, "Cetak")!);
    await vi.waitFor(() => expect(resolvers.has("sale-b")).toBe(true));

    resolvers.get("sale-a")!(receiptView("POS-A", null, "<html>A</html>"));
    await Promise.resolve();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain("POS-A");

    resolvers.get("sale-b")!(
      receiptView("POS-B", "INV/B", "<html>B</html>", "MM58"),
    );
    await vi.waitFor(() =>
      expect(dialog.textContent).toContain("No. Lokal: POS-B"),
    );
    expect(dialog.textContent).toContain("Invoice: INV/B");
    await vi.waitFor(() =>
      expect(
        dialog.querySelector('[aria-label="Pratinjau struk MM58"]'),
      ).not.toBeNull(),
    );
    click(findButton(document.body as HTMLElement, "Siapkan struk")!);

    await vi.waitFor(() =>
      expect(printMock).toHaveBeenCalledWith("<html>B</html>"),
    );
    expect(printMock).not.toHaveBeenCalledWith("<html>A</html>");
  });
});

describe("settings persistence", () => {
  it("persists paper, auto-print, theme, and text through update_settings", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("local_settings", () => testSettings());
    ipc.setHandler("update_settings", (args) => {
      const update = (args as { update: Record<string, unknown> }).update;
      return testSettings({
        paperSize: (update.paperSize as "MM58" | "MM80" | null) ?? "MM80",
        autoPrint: (update.autoPrint as boolean | null) ?? false,
        theme: (update.theme as "SYSTEM" | "LIGHT" | "DARK" | null) ?? "SYSTEM",
        textScale: (update.textScale as "NORMAL" | "LARGE" | null) ?? "NORMAL",
      });
    });
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));

    click(findButton(root, "58 mm")!);
    await vi.waitFor(() =>
      expect(
        ipc.calls.filter((call) => call.command === "update_settings").length,
      ).toBe(1),
    );
    click(findButton(root, "Gelap")!);
    await vi.waitFor(() =>
      expect(
        ipc.calls.filter((call) => call.command === "update_settings").length,
      ).toBe(2),
    );
    click(findButton(root, "Besar")!);
    await vi.waitFor(() =>
      expect(
        ipc.calls.filter((call) => call.command === "update_settings").length,
      ).toBe(3),
    );
    const toggles = root.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(toggles.length).toBeGreaterThan(0);
    toggles[0]!.checked = true;
    toggles[0]!.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() =>
      expect(
        ipc.calls.filter((call) => call.command === "update_settings").length,
      ).toBe(4),
    );
    const updates = ipc.calls
      .filter((call) => call.command === "update_settings")
      .map((call) => (call.args as { update: Record<string, unknown> }).update);
    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ paperSize: "MM58" }),
        expect.objectContaining({ theme: "DARK" }),
        expect.objectContaining({ textScale: "LARGE" }),
        expect.objectContaining({ autoPrint: true }),
      ]),
    );
  });

  it("shows queue diagnostics and support without secrets", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        sync: queueStatus({ queueBlocked: true }),
        supportPhone: "+62 812 0000 0000",
        supportQr: "https://support.example.test/qr",
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));

    expect(root.textContent).toContain("Antrean penuh");
    expect(root.textContent).toContain("Karantina");
    expect(root.textContent).toContain("Ditolak");
    expect(root.textContent).toContain("1 item");
    expect(root.textContent).toContain("+62 812 0000 0000");
    expect(root.textContent).toContain("https://support.example.test/qr");
    expect(root.textContent).toContain("SQLCipher");
    expect(root.textContent).not.toContain("keychain");
    expect(root.textContent).not.toContain("mailto:");
    expect(root.textContent).not.toContain("Hanya untuk demo");
  });
});

describe("settings queue counts", () => {
  it("shows rejected and quarantine totals instead of capped list lengths", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        sync: queueStatus({
          rejected: 150,
          rejectedItems: [
            { itemId: "sale-r", code: "REJECTED", message: "ditolak" },
          ],
          quarantineCount: 120,
          quarantine: [{ itemType: "SALE", itemId: "sale-q", reason: "stok" }],
        }),
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));

    expect(root.textContent).toContain("150 item");
    expect(root.textContent).toContain("120 item");
  });
});
