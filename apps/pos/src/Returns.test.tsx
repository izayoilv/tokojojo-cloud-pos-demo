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
  testSaleView,
  testShift,
  testSyncStatus,
  testUser,
} from "./app/testIpc";
import type { PendingReturnView } from "./lib/bindings/PendingReturnView";
import type { PosUserView } from "./lib/bindings/PosUserView";
import type { SaleView } from "./lib/bindings/SaleView";
import type { ShiftView } from "./lib/bindings/ShiftView";
import { IpcError } from "./lib/ipc";

const click = (element: Element) => {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );
};

const findButton = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(label),
  );

const inputByLabel = (root: ParentNode, label: string) =>
  root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

const submit = (button: Element) => {
  const form = button.closest("form");
  if (!form) {
    click(button);
    return;
  }
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
};

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const setTextarea = (element: HTMLTextAreaElement, value: string) => {
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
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
});

function bootstrap(options: {
  role?: PosUserView["role"];
  connection?: "ONLINE" | "OFFLINE";
  shift?: ShiftView | null;
}) {
  const user = testUser({
    id: options.role === "CASHIER" ? "user-1" : "owner-1",
    name: options.role === "CASHIER" ? "Dewi Lestari" : "Owner",
    role: options.role ?? "OWNER",
  });
  const connection = options.connection ?? "ONLINE";
  const shift = options.shift === undefined ? testShift() : options.shift;
  return testBootstrap({
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    auth: testAuth({ unlocked: true, userId: "device-1" }),
    session: { user, shift },
    users: [user],
    connection,
    state: {
      connection,
      posState: connection === "ONLINE" ? "ONLINE" : "OFFLINE",
      reason: null,
    },
    sync: testSyncStatus({ connection }),
  });
}

function returnedSale(overrides: Partial<SaleView> = {}): SaleView {
  return testSaleView({
    clientOrderId: "sale-1",
    localNo: "POS-1",
    serverId: "server-sale-1",
    invoiceNo: "INV-1",
    refundedAmount: "40000",
    returns: [
      {
        id: "return-1",
        returnNo: "RET-1",
        clientReturnId: null,
        reason: "rusak",
        totalRefund: "40000",
        cashRefund: "40000",
        refundMethod: "CASH",
        refundedAt: "2026-12-11T10:05:00.000Z",
        createdAt: "2026-12-11T10:05:00.000Z",
        items: [
          {
            saleItemId: "server-item-1",
            qty: "2.000",
            qtyBase: "2.000",
            refundAmount: "40000",
          },
        ],
      },
    ],
    ...overrides,
  });
}

function returnableSale(overrides: Partial<SaleView> = {}): SaleView {
  return testSaleView({
    clientOrderId: "sale-1",
    serverId: "server-sale-1",
    items: [
      {
        id: "item-1",
        productId: "product-1",
        productUnitId: "unit-1",
        sku: "SKU-1",
        productName: "Beras",
        unitName: "Karung",
        qty: "5.000",
        qtyBase: "5.000",
        unitPrice: "20000",
        discount: "0",
        subtotal: "100000",
        serverItemId: "server-item-1",
      },
    ],
    totalAmount: "100000",
    payments: [
      {
        method: "CASH",
        amount: "100000",
        cashReceived: "100000",
        change: "0",
        reference: null,
        paidAt: "2026-12-11T10:00:00.000Z",
      },
    ],
    ...overrides,
  });
}

function partiallyReturnedSale(overrides: Partial<SaleView> = {}): SaleView {
  return returnableSale({
    refundedAmount: "20000",
    returns: [
      {
        id: "return-1",
        returnNo: "RET-1",
        clientReturnId: null,
        reason: "rusak",
        totalRefund: "20000",
        cashRefund: "20000",
        refundMethod: "CASH",
        refundedAt: "2026-12-11T10:05:00.000Z",
        createdAt: "2026-12-11T10:05:00.000Z",
        items: [
          {
            saleItemId: "server-item-1",
            qty: "1.000",
            qtyBase: "1.000",
            refundAmount: "20000",
          },
        ],
      },
    ],
    ...overrides,
  });
}

