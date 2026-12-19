// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ReturnInput = {
  clientReturnId?: string;
  saleId: string;
  items: Array<{ saleItemId: string; qty: string }>;
  reason: string;
  refundMethod?: string | null;
};

const mocks = vi.hoisted(() => ({
  listSales: vi.fn(),
  createSaleReturn: vi.fn(async (input: ReturnInput) => {
    void input;
    return {
      id: "ret-1",
      returnNo: "RET-1",
      saleId: "sale-1",
      reason: "Rusak",
      totalRefund: 15000,
      cashRefund: 15000,
      refundMethod: "QRIS",
      refundedAt: "2026-12-08T00:00:00Z",
      createdAt: "2026-12-08T00:00:00Z",
    };
  }),
  payments: [] as Array<{
    id: string;
    method: string;
    amount: number;
    cashReceived: number;
    paidAt: string;
  }>,
  currentShiftState: null as {
    id: string;
    userId: string;
    userName: string;
    status: "OPEN" | "CLOSED";
    source: "ONLINE" | "OFFLINE";
    openedAt: string;
    closedAt: string | null;
    openingCash: number;
    expectedCash: number | null;
    actualCash: number | null;
  } | null,
  listShifts: vi.fn<() => Promise<unknown[]>>(async () => []),
  role: "OWNER" as "OWNER" | "ADMIN" | "CASHIER" | "WAREHOUSE",
  openShift: vi.fn<(...arguments_: [number]) => Promise<unknown>>(
    async () => undefined,
  ),
  closeShift: vi.fn<(...arguments_: [string, number]) => Promise<unknown>>(
    async () => undefined,
  ),
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-owner",
      name: "Owner",
      username: "owner",
      role: mocks.role,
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
      lowStockGuidance: "",
    }),
    createSaleReturn: mocks.createSaleReturn,
    voidSale: async () => {
      throw new Error("tidak dipakai");
    },
    currentShift: async () => mocks.currentShiftState,
    listShifts: () => mocks.listShifts(),
    openShift: (openingCash: number) => mocks.openShift(openingCash),
    closeShift: (shiftId: string, actualCash: number) =>
      mocks.closeShift(shiftId, actualCash),
  },
}));

import { AppError } from "../../data/graphql/errors";
import {
  MutationOutcomeUnknown,
  resetKeyedIntents,
} from "../../data/mutations";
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

async function fillAndSubmitReturn(
  dialog: HTMLElement,
  quantityValue = "1.5",
  reasonValue = "Rusak",
) {
  const quantity = dialog.querySelector<HTMLInputElement>(
    'input[aria-label="Jumlah retur Beras"]',
  )!;
  quantity.value = quantityValue;
  quantity.dispatchEvent(new Event("input", { bubbles: true }));
  const reason = dialog.querySelector<HTMLTextAreaElement>("textarea")!;
  reason.value = reasonValue;
  reason.dispatchEvent(new Event("input", { bubbles: true }));
  click(
    [...dialog.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan retur",
    )!,
  );
  await wait(100);
}

