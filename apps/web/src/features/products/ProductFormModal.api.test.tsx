// @vitest-environment happy-dom
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Product } from "../../data/types";
import {
  graphqlData,
  graphqlFailure,
  jsonResponse,
  resetCsrfCookie,
  setCsrfCookie,
  stubFetch,
  type StubRequest,
} from "../../test/fetchStub";

const productId = "22222222-2222-4222-8222-222222222222";
const unitId = "11111111-1111-4111-8111-111111111111";
const emptyPage = { page: 1, pageSize: 100, total: 0, totalPages: 1 };
const productNode = {
  id: productId,
  sku: "SKU-BARU",
  name: "Beras Baru",
  isActive: false,
  categoryId: "cat-1",
  baseUnit: "Pcs",
  avgCost: null,
  category: { id: "cat-1", name: "Sembako" },
  thresholds: [
    { location: "WAREHOUSE", minQty: "20.000" },
    { location: "STORE", minQty: "8.000" },
  ],
  units: [
    {
      id: unitId,
      productId,
      unitName: "Pcs",
      conversionQty: "1.000",
      sellingPrice: "15000.00",
      barcode: "8999000001",
    },
  ],
};

const operation = (request: StubRequest) => request.body?.operationName;

let stub: ReturnType<typeof stubFetch> | undefined;
let dispose: (() => void) | undefined;

function click(element: Element) {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );
}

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

beforeEach(() => {
  vi.stubEnv("VITE_DATA_SOURCE", "api");
  setCsrfCookie("csrf-one");
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  stub?.restore();
  stub = undefined;
  resetCsrfCookie();
  vi.unstubAllEnvs();
});

