// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PartialSaveError } from "../../data/mutations";

const mocks = vi.hoisted(() => ({
  listPurchases: vi.fn(async () => []),
  listSuppliers: vi.fn(async () => [
    {
      id: "sup-1",
      code: "SUP-1",
      name: "Supplier A",
      contact: "",
      phone: "",
      address: "",
      termDays: null,
      payable: 0,
      active: true,
    },
  ]),
  listPayables: vi.fn(async () => []),
  listProducts: vi.fn(),
  saveSupplier: vi.fn(),
  createPurchase: vi.fn(async () => ({
    id: "pur-1",
    number: "PUR-1",
    supplierName: "Supplier A",
    invoice: "INV-1",
    date: "2026-12-09",
    due: "2026-12-31",
    total: 5000,
    paid: 0,
    status: "RECEIVED",
    payStatus: "UNPAID",
    itemCount: 1,
    outstanding: 5000,
  })),
}));

vi.mock("@solidjs/router", () => ({
  useLocation: () => ({ query: {} }),
  useNavigate: () => () => undefined,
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

vi.mock("../../data/repository", () => ({
  repository: {
    listPurchases: mocks.listPurchases,
    listSuppliers: mocks.listSuppliers,
    listPayables: mocks.listPayables,
    listProducts: mocks.listProducts,
    saveSupplier: mocks.saveSupplier,
    createPurchase: mocks.createPurchase,
  },
}));

import { PurchasingPage } from "./PurchasingPage";

const product = (cost: number | null) => ({
  id: "prd-1",
  sku: "SKU-1",
  barcode: "899-1",
  name: "Beras",
  category: "Sembako",
  brand: "",
  unit: "Kilogram",
  cost,
  price: 15000,
  warehouseStock: 10,
  storeStock: 5,
  minStock: 4,
  minStoreStock: 2,
  color: "",
  active: true,
  units: [
    {
      id: "unit-base",
      name: "Kilogram",
      conversionQty: 1,
      sellingPrice: 15000,
      barcode: "899-1",
      isBase: true,
    },
  ],
});

const wait = (milliseconds = 60) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );

const input = (element: HTMLInputElement, value: string) => {
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
};

const select = (element: HTMLSelectElement, value: string) => {
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
};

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
          <PurchasingPage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return root;
}

async function openPurchaseForm() {
  await wait(90);
  click(
    [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Buat Pembelian",
    )!,
  );
  await wait(50);
  return (
    [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
      (dialog) => dialog.textContent?.includes("Buat Pembelian"),
    ) ?? null
  );
}

function fillHeader(dialog: HTMLElement) {
  const selects = dialog.querySelectorAll<HTMLSelectElement>("select");
  select(selects[0]!, "Supplier A");

  const invoice = dialog.querySelector<HTMLInputElement>(
    'input[placeholder="INV-..."]',
  )!;
  input(invoice, "INV-1");

  const due = dialog.querySelector<HTMLInputElement>('input[type="date"]')!;
  input(due, "2026-12-31");
}

beforeEach(() => {
  mocks.listProducts.mockResolvedValue([product(null)]);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("purchase cost prefill", () => {
  it("starts empty for a null cost and blocks submit until it is typed", async () => {
    mocks.listProducts.mockResolvedValue([product(null)]);
    mount();
    const dialog = await openPurchaseForm();
    expect(dialog).not.toBeNull();

    fillHeader(dialog!);
    const selects = dialog!.querySelectorAll<HTMLSelectElement>("select");
    select(selects[1]!, "prd-1");
    await wait(30);

    const cost = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Harga satuan"]',
    )!;
    expect(cost.value).toBe("");

    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan pembelian",
      )!,
    );
    await wait(40);

    expect(mocks.createPurchase).not.toHaveBeenCalled();
    expect(dialog!.textContent).toContain("Harga satuan wajib diisi.");

    input(cost, "5000");
    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan pembelian",
      )!,
    );
    await wait(80);

    expect(mocks.createPurchase).toHaveBeenCalledTimes(1);
    expect(mocks.createPurchase).toHaveBeenCalledWith(
      expect.objectContaining({
        supplierName: "Supplier A",
        items: [
          expect.objectContaining({
            productId: "prd-1",
            unitCost: 5000,
            unitCostText: "5000",
          }),
        ],
      }),
    );
  });

  it("prefills the readable server cost", async () => {
    mocks.listProducts.mockResolvedValue([product(12000)]);
    mount();
    const dialog = await openPurchaseForm();
    fillHeader(dialog!);

    const selects = dialog!.querySelectorAll<HTMLSelectElement>("select");
    select(selects[1]!, "prd-1");
    await wait(30);

    const cost = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Harga satuan"]',
    )!;
    expect(cost.value).toBe("12000");
  });
});

describe("supplier create retry", () => {
  it("retains the created supplier id when set-active fails", async () => {
    mocks.saveSupplier
      .mockRejectedValueOnce(
        new PartialSaveError("sup-new", new Error("active failed")),
      )
      .mockResolvedValueOnce({
        id: "sup-new",
        name: "Supplier Baru",
        active: true,
      });
    mount();
    await wait(90);

    const supplierTab = [
      ...document.querySelectorAll<HTMLElement>('[role="tab"]'),
    ].find((tab) => tab.textContent?.includes("Supplier"));
    expect(supplierTab).toBeDefined();
    click(supplierTab!);
    await wait(60);

    const addButton = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Tambah Supplier"),
    );
    expect(addButton).toBeDefined();
    click(addButton!);
    await wait(40);

    const labelElement = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("Nama supplier"),
    );
    expect(labelElement).toBeDefined();
    const nameInput = document.getElementById(
      labelElement!.htmlFor,
    ) as HTMLInputElement;
    nameInput.value = "Supplier Baru";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan",
    );
    expect(saveButton).toBeDefined();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveSupplier).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Edit Supplier");
    expect(document.body.textContent).toContain(
      "Data tersimpan, tetapi status aktif gagal diubah.",
    );
    expect(document.body.textContent).toContain("active failed");
    expect(saveButton!.isConnected).toBe(true);

    click(saveButton!);
    await wait(60);
    expect(mocks.saveSupplier).toHaveBeenCalledTimes(2);
    expect(mocks.saveSupplier.mock.calls[1]?.[0]).toMatchObject({
      id: "sup-new",
    });
  });
});
