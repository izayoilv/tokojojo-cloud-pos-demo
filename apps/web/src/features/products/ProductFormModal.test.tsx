// @vitest-environment happy-dom
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { PartialSaveError } from "../../data/mutations";
import type { Product } from "../../data/types";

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
