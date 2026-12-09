// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listSales: vi.fn(),
  createSaleReturn: vi.fn(async () => ({
    id: "ret-1",
    returnNo: "RET-1",
    saleId: "sale-1",
    reason: "Rusak",
    totalRefund: 15000,
    cashRefund: 15000,
    refundMethod: "QRIS",
    refundedAt: "2026-12-08T00:00:00Z",
    createdAt: "2026-12-08T00:00:00Z",
  })),
  payments: [] as Array<{
    id: string;
    method: string;
    amount: number;
    cashReceived: number;
    paidAt: string;
  }>,
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-owner",
      name: "Owner",
      username: "owner",
      role: "OWNER",
      email: "",
      phone: "",
      active: true,
      lastLogin: "",
    }),
    ready: () => true,
    notice: () => null,
    clearNotice: () => undefined,
    login: async () => undefined,
    logout: async () => undefined,
  }),
}));

const saleData = (overrides: Record<string, unknown> = {}) => ({
  id: "sale-1",
  number: "POS-1",
  time: "2026-12-08T00:00:00Z",
  cashier: "Dewi",
  terminal: "KASIR-1",
  method: "CAMPURAN",
  status: "COMPLETED",
  received: 60000,
  paid: 60000,
  netTotal: 30000,
  items: [
    {
      id: "si-1",
      productId: "prd-1",
      name: "Beras",
      productUnitId: "unit-1",
      unit: "Kilogram",
      quantity: 2,
      price: 15000,
      cost: 0,
      discount: 0,
      returned: 0,
      remainingQuantity: 2,
      subtotal: 30000,
      remainingSubtotal: 30000,
    },
  ],
  payments: mocks.payments,
  totals: {
    subtotal: 30000,
    discount: 0,
    grandTotal: 30000,
    cogs: 0,
  },
  ...overrides,
});

vi.mock("../../data/repository", () => ({
  repository: {
    listSales: () => mocks.listSales(),
    getSettings: async () => ({
      name: "Toko",
      tagline: "",
      address: "",
      city: "",
      phone: "",
      taxId: "",
      receiptSize: "",
      showPrice: true,
      defaultLocation: "WH-BACK",
      lowStockPercent: null,
    }),
    createSaleReturn: mocks.createSaleReturn,
    voidSale: async () => {
      throw new Error("tidak dipakai");
    },
  },
}));

import { SalesPage } from "./SalesPage";

const wait = (milliseconds = 40) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );

let dispose: (() => void) | undefined;

function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <SalesPage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return root;
}

async function openReturnForm(root: HTMLElement) {
  await wait(80);
  const detail = [...root.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Detail",
  );
  click(detail!);
  await wait(60);
  const retur = [...document.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Retur",
  );
  click(retur!);
  await wait(60);
  return (
    [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
      (dialog) => dialog.textContent?.includes("Retur penjualan"),
    ) ?? null
  );
}

beforeEach(() => {
  mocks.listSales.mockImplementation(async () => [saleData()]);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
  mocks.payments = [];
});

