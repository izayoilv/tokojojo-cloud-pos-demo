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
  testCustomer,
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

function onlineBootstrap(overrides = {}) {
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

function offlineBootstrap(connection: "OFFLINE" | "GRACE") {
  const user = testUser();
  return testBootstrap({
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    auth: testAuth({ unlocked: true, userId: "device-1" }),
    session: { user, shift: testShift() },
    users: [user],
    connection,
    state: { connection, posState: connection, reason: null },
    sync: testSyncStatus({ connection }),
  });
}

async function toPayment(ipc: FakeIpc, customers = [testCustomer()]) {
  ipc.setHandler("products", () => [testProduct()]);
  ipc.setHandler("customers", () => customers);
  ipc.setHandler("local_settings", () => testSettings());
  const { root, store } = mount(ipc);
  await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
  store.actions.addProduct("product-1", "unit-1");
  store.actions.go("PAYMENT");
  await vi.waitFor(() => expect(store.state.screen()).toBe("PAYMENT"));
  return { root, store };
}

describe("payment modes", () => {
  it("shows all methods online", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    const { root } = await toPayment(ipc);

    for (const label of [
      "Tunai",
      "QRIS",
      "Debit",
      "Transfer",
      "Campuran",
      "Hutang",
    ]) {
      const button = findButton(root, label) as HTMLButtonElement;
      expect(button).toBeDefined();
      expect(button.disabled).toBe(false);
    }
  });

  it.each(["OFFLINE", "GRACE"] as const)(
    "disables electronic and mixed methods during %s",
    async (connection) => {
      const ipc = createFakeIpc();
      ipc.setHandler("bootstrap", () => offlineBootstrap(connection));
      const { root } = await toPayment(ipc);

      for (const label of ["Tunai", "Hutang"]) {
        const button = findButton(root, label) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
      }
      for (const label of ["QRIS", "Debit", "Transfer", "Campuran"]) {
        const button = findButton(root, label) as HTMLButtonElement;
        expect(button.disabled).toBe(true);
      }
      click(findButton(root, "Hutang")!);
      expect(findButton(root, "Pelanggan baru")).toBeUndefined();
    },
  );
});

describe("DEBT customer", () => {
  it("requires a customer and sends a full DEBT with no payments", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    const customers = [
      testCustomer({ id: "customer-1", name: "Sama" }),
      testCustomer({ id: "customer-2", name: "Sama", phone: "0812000222" }),
    ];
    const requests: Array<Record<string, unknown>> = [];
    ipc.setHandler("create_sale", (args) => {
      requests.push((args as { request: Record<string, unknown> }).request);
      return {
        sale: testSaleView({
          settlement: "DEBT",
          customerId: "customer-2",
          customerName: "Sama",
          outstanding: "20000",
          payments: [],
        }),
        duplicate: false,
        synced: true,
      };
    });
    const { root, store } = await toPayment(ipc, customers);

    click(findButton(root, "Hutang")!);
    expect(
      (findButton(root, "Selesaikan & Cetak Struk") as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    const picker = root.querySelector<HTMLButtonElement>(
      '[data-customer-id="customer-2"]',
    );
    expect(picker).not.toBeNull();
    click(picker!);
    expect(store.state.selectedCustomerId()).toBe("customer-2");
    expect(root.textContent).toContain("Sisa hutang");
    expect(root.textContent).toContain("Rp 20.000");

    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.customerId).toBe("customer-2");
    expect(requests[0]!.payments).toEqual([]);
  });

  it("sends one CASH payment for a partial DEBT and validates the amount", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    let request: Record<string, unknown> | null = null;
    ipc.setHandler("create_sale", (args) => {
      request = (args as { request: Record<string, unknown> }).request;
      return {
        sale: testSaleView({
          settlement: "DEBT",
          outstanding: "15000",
          payments: [],
        }),
        duplicate: false,
        synced: true,
      };
    });
    const { root } = await toPayment(ipc);

    click(findButton(root, "Hutang")!);
    click(root.querySelector('[data-customer-id="customer-1"]')!);

    const downPayment = inputByLabel(root, "Uang muka")!;
    setInput(downPayment, "20000");
    expect(
      (findButton(root, "Selesaikan & Cetak Struk") as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    setInput(downPayment, "19999");
    expect(
      (findButton(root, "Selesaikan & Cetak Struk") as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    setInput(downPayment, "5000");
    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(request).not.toBeNull());
    expect(request!.payments).toEqual([
      {
        method: "CASH",
        amount: "5000",
        cashReceived: "5000",
        paymentRef: null,
      },
    ]);
    expect(
      (request!.payments as Array<{ method: string }>).some(
        (payment) => payment.method === "DEBT",
      ),
    ).toBe(false);
  });

  it("clears the customer selection and reference", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    const { root, store } = await toPayment(ipc);

    click(findButton(root, "Hutang")!);
    click(root.querySelector('[data-customer-id="customer-1"]')!);
    expect(store.state.paymentReference()).toBe("Warung Bu Sari");

    click(findButton(root, "Kosongkan")!);
    expect(store.state.selectedCustomerId()).toBeNull();
    expect(store.state.paymentReference()).toBe("");
  });

  it("creates and selects a customer online", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    const created = testCustomer({ id: "customer-9", name: "Pak Andi" });
    ipc.setHandler("create_customer", () => created);
    const { root, store } = await toPayment(ipc, []);

    click(findButton(root, "Hutang")!);
    click(findButton(root, "Pelanggan baru")!);
    setInput(inputByLabel(root, "Nama pelanggan baru")!, "Pak Andi");
    setInput(inputByLabel(root, "Telepon pelanggan")!, "0812999");
    click(findButton(root, "Simpan pelanggan")!);

    await vi.waitFor(() =>
      expect(store.state.selectedCustomerId()).toBe("customer-9"),
    );
    expect(ipc.calls.some((call) => call.command === "create_customer")).toBe(
      true,
    );
  });
});

