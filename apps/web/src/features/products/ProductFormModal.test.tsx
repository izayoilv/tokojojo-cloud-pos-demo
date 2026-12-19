// @vitest-environment happy-dom
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { PartialSaveError } from "../../data/mutations";
import type { Product, ProductUnit } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listProducts: vi.fn(async (): Promise<Product[]> => []),
  saveProduct: vi.fn(),
}));

vi.mock("../../data/repository", () => ({
  repository: {
    listProducts: mocks.listProducts,
    saveProduct: mocks.saveProduct,
  },
}));

import { ProductFormModal } from "./ProductFormModal";

const wait = (milliseconds = 40) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );

function setField(label: string, value: string) {
  const labelElement = [...document.querySelectorAll("label")].find((entry) =>
    entry.textContent?.trim().startsWith(label),
  );
  expect(labelElement).toBeDefined();
  const input = document.getElementById(
    labelElement!.htmlFor,
  ) as HTMLInputElement | null;
  expect(input).not.toBeNull();
  input!.value = value;
  input!.dispatchEvent(new Event("input", { bubbles: true }));
}

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("product create retry", () => {
  it("retains the created product id, validates it as edit mode, and locks SKU", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    let created = false;
    const createdProduct = {
      id: "prd-new",
      sku: "SKU-BARU",
      barcode: "8999000001",
      name: "Beras Baru",
      category: "Sembako",
      brand: "",
      unit: "Pcs",
      cost: null,
      price: 15000,
      warehouseStock: 0,
      storeStock: 0,
      minStock: 20,
      minStoreStock: 8,
      color: "#0F766E",
      units: [
        {
          id: "unit-new",
          name: "Pcs",
          conversionQty: 1,
          sellingPrice: 15000,
          barcode: "8999000001",
          isBase: true,
        },
      ],
      active: true,
    } satisfies Product;
    mocks.listProducts.mockImplementation(async () =>
      created ? [createdProduct] : [],
    );
    mocks.saveProduct
      .mockImplementationOnce(async () => {
        created = true;
        throw new PartialSaveError("prd-new", new Error("active failed"));
      })
      .mockResolvedValueOnce(createdProduct);

    const root = document.createElement("div");
    document.body.append(root);
    const onSaved = vi.fn();
    const onClose = vi.fn();
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={null}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={onClose}
            onSaved={onSaved}
          />
        </ToastProvider>
      ),
      root,
    );
    await wait(20);

    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    expect(saveButton).toBeDefined();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Edit Produk");
    const skuLabel = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("SKU"),
    );
    expect(
      (document.getElementById(skuLabel!.htmlFor) as HTMLInputElement).disabled,
    ).toBe(true);

    click(saveButton!);
    await wait(60);
    expect(mocks.saveProduct).toHaveBeenCalledTimes(2);
    expect(mocks.saveProduct.mock.calls[1]?.[0]).toMatchObject({
      id: "prd-new",
    });
    expect(document.body.textContent).not.toContain("SKU sudah digunakan");
  });

  it("catches a product list prefetch failure and keeps the form usable", async () => {
    mocks.listProducts.mockRejectedValueOnce(new Error("list gagal"));
    const root = document.createElement("div");
    document.body.append(root);
    const onClose = vi.fn();
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={null}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={onClose}
            onSaved={() => undefined}
          />
        </ToastProvider>
      ),
      root,
    );
    await wait(20);
    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);
    expect(mocks.saveProduct).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("list gagal");
  });
});