describe("sale return form", () => {
  it("keys lines by saleItemId and sends normalized decimal strings", async () => {
    mocks.payments = [
      {
        id: "pay-1",
        method: "TUNAI",
        amount: 10000,
        cashReceived: 10000,
        paidAt: "2026-12-08T01:00:00Z",
      },
      {
        id: "pay-2",
        method: "QRIS",
        amount: 50000,
        cashReceived: 50000,
        paidAt: "2026-12-08T02:00:00Z",
      },
    ];
    const root = mount();
    const dialog = await openReturnForm(root);
    expect(dialog).not.toBeNull();

    const refund = dialog!.querySelector<HTMLSelectElement>(
      'select[aria-label="Metode refund"]',
    );
    expect(refund?.value).toBe("QRIS");

    const quantity = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah retur Beras"]',
    );
    quantity!.value = "1.5";
    quantity!.dispatchEvent(new Event("input", { bubbles: true }));

    const reason = dialog!.querySelector<HTMLTextAreaElement>("textarea")!;
    reason.value = "Rusak";
    reason.dispatchEvent(new Event("input", { bubbles: true }));

    const submit = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan retur",
    );
    click(submit!);
    await wait(80);

    expect(mocks.createSaleReturn).toHaveBeenCalledWith({
      saleId: "sale-1",
      items: [{ saleItemId: "si-1", qty: "1.500" }],
      reason: "Rusak",
      refundMethod: "QRIS",
    });
    const payload = JSON.stringify(mocks.createSaleReturn.mock.calls[0]);
    expect(payload).not.toContain("amount");
    expect(payload).not.toContain("refundAmount");
  });

  it("shows the refund selector only when the sale has payments", async () => {
    const root = mount();
    const dialog = await openReturnForm(root);

    expect(
      dialog!.querySelector('select[aria-label="Metode refund"]'),
    ).toBeNull();
  });

  it("rejects a quantity above the server-provided remaining quantity", async () => {
    const root = mount();
    const dialog = await openReturnForm(root);

    const quantity = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah retur Beras"]',
    );
    quantity!.value = "2.001";
    quantity!.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(30);

    expect(dialog!.textContent).toContain(
      "Jumlah retur melebihi sisa penjualan.",
    );
    expect(mocks.createSaleReturn).not.toHaveBeenCalled();
  });

  it("shows the refetched server net total in the return toast", async () => {
    mocks.listSales.mockReset();
    mocks.listSales
      .mockResolvedValueOnce([saleData()])
      .mockResolvedValue([saleData({ netTotal: 19000 })]);
    mocks.createSaleReturn.mockResolvedValueOnce({
      id: "ret-1",
      returnNo: "RET-1",
      saleId: "sale-1",
      reason: "Rusak",
      totalRefund: 10000,
      cashRefund: 10000,
      refundMethod: "QRIS",
      refundedAt: "2026-12-08T00:00:00Z",
      createdAt: "2026-12-08T00:00:00Z",
    });
    const root = mount();
    const dialog = await openReturnForm(root);
    const quantity = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah retur Beras"]',
    );
    quantity!.value = "1.5";
    quantity!.dispatchEvent(new Event("input", { bubbles: true }));
    const reason = dialog!.querySelector<HTMLTextAreaElement>("textarea")!;
    reason.value = "Rusak";
    reason.dispatchEvent(new Event("input", { bubbles: true }));

    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan retur",
      )!,
    );
    await wait(120);

    expect(document.body.textContent).toContain("refund Rp 10.000");
    expect(document.body.textContent).toContain("total bersih Rp 19.000");
  });

  it("shows only the server refund when the refetched net total is unavailable", async () => {
    mocks.listSales.mockReset();
    mocks.listSales.mockResolvedValue([saleData({ netTotal: undefined })]);
    mocks.createSaleReturn.mockResolvedValueOnce({
      id: "ret-1",
      returnNo: "RET-1",
      saleId: "sale-1",
      reason: "Rusak",
      totalRefund: 10000,
      cashRefund: 10000,
      refundMethod: "QRIS",
      refundedAt: "2026-12-08T00:00:00Z",
      createdAt: "2026-12-08T00:00:00Z",
    });
    const root = mount();
    const dialog = await openReturnForm(root);
    const quantity = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah retur Beras"]',
    );
    quantity!.value = "1.5";
    quantity!.dispatchEvent(new Event("input", { bubbles: true }));
    const reason = dialog!.querySelector<HTMLTextAreaElement>("textarea")!;
    reason.value = "Rusak";
    reason.dispatchEvent(new Event("input", { bubbles: true }));

    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan retur",
      )!,
    );
    await wait(120);

    expect(document.body.textContent).toContain("refund Rp 10.000");
    expect(document.body.textContent).not.toContain("total bersih");
  });
});