describe("product partial save retry through the real adapter", () => {
  it("reloads the created product and keeps its real productUnitId", async () => {
    let created = false;
    let setActiveAttempts = 0;
    const { ProductFormModal } = await import("./ProductFormModal");
    stub = stubFetch((request: StubRequest) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          created = true;
          return graphqlData({ createProduct: productNode });
        case "WebProducts":
          return graphqlData({
            products: {
              pageInfo: emptyPage,
              items: created ? [productNode] : [],
            },
          });
        case "WebStockBalances":
          return graphqlData({
            stockBalances: { pageInfo: emptyPage, items: [] },
          });
        case "WebSetProductActive":
          setActiveAttempts += 1;
          if (setActiveAttempts === 1) {
            return jsonResponse({ message: "boom" }, 503);
          }
          return graphqlData({
            setProductActive: { ...productNode, isActive: true },
          });
        case "WebUpdateProduct": {
          const input = request.body?.variables?.input as {
            units?: Array<{ productUnitId?: string }>;
          };
          const units = input.units ?? [];
          const valid =
            units.length === 1 && units[0]?.productUnitId === unitId;
          if (!valid) {
            return graphqlFailure(
              "VALIDATION_FAILED",
              "Produk harus memiliki tepat satu unit dasar dengan conversionQty = 1.",
            );
          }
          return graphqlData({ updateProduct: productNode });
        }
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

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
    await new Promise((resolve) => setTimeout(resolve, 30));
    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    click(saveButton!);
    await vi.waitFor(
      () =>
        expect(
          stub!.calls.some((call) => operation(call) === "WebCreateProduct"),
        ).toBe(true),
      { timeout: 2000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Edit Produk");

    click(saveButton!);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), {
      timeout: 2000,
    });
    const updateCall = stub.calls.find(
      (call) => operation(call) === "WebUpdateProduct",
    );
    expect(updateCall).toBeDefined();
    expect(
      (
        updateCall!.body?.variables?.input as {
          units: Array<{ productUnitId?: string }>;
        }
      ).units[0]?.productUnitId,
    ).toBe(unitId);
    expect(document.body.textContent).not.toContain("tepat satu unit dasar");
  });

  it("locks the unit editor after reload failure and reloads via button without losing edits", async () => {
    let created = false;
    let productListCalls = 0;
    let setActiveAttempts = 0;
    const { ProductFormModal } = await import("./ProductFormModal");
    stub = stubFetch((request: StubRequest) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          created = true;
          return graphqlData({ createProduct: productNode });
        case "WebProducts":
          productListCalls += 1;
          if (created && productListCalls === 3) {
            throw new TypeError("reload gagal");
          }
          return graphqlData({
            products: {
              pageInfo: emptyPage,
              items: created ? [productNode] : [],
            },
          });
        case "WebStockBalances":
          return graphqlData({
            stockBalances: { pageInfo: emptyPage, items: [] },
          });
        case "WebSetProductActive":
          setActiveAttempts += 1;
          if (setActiveAttempts === 1) {
            return jsonResponse({ message: "boom" }, 503);
          }
          return graphqlData({
            setProductActive: { ...productNode, isActive: true },
          });
        case "WebUpdateProduct": {
          const input = request.body?.variables?.input as {
            name?: string;
            units?: Array<{ productUnitId?: string }>;
          };
          if (input.units?.[0]?.productUnitId !== unitId) {
            return graphqlFailure(
              "VALIDATION_FAILED",
              "Produk harus memiliki tepat satu unit dasar dengan conversionQty = 1.",
            );
          }
          return graphqlData({ updateProduct: productNode });
        }
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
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
    await new Promise((resolve) => setTimeout(resolve, 30));
    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");
    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    click(saveButton!);
    await vi.waitFor(
      () =>
        expect(
          stub!.calls.some((call) => operation(call) === "WebCreateProduct"),
        ).toBe(true),
      { timeout: 2000 },
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Satuan produk belum berhasil dimuat ulang",
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (
        document.querySelector(
          'input[aria-label="Nama satuan"]',
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    const reloadButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Muat ulang",
    );
    expect(reloadButton).toBeDefined();

    setField("Nama produk", "Beras Baru Revisi");
    click(saveButton!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Klik Muat ulang"),
    );
    expect(
      stub.calls.some((call) => operation(call) === "WebUpdateProduct"),
    ).toBe(false);

    click(reloadButton!);
    await vi.waitFor(() =>
      expect(
        (
          document.querySelector(
            'input[aria-label="Nama satuan"]',
          ) as HTMLInputElement
        ).disabled,
      ).toBe(false),
    );
    click(saveButton!);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), {
      timeout: 2000,
    });
    const updateCall = stub.calls.find(
      (call) => operation(call) === "WebUpdateProduct",
    );
    const updateInput = updateCall!.body?.variables?.input as {
      name?: string;
      units: Array<{ productUnitId?: string }>;
    };
    expect(updateInput.name).toBe("Beras Baru Revisi");
    expect(updateInput.units[0]?.productUnitId).toBe(unitId);
  });

  it("keeps the unit editor locked when explicit reload fails again", async () => {
    let created = false;
    let productListCalls = 0;
    const { ProductFormModal } = await import("./ProductFormModal");
    stub = stubFetch((request: StubRequest) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          created = true;
          return graphqlData({ createProduct: productNode });
        case "WebProducts":
          productListCalls += 1;
          if (!created) {
            return graphqlData({
              products: { pageInfo: emptyPage, items: [] },
            });
          }
          if (productListCalls === 3 || productListCalls >= 4) {
            throw new TypeError("reload gagal");
          }
          return graphqlData({
            products: { pageInfo: emptyPage, items: [productNode] },
          });
        case "WebStockBalances":
          return graphqlData({
            stockBalances: { pageInfo: emptyPage, items: [] },
          });
        case "WebSetProductActive":
          return jsonResponse({ message: "boom" }, 503);
        case "WebUpdateProduct":
          throw new Error("update must not be sent");
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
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
    await new Promise((resolve) => setTimeout(resolve, 30));
    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");
    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    click(saveButton!);
    await vi.waitFor(
      () =>
        expect(
          stub!.calls.some((call) => operation(call) === "WebCreateProduct"),
        ).toBe(true),
      { timeout: 2000 },
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Satuan produk belum berhasil dimuat ulang",
      ),
    );

    click(saveButton!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Klik Muat ulang"),
    );
    expect(
      stub.calls.some((call) => operation(call) === "WebUpdateProduct"),
    ).toBe(false);

    const reloadButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Muat ulang",
    );
    click(reloadButton!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Gagal memuat ulang satuan produk",
      ),
    );
    expect(
      (
        document.querySelector(
          'input[aria-label="Nama satuan"]',
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(
      stub.calls.some((call) => operation(call) === "WebUpdateProduct"),
    ).toBe(false);
    expect(
      stub.calls
        .filter((call) => operation(call) === "WebSetProductActive")
        .every(
          (call) =>
            !JSON.stringify(call.body?.variables?.input ?? {}).includes(
              "PU-NEW",
            ),
        ),
    ).toBe(true);
  });
});

describe("unit conflict error messages", () => {
  it("surfaces the server conflict message from the real GraphQL path", async () => {
    const existingProduct = {
      id: productId,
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
          id: unitId,
          name: "Pcs",
          conversionQty: 1,
          sellingPrice: 15000,
          barcode: "8999000001",
          isBase: true,
        },
      ],
      active: true,
    } satisfies Product;
    const { ProductFormModal } = await import("./ProductFormModal");
    stub = stubFetch((request: StubRequest) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebProducts":
          return graphqlData({
            products: { pageInfo: emptyPage, items: [productNode] },
          });
        case "WebStockBalances":
          return graphqlData({
            stockBalances: { pageInfo: emptyPage, items: [] },
          });
        case "WebUpdateProduct":
          return graphqlFailure(
            "CONFLICT",
            "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
          );
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const root = document.createElement("div");
    document.body.append(root);
    const onClose = vi.fn();
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={existingProduct}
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
    await new Promise((resolve) => setTimeout(resolve, 30));

    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      )!,
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Edit Produk");
  });
});