describe("editing an existing product", () => {
  it("keeps a newly added unit instead of reloading server units", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existingProduct = {
      id: "prd-edit",
      sku: "SKU-LAMA",
      barcode: "8999000001",
      name: "Beras Lama",
      category: "Sembako",
      brand: "Umum",
      unit: "Pcs",
      cost: null,
      price: 15000,
      warehouseStock: 0,
      storeStock: 0,
      minStock: 20,
      minStoreStock: 8,
      color: "#0F766E",
      units: [
        {
          id: "unit-existing",
          name: "Pcs",
          conversionQty: 1,
          sellingPrice: 15000,
          barcode: "8999000001",
          isBase: true,
        },
      ],
      active: true,
    } satisfies Product;
    mocks.listProducts.mockResolvedValue([existingProduct]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);

    const root = document.createElement("div");
    document.body.append(root);
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={existingProduct}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={() => undefined}
            onSaved={() => undefined}
          />
        </ToastProvider>
      ),
      root,
    );
    await wait(20);

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tambah satuan",
      )!,
    );
    const unitNames = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    expect(unitNames).toHaveLength(2);
    unitNames[1]!.value = "Dus";
    unitNames[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const conversions = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Konversi"]',
    );
    conversions[1]!.value = "12";
    conversions[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const unitBarcodes = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Barcode satuan"]',
    );
    unitBarcodes[1]!.value = "8999000002";
    unitBarcodes[1]!.dispatchEvent(new Event("input", { bubbles: true }));

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);

    expect(mocks.listProducts).toHaveBeenCalledTimes(1);
    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    const saved = mocks.saveProduct.mock.calls[0]?.[0] as Product;
    expect(saved.units).toHaveLength(2);
    expect(saved.units?.[0]?.id).toBe("unit-existing");
    expect(saved.units?.[1]?.id).toMatch(/^PU-NEW-/);
    expect(saved.units?.[1]?.name).toBe("Dus");
  });

  it("keeps the unit editor unlocked and shows the original error on partial update", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existingProduct = {
      id: "prd-edit",
      sku: "SKU-LAMA",
      barcode: "8999000001",
      name: "Beras Lama",
      category: "Sembako",
      brand: "",
      unit: "Pcs",
      cost: null,
      price: 15000,
      warehouseStock: 0,
      storeStock: 0,
      minStock: 20,
      minStoreStock: 8,
      color: "#0F766E",
      units: [
        {
          id: "unit-existing",
          name: "Pcs",
          conversionQty: 1,
          sellingPrice: 15000,
          barcode: "8999000001",
          isBase: true,
        },
      ],
      active: true,
    } satisfies Product;
    mocks.listProducts
      .mockResolvedValueOnce([existingProduct])
      .mockRejectedValueOnce(new Error("reload gagal"));
    mocks.saveProduct.mockRejectedValueOnce(
      new PartialSaveError("prd-edit", new AppError("FORBIDDEN"), false),
    );

    const root = document.createElement("div");
    document.body.append(root);
    const onSaved = vi.fn();
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={existingProduct}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={() => undefined}
            onSaved={onSaved}
          />
        </ToastProvider>
      ),
      root,
    );
    await wait(20);

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    expect(saveButton).toBeDefined();
    click(saveButton!);
    await wait(80);

    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(mocks.listProducts).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      "Data tersimpan, tetapi status aktif gagal diubah.",
    );
    expect(document.body.textContent).toContain("Anda tidak punya akses.");
    expect(document.body.textContent).not.toContain("Editor satuan dikunci");
    const unitName = document.querySelector<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    expect(unitName?.disabled).toBe(false);
  });
});