describe("pending sale conflict", () => {
  it("requires an explicit discard before retrying the new sale", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    let attempts = 0;
    ipc.setHandler("create_sale", (args) => {
      attempts += 1;
      const request = (args as { request: Record<string, unknown> }).request;
      if (attempts === 1) {
        throw new IpcError("API_UNAVAILABLE", "lost response", true);
      }
      return {
        sale: testSaleView({
          clientOrderId: (request.clientOrderId as string | null) ?? "sale",
        }),
        duplicate: false,
        synced: true,
      };
    });
    const { root, store } = await toPayment(ipc);

    click(findButton(root, "QRIS")!);
    setInput(inputByLabel(root, "Referensi pembayaran")!, "QRIS-A");
    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(store.state.pendingOrder()).not.toBeNull());

    setInput(inputByLabel(root, "Referensi pembayaran")!, "QRIS-B");
    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain(
        "transaksi server-first yang tertunda",
      ),
    );

    click(findButton(root, "Batalkan transaksi tertunda")!);
    expect(store.state.pendingOrder()).toBeNull();

    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(attempts).toBe(2));
  });
});

describe("receipt printing", () => {
  const receiptView = (overrides: Record<string, unknown> = {}) => ({
    receipt: {
      localNo: "POS-7",
      invoiceNo: null,
      store: null,
      receiptSettings: {
        paperSize: "MM80",
        showPrice: true,
        footerText: null,
        autoPrint: true,
        updatedAt: null,
      },
      items: [
        {
          name: "Beras",
          qty: "1.000",
          unit: "Karung",
          unitPrice: "20000",
          discount: "0",
          subtotal: "20000",
        },
      ],
      payments: [
        {
          method: "CASH",
          amount: "20000",
          cashReceived: "20000",
          change: "0",
          reference: null,
        },
      ],
      subtotal: "20000",
      discount: "0",
      totalAmount: "20000",
      refundedAmount: "0",
      paid: "20000",
      change: "0",
      outstanding: "5000",
      settlement: "DEBT",
      source: "ONLINE",
      status: "COMPLETED",
      syncState: "PENDING",
      customerName: "Sama",
      cashierName: "Dewi Lestari",
      clientCreatedAt: "2026-12-11T10:00:00.000Z",
      createdAt: "2026-12-11T10:00:00.000Z",
      serverReceivedAt: null,
      ...overrides,
    },
    document: {
      text: "STRUK",
      html: "<html><body><main>POS-7</main></body></html>",
      paperSize: "MM80",
      autoPrint: true,
    },
  });

  it("prints the Rust document and shows local number and outstanding", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({ settlement: "DEBT", outstanding: "5000" }),
      duplicate: false,
      synced: true,
    }));
    ipc.setHandler("receipt", () =>
      receiptView({
        receiptSettings: {
          paperSize: "MM58",
          showPrice: true,
          footerText: null,
          autoPrint: true,
          updatedAt: null,
        },
      }),
    );
    const { root, store } = await toPayment(ipc);

    click(findButton(root, "Hutang")!);
    click(root.querySelector('[data-customer-id="customer-1"]')!);
    setInput(inputByLabel(root, "Uang muka")!, "15000");
    click(findButton(root, "Selesaikan & Cetak Struk")!);

    await vi.waitFor(() => expect(store.state.screen()).toBe("RECEIPT"));
    await vi.waitFor(() =>
      expect(printMock).toHaveBeenCalledWith(
        "<html><body><main>POS-7</main></body></html>",
      ),
    );
    expect(root.textContent).toContain("POS-7");
    expect(
      root.querySelector('[aria-label="Pratinjau struk MM58"]'),
    ).not.toBeNull();
    expect(root.textContent).toContain("Sisa hutang");
    expect(root.textContent).toContain("Rp 5.000");
    expect(root.textContent).not.toContain("mailto:");
  });

  it("prints from the receipt button after loading", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => onlineBootstrap());
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView(),
      duplicate: false,
      synced: true,
    }));
    ipc.setHandler("receipt", () => ({
      ...receiptView({ invoiceNo: "INV/2026/12/00001", outstanding: null }),
      document: {
        text: "STRUK",
        html: "<html><body>INVOICE</body></html>",
        paperSize: "MM80",
        autoPrint: false,
      },
    }));
    const { root, store } = await toPayment(ipc);

    click(findButton(root, "Tunai")!);
    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(store.state.screen()).toBe("RECEIPT"));
    printMock.mockClear();
    click(findButton(root, "Cetak Struk")!);

    await vi.waitFor(() =>
      expect(printMock).toHaveBeenCalledWith(
        "<html><body>INVOICE</body></html>",
      ),
    );
    expect(root.textContent).toContain("INV/2026/12/00001");
  });
});