function pendingReturnView(
  overrides: Partial<PendingReturnView> = {},
): PendingReturnView {
  return {
    saleId: "sale-1",
    items: [{ saleItemId: "item-1", qty: "2" }],
    reason: "rusak",
    refundMethod: "CASH",
    createdAt: "2026-12-11T10:05:00.000Z",
    ...overrides,
  };
}

async function openHistory(ipc: FakeIpc, sale: SaleView) {
  ipc.setHandler("bootstrap", () => bootstrap({ role: "OWNER" }));
  ipc.setHandler("products", () => []);
  ipc.setHandler("customers", () => []);
  ipc.setHandler("sales", () => ({ items: [sale], total: 1 }));
  const { root, store } = mount(ipc);
  await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
  store.actions.go("HISTORY");
  await vi.waitFor(() => expect(store.state.screen()).toBe("HISTORY"));
  await vi.waitFor(() =>
    expect(
      root.querySelector(`[data-sale-id="${sale.clientOrderId}"]`),
    ).not.toBeNull(),
  );
  return { root, store };
}

describe("online returns and voids", () => {
  it("shows Retur only for synced sales to an online OWNER/ADMIN", async () => {
    const ipc = createFakeIpc();
    const pending = testSaleView({
      clientOrderId: "sale-pending",
      localNo: "POS-2",
      serverId: null,
      invoiceNo: null,
      syncState: "PENDING",
    });
    ipc.setHandler("bootstrap", () => bootstrap({ role: "OWNER" }));
    ipc.setHandler("sales", () => ({
      items: [returnedSale(), pending],
      total: 2,
    }));
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-1"]')).not.toBeNull(),
    );

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeDefined());

    click(root.querySelector('[data-sale-id="sale-pending"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeUndefined());
    expect(findButton(root, "Void")).toBeUndefined();
  });

  it("shows the mirror retry marker after a failed server refresh", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => bootstrap({ role: "OWNER" }));
    ipc.setHandler("sales", () => ({
      items: [returnedSale({ mirrorRefreshPending: true })],
      total: 1,
    }));
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-1"]')).not.toBeNull(),
    );
    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("belum dimuat ulang"),
    );
  });

  it("hides Return/Void offline and for CASHIER users", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      bootstrap({ role: "OWNER", connection: "OFFLINE" }),
    );
    ipc.setHandler("sales", () => ({ items: [returnedSale()], total: 1 }));
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-1"]')).not.toBeNull(),
    );
    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(findButton(root, "Kembali ke Jual")).toBeDefined(),
    );
    expect(findButton(root, "Retur")).toBeUndefined();
    expect(findButton(root, "Void")).toBeUndefined();
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = "";

    const cashierIpc = createFakeIpc();
    cashierIpc.setHandler("bootstrap", () => bootstrap({ role: "CASHIER" }));
    cashierIpc.setHandler("sales", () => ({
      items: [returnedSale()],
      total: 1,
    }));
    const cashier = mount(cashierIpc);
    await vi.waitFor(() => expect(cashier.store.state.screen()).toBe("SELL"));
    cashier.store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(
        cashier.root.querySelector('[data-sale-id="sale-1"]'),
      ).not.toBeNull(),
    );
    click(cashier.root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(findButton(cashier.root, "Kembali ke Jual")).toBeDefined(),
    );
    expect(findButton(cashier.root, "Retur")).toBeUndefined();
    expect(findButton(cashier.root, "Void")).toBeUndefined();
  });

  it("sends remaining quantities, reason, and the cash method with an open shift", async () => {
    const ipc = createFakeIpc();
    const sale = returnableSale();
    ipc.setHandler("create_sale_return", () => ({
      sale: returnedSale(),
      warning: null,
    }));
    const { root, store } = await openHistory(ipc, sale);

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeDefined());
    click(findButton(root, "Retur")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Retur penjualan"),
    );

    setInput(inputByLabel(document.body, "Jumlah retur Beras")!, "2");
    setTextarea(
      document.body.querySelector('[aria-label="Alasan retur"]')!,
      "rusak",
    );

    submit(findButton(document.body, "Simpan retur")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "create_sale_return")
        .at(-1);
      expect(call?.args).toEqual({
        request: {
          clientOrderId: "sale-1",
          items: [{ saleItemId: "item-1", qty: "2" }],
          reason: "rusak",
          refundMethod: "CASH",
        },
      });
    });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Retur berhasil disimpan."),
    );
    await vi.waitFor(() => expect(root.textContent).toContain("Total retur"));
    expect(root.textContent).toContain("RET-1");
    expect(store.state.sales()[0]?.refundedAmount).toBe(40000);
  });

  const openReturnDialog = async (root: HTMLElement) => {
    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeDefined());
    click(findButton(root, "Retur")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Retur penjualan"),
    );
  };

  it("resumes a persisted pending return after a restart/dialog reopen", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("pending_return", () => pendingReturnView());

    let mounted = await openHistory(ipc, returnableSale());
    await openReturnDialog(mounted.root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .value,
      ).toBe("2"),
    );
    expect(
      (
        document.body.querySelector(
          '[aria-label="Alasan retur"]',
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("rusak");
    expect(
      (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(findButton(document.body, "Retry pending return")).toBeDefined();
    expect(findButton(document.body, "Refresh sale")).toBeDefined();

    dispose?.();
    dispose = undefined;
    document.body.innerHTML = "";

    mounted = await openHistory(ipc, returnableSale());
    await openReturnDialog(mounted.root);
    await vi.waitFor(() =>
      expect(findButton(document.body, "Retry pending return")).toBeDefined(),
    );
    expect(
      (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
        .value,
    ).toBe("2");
    expect(
      (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(mounted.store.state.sales()).toHaveLength(1);
  });

  it("retries the persisted payload and clears the pending return on success", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = pendingReturnView();
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("create_sale_return", () => {
      pending = null;
      return { sale: partiallyReturnedSale(), warning: null };
    });
    const { root, store } = await openHistory(ipc, returnableSale());

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(findButton(document.body, "Retry pending return")).toBeDefined(),
    );
    submit(findButton(document.body, "Retry pending return")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "create_sale_return")
        .at(-1);
      expect(call?.args).toEqual({
        request: {
          clientOrderId: "sale-1",
          items: [{ saleItemId: "item-1", qty: "2" }],
          reason: "rusak",
          refundMethod: "CASH",
        },
      });
    });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Retur berhasil disimpan."),
    );
    expect(store.state.sales()).toHaveLength(1);
    expect(store.state.sales()[0]?.refundedAmount).toBe(20000);
    expect(store.state.sales()[0]?.returns).toHaveLength(1);

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    expect(findButton(document.body, "Simpan retur")).toBeDefined();
  });

  it("freezes a conflicted edit and shows the persisted pending payload", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = null;
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("create_sale_return", () => {
      pending = pendingReturnView();
      throw new IpcError(
        "PENDING_RETURN_CONFLICT",
        "Ada retur tertunda dengan data berbeda.",
      );
    });
    const { root } = await openHistory(ipc, returnableSale());

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    setInput(inputByLabel(document.body, "Jumlah retur Beras")!, "3");
    setTextarea(
      document.body.querySelector('[aria-label="Alasan retur"]')!,
      "diedit",
    );
    submit(findButton(document.body, "Simpan retur")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("PENDING_RETURN_CONFLICT"),
    );
    await vi.waitFor(() =>
      expect(findButton(document.body, "Retry pending return")).toBeDefined(),
    );
    expect(
      (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
        .value,
    ).toBe("2");
    expect(
      (
        document.body.querySelector(
          '[aria-label="Alasan retur"]',
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("rusak");
    expect(
      (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
        .disabled,
    ).toBe(true);
  });

  it("refresh sale clears an already-applied pending return", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = pendingReturnView();
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("refresh_sale", () => {
      pending = null;
      return partiallyReturnedSale();
    });
    const { root, store } = await openHistory(ipc, returnableSale());

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(findButton(document.body, "Refresh sale")).toBeDefined(),
    );
    click(findButton(document.body, "Refresh sale")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "refresh_sale")
        .at(-1);
      expect(call?.args).toEqual({ saleId: "sale-1" });
    });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Retur sudah ada di server. Riwayat dan stok diperbarui.",
      ),
    );
    expect(store.state.sales()[0]?.refundedAmount).toBe(20000);

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    expect(findButton(document.body, "Simpan retur")).toBeDefined();
  });

  it("offers pending actions on a voided sale", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("pending_return", () => pendingReturnView());
    const sale = returnableSale({
      status: "VOIDED",
      voidedAt: "2026-12-11T10:06:00.000Z",
      voidReason: "salah input",
    });
    const { root } = await openHistory(ipc, sale);

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Retur tertunda tersimpan"),
    );
    expect(findButton(root, "Retry pending")).toBeDefined();
    expect(findButton(root, "Refresh sale")).toBeDefined();
    expect(findButton(root, "Abandon pending")).toBeDefined();
  });

  it("requires confirmation before abandoning and reports an applied return", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = pendingReturnView();
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("discard_pending_return", () => {
      pending = null;
      return { applied: true, sale: partiallyReturnedSale() };
    });
    const { root, store } = await openHistory(ipc, returnableSale());

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Retur tertunda tersimpan"),
    );
    click(findButton(root, "Abandon pending")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "upaya retur sebelumnya mungkin masih diproses server",
      ),
    );
    expect(
      ipc.calls.filter((entry) => entry.command === "discard_pending_return"),
    ).toHaveLength(0);

    const dialog = document.querySelector('[role="dialog"]')!;
    click(findButton(dialog, "Abandon pending")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "discard_pending_return")
        .at(-1);
      expect(call?.args).toEqual({ saleId: "sale-1" });
    });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Retur sudah ada di server. Riwayat dan stok diperbarui.",
      ),
    );
    expect(store.state.sales()).toHaveLength(1);
    expect(store.state.sales()[0]?.refundedAmount).toBe(20000);
    expect(store.state.sales()[0]?.returns).toHaveLength(1);
    expect(root.textContent).not.toContain("Retur tertunda tersimpan");

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    expect(findButton(document.body, "Simpan retur")).toBeDefined();
  });

  it("surfaces a discard mirror error after clearing the pending row", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = pendingReturnView();
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("discard_pending_return", () => {
      pending = null;
      throw new IpcError("API_INVALID_RESPONSE", "mirror lokal tidak cocok");
    });
    const { root } = await openHistory(ipc, returnableSale());

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Retur tertunda tersimpan"),
    );
    click(findButton(root, "Abandon pending")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("mungkin masih diproses"),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    click(findButton(dialog, "Abandon pending")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "API_INVALID_RESPONSE: mirror lokal tidak cocok",
      ),
    );
    await vi.waitFor(() =>
      expect(root.textContent).not.toContain("Retur tertunda tersimpan"),
    );
    expect(pending).toBeNull();

    click(findButton(dialog, "Batal")!);
    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("abandons an uncommitted pending return and allows a new return", async () => {
    const ipc = createFakeIpc();
    let pending: PendingReturnView | null = pendingReturnView();
    ipc.setHandler("pending_return", () => pending);
    ipc.setHandler("discard_pending_return", () => {
      pending = null;
      return { applied: false, sale: returnableSale() };
    });
    ipc.setHandler("create_sale_return", () => ({
      sale: partiallyReturnedSale(),
      warning: null,
    }));
    const { root, store } = await openHistory(ipc, returnableSale());

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Retur tertunda tersimpan"),
    );
    click(findButton(root, "Abandon pending")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("mungkin masih diproses"),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    click(findButton(dialog, "Abandon pending")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Retur tertunda dibuang. Upaya sebelumnya mungkin masih diproses server.",
      ),
    );
    expect(pending).toBeNull();

    await openReturnDialog(root);
    await vi.waitFor(() =>
      expect(
        (inputByLabel(document.body, "Jumlah retur Beras") as HTMLInputElement)
          .disabled,
      ).toBe(false),
    );
    setInput(inputByLabel(document.body, "Jumlah retur Beras")!, "1");
    setTextarea(
      document.body.querySelector('[aria-label="Alasan retur"]')!,
      "retur baru",
    );
    submit(findButton(document.body, "Simpan retur")!);
    await vi.waitFor(() => {
      const call = ipc.calls
        .filter((entry) => entry.command === "create_sale_return")
        .at(-1);
      expect(call?.args).toEqual({
        request: {
          clientOrderId: "sale-1",
          items: [{ saleItemId: "item-1", qty: "1" }],
          reason: "retur baru",
          refundMethod: "CASH",
        },
      });
    });
    await vi.waitFor(() =>
      expect(store.state.sales()[0]?.refundedAmount).toBe(20000),
    );
  });

  it("subtracts prior returns from the remaining quantity", async () => {
    const ipc = createFakeIpc();
    const sale = returnableSale({
      refundedAmount: "40000",
      returns: [
        {
          id: "return-1",
          returnNo: "RET-1",
          clientReturnId: null,
          reason: "rusak",
          totalRefund: "40000",
          cashRefund: "40000",
          refundMethod: "CASH",
          refundedAt: "2026-12-11T10:05:00.000Z",
          createdAt: "2026-12-11T10:05:00.000Z",
          items: [
            {
              saleItemId: "server-item-1",
              qty: "2.000",
              qtyBase: "2.000",
              refundAmount: "40000",
            },
          ],
        },
      ],
    });
    const { root } = await openHistory(ipc, sale);
    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeDefined());
    click(findButton(root, "Retur")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("sisa 3"),
    );
  });

  it("defaults to a non-cash method when the manager has no open shift", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      bootstrap({ role: "OWNER", shift: null }),
    );
    ipc.setHandler("sales", () => ({ items: [returnableSale()], total: 1 }));
    ipc.setHandler("create_sale_return", () => ({
      sale: returnedSale(),
      warning: "Data server belum dimuat ulang.",
    }));
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("OPEN_SHIFT"));
    store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(root.querySelector('[data-sale-id="sale-1"]')).not.toBeNull(),
    );
    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Retur")).toBeDefined());
    click(findButton(root, "Retur")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("membutuhkan shift"),
    );

    const method = document.body.querySelector<HTMLSelectElement>(
      '[aria-label="Metode refund"]',
    )!;
    expect(method.value).toBe("QRIS");
    expect(
      [...method.options].find((option) => option.value === "CASH")?.disabled,
    ).toBe(true);
    expect(
      (findButton(document.body, "Simpan retur") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.body.textContent).toContain("membutuhkan shift");
    expect(
      ipc.calls.filter((entry) => entry.command === "create_sale_return"),
    ).toHaveLength(0);
  });

  it("voids an unpaid sale and surfaces typed errors", async () => {
    const ipc = createFakeIpc();
    const sale = testSaleView({
      clientOrderId: "sale-1",
      serverId: "server-sale-1",
      payments: [],
    });
    let attempts = 0;
    ipc.setHandler("void_sale", () => {
      attempts += 1;
      if (attempts === 1) {
        throw new IpcError("CONFLICT", "Penjualan sudah dibayar.");
      }
      return {
        sale: testSaleView({
          clientOrderId: "sale-1",
          serverId: "server-sale-1",
          payments: [],
          status: "VOIDED",
          voidedAt: "2026-12-11T10:05:00.000Z",
          voidReason: "salah input",
        }),
        warning: null,
      };
    });
    const { root, store } = await openHistory(ipc, sale);

    click(root.querySelector('[data-sale-id="sale-1"]')!);
    await vi.waitFor(() => expect(findButton(root, "Void")).toBeDefined());
    click(findButton(root, "Void")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Void penjualan"),
    );

    submit(findButton(document.body, "Void transaksi")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Alasan void wajib diisi."),
    );

    setTextarea(
      document.body.querySelector('[aria-label="Alasan void"]')!,
      "salah input",
    );
    submit(findButton(document.body, "Void transaksi")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "CONFLICT: Penjualan sudah dibayar.",
      ),
    );

    submit(findButton(document.body, "Void transaksi")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Transaksi berhasil di-void.",
      ),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Transaksi void"),
    );
    expect(store.state.sales()[0]?.status).toBe("VOIDED");
  });
});