describe("unit editor defaults and guards", () => {
  beforeEach(() => {
    mocks.listProducts.mockReset();
    mocks.saveProduct.mockReset();
  });

  const baseUnit: ProductUnit = {
    id: "unit-base",
    name: "Pcs",
    conversionQty: 1,
    sellingPrice: 15000,
    barcode: "8999000001",
    isBase: true,
  };
  const extraUnit: ProductUnit = {
    id: "unit-dus",
    name: "Dus",
    conversionQty: 12,
    sellingPrice: 180000,
    barcode: "8999000002",
    isBase: false,
  };

  const productWith = (units: ProductUnit[] = [baseUnit]): Product => ({
    id: "prd-edit",
    sku: "SKU-LAMA",
    barcode: "8999000001",
    name: "Beras Lama",
    category: "Sembako",
    brand: "",
    unit: "Pcs",
    cost: null,
    price: 15000,
    warehouseStock: 0,
    storeStock: 0,
    minStock: 20,
    minStoreStock: 8,
    color: "#0F766E",
    units,
    active: true,
  });

  const renderModal = (product: Product) => {
    const root = document.createElement("div");
    document.body.append(root);
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={product}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={() => undefined}
            onSaved={() => undefined}
          />
        </ToastProvider>
      ),
      root,
    );
  };

  it("adds a non-base unit with unique defaults, visible labels, and guidance", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith();
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);
    renderModal(existing);
    await wait(20);

    expect(document.body.textContent).toContain(
      "memakai Harga jual dasar dan Barcode utama",
    );
    for (const label of ["Nama satuan", "Konversi", "Harga jual", "Barcode"]) {
      expect(document.body.textContent).toContain(label);
    }

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Tambah satuan",
      )!,
    );
    await wait(20);

    const names = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    const conversions = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Konversi"]',
    );
    const prices = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Harga jual satuan"]',
    );
    const barcodes = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Barcode satuan"]',
    );
    expect(names).toHaveLength(2);
    expect(names[0]!.value).toBe("Pcs");
    expect(names[1]!.value).not.toBe("Pcs");
    expect(conversions[0]!.value).toBe("1");
    expect(conversions[1]!.value).toBe("2");
    expect(prices[0]!.disabled).toBe(true);
    expect(prices[0]!.value).toBe("15000");
    expect(prices[1]!.disabled).toBe(false);
    expect(prices[1]!.value).toBe("30000");
    expect(barcodes[0]!.disabled).toBe(true);
    expect(barcodes[0]!.value).toBe("8999000001");
    expect(barcodes[1]!.disabled).toBe(false);
    expect(barcodes[1]!.value).toBe("");

    names[1]!.value = "Dus";
    names[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const updatedBarcodes = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Barcode satuan"]',
    );
    updatedBarcodes[1]!.value = "8999000002";
    updatedBarcodes[1]!.dispatchEvent(new Event("input", { bubbles: true }));

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);

    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    const saved = mocks.saveProduct.mock.calls[0]?.[0] as Product;
    expect(saved.units).toHaveLength(2);
    expect(saved.units?.[0]?.isBase).toBe(true);
    expect(saved.units?.[1]).toMatchObject({
      name: "Dus",
      conversionQty: 2,
      sellingPrice: 30000,
      barcode: "8999000002",
      isBase: false,
    });
  });

  it("keeps focus in a unit row while typing", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith([baseUnit, extraUnit]);
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);
    renderModal(existing);
    await wait(20);

    const names = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    const name = names[1]!;
    name.focus();
    name.value = "D";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(10);
    expect(document.activeElement).toBe(name);
    name.value = "Dus";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(10);
    expect(document.activeElement).toBe(name);

    const conversions = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Konversi"]',
    );
    const conversion = conversions[1]!;
    conversion.focus();
    conversion.value = "24";
    conversion.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(10);
    expect(document.activeElement).toBe(conversion);
    expect(conversion.value).toBe("24");
  });

  it("blocks deleting the only base unit until another unit becomes conversion 1", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith([baseUnit, extraUnit]);
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);
    renderModal(existing);
    await wait(20);

    const deleteUnit = (index: number) => {
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Hapus satuan"]',
      );
      click(buttons[index]!);
    };

    deleteUnit(0);
    await wait(20);
    expect(
      document.querySelectorAll('input[aria-label="Nama satuan"]'),
    ).toHaveLength(2);
    expect(document.body.textContent).toContain(
      "Satuan dasar tidak dapat dihapus tanpa pengganti",
    );

    const conversions = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Konversi"]',
    );
    conversions[1]!.value = "1";
    conversions[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(20);
    deleteUnit(0);
    await wait(20);

    const remaining = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.value).toBe("Dus");
    expect(document.body.textContent).not.toContain(
      "Satuan dasar tidak dapat dihapus",
    );
  });

  it("omits a deleted non-base unit from the saved payload", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith([baseUnit, extraUnit]);
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);
    renderModal(existing);
    await wait(20);

    click(
      document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Hapus satuan"]',
      )[1]!,
    );
    await wait(20);
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);

    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    const saved = mocks.saveProduct.mock.calls[0]?.[0] as Product;
    expect(saved.units?.map((entry) => entry.id)).toEqual(["unit-base"]);
  });

  it("keeps an API unit conflict message visible without closing", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith();
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockRejectedValueOnce(
      new Error("Unit produk sudah dipakai transaksi dan tidak dapat dihapus."),
    );
    renderModal(existing);
    await wait(20);

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);

    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
    );
    expect(document.body.textContent).toContain("Edit Produk");
  });

  it("hides unsupported API placeholder fields", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith();
    renderModal(existing);
    await wait(20);

    expect(document.body.textContent).not.toContain("Merek");
    expect(document.body.textContent).not.toContain("HPP dasar");
    expect(document.body.textContent).not.toContain("Catatan internal");
  });

  it("saves updated fields for an existing non-base unit", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const existing = productWith([baseUnit, extraUnit]);
    mocks.listProducts.mockResolvedValue([existing]);
    mocks.saveProduct.mockImplementation(async (product: Product) => product);
    renderModal(existing);
    await wait(20);

    const names = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Nama satuan"]',
    );
    names[1]!.value = "Lusin";
    names[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const prices = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Harga jual satuan"]',
    );
    prices[1]!.value = "175000";
    prices[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const barcodes = document.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Barcode satuan"]',
    );
    barcodes[1]!.value = "8999000009";
    barcodes[1]!.dispatchEvent(new Event("input", { bubbles: true }));

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await wait(60);

    const saved = mocks.saveProduct.mock.calls[0]?.[0] as Product;
    expect(saved.units?.[1]).toMatchObject({
      id: "unit-dus",
      name: "Lusin",
      conversionQty: 12,
      sellingPrice: 175000,
      barcode: "8999000009",
      isBase: false,
    });
  });
});
