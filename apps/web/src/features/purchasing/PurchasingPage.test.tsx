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
      name: "Supplier A",
      phone: "0778-123456",
      address: "Batam Centre",
      notes: "Catatan lama",
      payable: 0,
      active: true,
    },
  ]),
  listPayables: vi.fn(async () => []),
  listProducts: vi.fn(),
  saveSupplier: vi.fn(),
  setSupplierActive: vi.fn<(id: string, active: boolean) => Promise<unknown>>(
    async () => undefined,
  ),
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
    setSupplierActive: mocks.setSupplierActive,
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

describe("purchase line input focus", () => {
  it("keeps focus in quantity and unit cost while typing", async () => {
    mocks.listProducts.mockResolvedValue([product(12000)]);
    mount();
    const dialog = await openPurchaseForm();
    fillHeader(dialog!);
    const selects = dialog!.querySelectorAll<HTMLSelectElement>("select");
    select(selects[1]!, "prd-1");
    await wait(30);

    const quantity = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah"]',
    )!;
    quantity.focus();
    input(quantity, "2");
    expect(document.activeElement).toBe(quantity);
    input(quantity, "3");
    expect(document.activeElement).toBe(quantity);
    expect(quantity.value).toBe("3");

    const cost = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Harga satuan"]',
    )!;
    cost.focus();
    input(cost, "1");
    expect(document.activeElement).toBe(cost);
    input(cost, "12000");
    expect(document.activeElement).toBe(cost);
    expect(cost.value).toBe("12000");
  });

  it("keeps the remaining line in sync after adding and removing rows", async () => {
    const second = {
      ...product(2000),
      id: "prd-2",
      sku: "SKU-2",
      barcode: "899-2",
      name: "Gula",
      units: [
        {
          ...product(2000).units[0]!,
          id: "unit-2",
          barcode: "899-2",
        },
      ],
    };
    mocks.listProducts.mockResolvedValue([product(12000), second]);
    mount();
    const dialog = await openPurchaseForm();
    fillHeader(dialog!);

    let productSelects = [
      ...dialog!.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk"]',
      ),
    ];
    select(productSelects[0]!, "prd-1");
    await wait(20);
    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tambah barang",
      )!,
    );
    await wait(20);
    productSelects = [
      ...dialog!.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk"]',
      ),
    ];
    expect(productSelects).toHaveLength(2);
    select(productSelects[1]!, "prd-2");
    await wait(20);

    click(
      dialog!.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Hapus barang"]',
      )[0]!,
    );
    await wait(20);
    productSelects = [
      ...dialog!.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk"]',
      ),
    ];
    expect(productSelects).toHaveLength(1);
    expect(productSelects[0]!.value).toBe("prd-2");
    expect(
      dialog!.querySelector<HTMLInputElement>(
        'input[aria-label="Harga satuan"]',
      )?.value,
    ).toBe("2000");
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