beforeEach(() => {
  mocks.listSales.mockImplementation(async () => [saleData()]);
  mocks.role = "OWNER";
  mocks.currentShiftState = null;
  mocks.openShift.mockImplementation(async (openingCash: number) => {
    const opened = {
      id: "shift-open-1",
      userId: "usr-owner",
      userName: "Owner",
      status: "OPEN" as const,
      source: "ONLINE" as const,
      openedAt: "2026-12-08T01:00:00Z",
      closedAt: null,
      openingCash,
      expectedCash: null,
      actualCash: null,
    };
    mocks.currentShiftState = opened;
    return opened;
  });
  mocks.closeShift.mockImplementation(
    async (shiftId: string, actualCash: number) => {
      const closed = {
        id: shiftId,
        userId: "usr-owner",
        userName: "Owner",
        status: "CLOSED" as const,
        source: "ONLINE" as const,
        openedAt: "2026-12-08T01:00:00Z",
        closedAt: "2026-12-08T09:00:00Z",
        openingCash: 150000,
        expectedCash: 200000,
        actualCash,
      };
      mocks.currentShiftState = null;
      return closed;
    },
  );
  mocks.listShifts.mockImplementation(async () => [
    {
      id: "shift-history-1",
      userId: "usr-owner",
      userName: "Owner",
      status: "CLOSED",
      source: "ONLINE",
      openedAt: "2026-12-07T01:00:00Z",
      closedAt: "2026-12-07T09:00:00Z",
      openingCash: 100000,
      expectedCash: 150000,
      actualCash: 150000,
    },
  ]);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  mocks.payments = [];
  mocks.currentShiftState = null;
  mocks.role = "OWNER";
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

    expect(mocks.createSaleReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        saleId: "sale-1",
        items: [{ saleItemId: "si-1", qty: "1.500" }],
        reason: "Rusak",
        refundMethod: "QRIS",
      }),
    );
    const returnInput = mocks.createSaleReturn.mock.calls[0]?.[0] as {
      clientReturnId?: string;
    };
    expect(returnInput.clientReturnId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const payload = JSON.stringify(mocks.createSaleReturn.mock.calls[0]);
    expect(payload).not.toContain("amount");
    expect(payload).not.toContain("refundAmount");
  });

  it("reuses one clientReturnId for an identical retry after failure", async () => {
    mocks.createSaleReturn.mockRejectedValueOnce(new Error("jaringan putus"));
    const root = mount();
    const dialog = await openReturnForm(root);

    await fillAndSubmitReturn(dialog!);
    await fillAndSubmitReturn(dialog!);

    expect(mocks.createSaleReturn).toHaveBeenCalledTimes(2);
    const ids = mocks.createSaleReturn.mock.calls.map(
      (call) => (call[0] as { clientReturnId: string }).clientReturnId,
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it("uses a new clientReturnId when the return payload is edited", async () => {
    mocks.createSaleReturn.mockRejectedValueOnce(new Error("jaringan putus"));
    const root = mount();
    const dialog = await openReturnForm(root);

    await fillAndSubmitReturn(dialog!, "1.5");
    await fillAndSubmitReturn(dialog!, "2");

    expect(mocks.createSaleReturn).toHaveBeenCalledTimes(2);
    const ids = mocks.createSaleReturn.mock.calls.map(
      (call) => (call[0] as { clientReturnId: string }).clientReturnId,
    );
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("keeps one pending clientReturnId across close and reopen after an unknown outcome", async () => {
    mocks.createSaleReturn.mockRejectedValueOnce(new MutationOutcomeUnknown());
    const root = mount();
    const firstDialog = await openReturnForm(root);
    await fillAndSubmitReturn(firstDialog!);
    expect(document.body.textContent).toContain("Status tidak diketahui");
    click(
      [...firstDialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Batal",
      )!,
    );
    await wait(60);

    const secondDialog = await openReturnForm(root);
    await fillAndSubmitReturn(secondDialog!);
    expect(mocks.createSaleReturn).toHaveBeenCalledTimes(2);
    const ids = mocks.createSaleReturn.mock.calls.map(
      (call) => (call[0] as { clientReturnId: string }).clientReturnId,
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it("keeps a pending return intent across page navigation and reload", async () => {
    sessionStorage.clear();
    mocks.createSaleReturn.mockRejectedValueOnce(new MutationOutcomeUnknown());
    const root = mount();
    const firstDialog = await openReturnForm(root);
    await fillAndSubmitReturn(firstDialog!);
    click(
      [...firstDialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Batal",
      )!,
    );
    await wait(60);

    dispose?.();
    dispose = undefined;
    document.body.innerHTML = "";

    const nextRoot = mount();
    const secondDialog = await openReturnForm(nextRoot);
    await fillAndSubmitReturn(secondDialog!);
    expect(mocks.createSaleReturn).toHaveBeenCalledTimes(2);
    const ids = mocks.createSaleReturn.mock.calls.map(
      (call) => (call[0] as { clientReturnId: string }).clientReturnId,
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it("uses a new clientReturnId after success and for a new return", async () => {
    const root = mount();
    const firstDialog = await openReturnForm(root);
    await fillAndSubmitReturn(firstDialog!);
    const firstId = (
      mocks.createSaleReturn.mock.calls[0]?.[0] as { clientReturnId: string }
    ).clientReturnId;

    const secondDialog = await openReturnForm(root);
    await fillAndSubmitReturn(secondDialog!);
    const secondId = (
      mocks.createSaleReturn.mock.calls[1]?.[0] as { clientReturnId: string }
    ).clientReturnId;
    expect(secondId).not.toBe(firstId);
  });

  it("resets a pending clientReturnId on logout or session expiry", async () => {
    mocks.createSaleReturn.mockRejectedValueOnce(new Error("jaringan putus"));
    const root = mount();
    const firstDialog = await openReturnForm(root);
    await fillAndSubmitReturn(firstDialog!);
    click(
      [...firstDialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Batal",
      )!,
    );
    await wait(60);

    resetKeyedIntents();

    const secondDialog = await openReturnForm(root);
    await fillAndSubmitReturn(secondDialog!);
    expect(mocks.createSaleReturn).toHaveBeenCalledTimes(2);
    const ids = mocks.createSaleReturn.mock.calls.map(
      (call) => (call[0] as { clientReturnId: string }).clientReturnId,
    );
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("shows gross lines with a separate returns summary", async () => {
    mocks.listSales.mockResolvedValue([
      saleData({
        status: "PARTIAL_RETURN",
        netTotal: 15000,
        totalRefund: 15000,
        items: [
          {
            ...saleData().items[0],
            returned: 1,
            remainingQuantity: 1,
            remainingSubtotal: 15000,
          },
        ],
      }),
    ]);
    const root = mount();
    await wait(80);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Detail",
      )!,
    );
    await wait(60);

    expect(document.body.textContent).toContain("Diretur 1");
    expect(document.body.textContent).toContain("Total bersih");
    expect(document.body.textContent).toContain("Rp 15.000");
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

  it("guides cash refunds to open a shift or choose a non-cash method", async () => {
    mocks.payments = [
      {
        id: "pay-1",
        method: "TUNAI",
        amount: 30000,
        cashReceived: 30000,
        paidAt: "2026-12-08T01:00:00Z",
      },
    ];
    mocks.createSaleReturn.mockRejectedValueOnce(
      new AppError("SHIFT_NOT_FOUND"),
    );
    const root = mount();
    const dialog = await openReturnForm(root);
    await fillAndSubmitReturn(dialog!, "1");

    expect(dialog!.textContent).toContain("panel Shift kasir");
    expect(dialog!.textContent).toContain("non-tunai");
  });
});

describe("shift controls", () => {
  it("opens and closes the current user's shift with integer cash", async () => {
    const root = mount();
    await wait(80);
    expect(root.textContent).toContain("Belum ada shift terbuka");

    const cash = root.querySelector<HTMLInputElement>(
      'input[aria-label="Kas awal shift"]',
    )!;
    cash.value = "1.5";
    cash.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Buka shift",
      )!,
    );
    await wait(30);
    expect(mocks.openShift).not.toHaveBeenCalled();
    expect(root.textContent).toContain("nominal rupiah bulat");

    cash.value = "150000";
    cash.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Buka shift",
      )!,
    );
    await wait(120);
    expect(mocks.openShift).toHaveBeenCalledWith(150000);
    expect(root.textContent).toContain("Tutup shift");

    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(40);
    const dialog = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    ].find((entry) => entry.textContent?.includes("Tutup shift"));
    expect(dialog).toBeDefined();
    const actual = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Kas aktual shift"]',
    )!;
    actual.value = "140000";
    actual.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(120);

    expect(mocks.closeShift).toHaveBeenCalledWith("shift-open-1", 140000);
    expect(root.textContent).toContain("Belum ada shift terbuka");
    expect(document.body.textContent).toContain("kas aktual Rp 140.000");
  });

  it("refreshes current shift when opening conflicts with an existing shift", async () => {
    mocks.openShift.mockImplementationOnce(async () => {
      mocks.currentShiftState = {
        id: "shift-existing-1",
        userId: "usr-owner",
        userName: "Owner",
        status: "OPEN",
        source: "ONLINE",
        openedAt: "2026-12-08T01:00:00Z",
        closedAt: null,
        openingCash: 100000,
        expectedCash: null,
        actualCash: null,
      };
      throw new AppError("CONFLICT");
    });
    const root = mount();
    await wait(80);
    const cash = root.querySelector<HTMLInputElement>(
      'input[aria-label="Kas awal shift"]',
    )!;
    cash.value = "100000";
    cash.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Buka shift",
      )!,
    );
    await wait(120);

    expect(mocks.openShift).toHaveBeenCalledWith(100000);
    expect(document.body.textContent).toContain(
      "Anda sudah memiliki shift terbuka",
    );
    expect(root.textContent).toContain("Tutup shift");
    expect(root.textContent).toContain("Owner");

    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(40);
    const dialog = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    ].find((entry) => entry.textContent?.includes("Tutup shift"))!;
    const actual = dialog.querySelector<HTMLInputElement>(
      'input[aria-label="Kas aktual shift"]',
    )!;
    actual.value = "140000";
    actual.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...dialog.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(120);

    expect(root.textContent).toContain("Belum ada shift terbuka");
    expect(
      [...root.querySelectorAll('[role="alert"]')].some((entry) =>
        entry.textContent?.includes("Anda sudah memiliki shift terbuka"),
      ),
    ).toBe(false);
  });

  it("hides close controls for an offline shift and points to the POS device", async () => {
    mocks.currentShiftState = {
      id: "shift-offline-1",
      userId: "usr-owner",
      userName: "Owner",
      status: "OPEN",
      source: "OFFLINE",
      openedAt: "2026-12-08T01:00:00Z",
      closedAt: null,
      openingCash: 100000,
      expectedCash: null,
      actualCash: null,
    };
    const root = mount();
    await wait(80);

    expect(root.textContent).toContain(
      "Shift offline harus ditutup dari perangkat POS.",
    );
    expect(
      [...root.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Tutup shift",
      ),
    ).toBe(false);
  });

  it("resets the close dialog after SHIFT_CLOSED and does not reuse stale cash", async () => {
    mocks.currentShiftState = {
      id: "shift-open-1",
      userId: "usr-owner",
      userName: "Owner",
      status: "OPEN",
      source: "ONLINE",
      openedAt: "2026-12-08T01:00:00Z",
      closedAt: null,
      openingCash: 150000,
      expectedCash: null,
      actualCash: null,
    };
    mocks.closeShift.mockImplementationOnce(async () => {
      mocks.currentShiftState = null;
      throw new AppError("SHIFT_CLOSED");
    });
    const root = mount();
    await wait(80);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(40);
    const dialog = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    ].find((entry) => entry.textContent?.includes("Tutup shift"))!;
    const actual = dialog.querySelector<HTMLInputElement>(
      'input[aria-label="Kas aktual shift"]',
    )!;
    actual.value = "140000";
    actual.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...dialog.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(120);

    expect(root.textContent).toContain("Belum ada shift terbuka");
    expect(document.body.textContent).toContain("Status shift dimuat ulang.");

    const cash = root.querySelector<HTMLInputElement>(
      'input[aria-label="Kas awal shift"]',
    )!;
    cash.value = "150000";
    cash.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Buka shift",
      )!,
    );
    await wait(120);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tutup shift",
      )!,
    );
    await wait(40);
    const reopened = [
      ...document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    ].find((entry) => entry.textContent?.includes("Tutup shift"))!;
    expect(
      reopened.querySelector<HTMLInputElement>(
        'input[aria-label="Kas aktual shift"]',
      )?.value,
    ).toBe("");
  });

  it("hides the shift panel for roles without shift access", async () => {
    mocks.role = "WAREHOUSE";
    const root = mount();
    await wait(80);

    expect(root.textContent).not.toContain("Shift kasir");
    expect(mocks.listShifts).not.toHaveBeenCalled();
  });
});