describe("supplier management", () => {
  const supplier = (overrides: Record<string, unknown> = {}) => ({
    id: "sup-1",
    name: "Supplier A",
    phone: "0778-123456",
    address: "Batam Centre",
    notes: "Catatan lama",
    payable: 0,
    active: true,
    ...overrides,
  });

  const setField = (label: string, value: string) => {
    const labelElement = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith(label),
    );
    expect(labelElement).toBeDefined();
    const field = document.getElementById(labelElement!.htmlFor) as
      HTMLInputElement | HTMLTextAreaElement | null;
    expect(field).not.toBeNull();
    field!.value = value;
    field!.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const openSupplierTab = async () => {
    const root = mount();
    await wait(90);
    const supplierTab = [
      ...root.querySelectorAll<HTMLElement>('[role="tab"]'),
    ].find((tab) => tab.textContent?.includes("Supplier"));
    expect(supplierTab).toBeDefined();
    click(supplierTab!);
    await wait(60);
    return root;
  };

  beforeEach(() => {
    mocks.listSuppliers.mockImplementation(async () => [supplier()]);
    mocks.saveSupplier.mockReset();
    mocks.setSupplierActive.mockReset();
  });

  it("shows API-backed supplier columns and edits name, contact details, notes, and status", async () => {
    const root = await openSupplierTab();

    expect(root.textContent).not.toContain("Kode");
    expect(root.textContent).not.toContain("Kontak");
    expect(root.textContent).not.toContain("Term");
    expect(root.textContent).toContain("Batam Centre");
    expect(root.textContent).toContain("Catatan lama");

    const row = [...root.querySelectorAll("tbody tr")].find((entry) =>
      entry.textContent?.includes("Supplier A"),
    );
    expect(row).toBeDefined();
    click(
      [...row!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Edit",
      )!,
    );
    await wait(40);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Edit Supplier");
    const valueOf = (label: string) => {
      const labelElement = [...document.querySelectorAll("label")].find(
        (entry) => entry.textContent?.trim().startsWith(label),
      );
      expect(labelElement).toBeDefined();
      return (
        document.getElementById(labelElement!.htmlFor) as
          HTMLInputElement | HTMLTextAreaElement
      ).value;
    };
    expect(valueOf("Nama supplier")).toBe("Supplier A");
    expect(valueOf("Telepon")).toBe("0778-123456");
    expect(valueOf("Alamat")).toBe("Batam Centre");
    expect(valueOf("Catatan")).toBe("Catatan lama");
    const statusLabel = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("Status"),
    );
    expect(statusLabel).toBeDefined();
    const status = document.getElementById(
      statusLabel!.htmlFor,
    ) as HTMLSelectElement;
    expect(status.value).toBe("active");
    setField("Nama supplier", "Supplier Baru");
    setField("Telepon", "0812-0000");
    setField("Alamat", "Jl. Baru 1");
    setField("Catatan", "Kirim pagi");
    select(status, "inactive");
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan",
      )!,
    );
    await wait(80);

    const payload = mocks.saveSupplier.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload).toMatchObject({
      id: "sup-1",
      name: "Supplier Baru",
      phone: "0812-0000",
      address: "Jl. Baru 1",
      notes: "Kirim pagi",
      active: false,
      payable: 0,
    });
    expect(payload).not.toHaveProperty("code");
    expect(payload).not.toHaveProperty("contact");
    expect(payload).not.toHaveProperty("termDays");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("creates a supplier with address, notes, and inactive status", async () => {
    mocks.saveSupplier.mockResolvedValueOnce(supplier());
    await openSupplierTab();

    click(
      [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Tambah Supplier"),
      )!,
    );
    await wait(40);
    setField("Nama supplier", "Supplier Baru");
    setField("Telepon", "0813-1111");
    setField("Alamat", "Batu Aji");
    setField("Catatan", "Bayar transfer");
    const statusLabel = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("Status"),
    );
    const status = document.getElementById(
      statusLabel!.htmlFor,
    ) as HTMLSelectElement;
    select(status, "inactive");
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan",
      )!,
    );
    await wait(80);

    expect(mocks.saveSupplier).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "",
        name: "Supplier Baru",
        phone: "0813-1111",
        address: "Batu Aji",
        notes: "Bayar transfer",
        active: false,
      }),
    );
  });

  it("toggles supplier active status from the row and refreshes", async () => {
    let active = true;
    mocks.listSuppliers.mockImplementation(async () => [supplier({ active })]);
    mocks.setSupplierActive.mockImplementation(
      async (_id: string, next: boolean) => {
        active = next;
        return supplier({ active });
      },
    );
    const root = await openSupplierTab();

    const row = [...root.querySelectorAll("tbody tr")].find((entry) =>
      entry.textContent?.includes("Supplier A"),
    );
    click(
      [...row!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Nonaktifkan",
      )!,
    );
    await wait(100);

    expect(mocks.setSupplierActive).toHaveBeenCalledWith("sup-1", false);
    expect(mocks.listSuppliers.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(root.textContent).not.toContain("Nonaktifkan");
    expect(root.textContent).toContain("Nonaktif");
    expect(root.textContent).toContain("Aktifkan");
  });
});
