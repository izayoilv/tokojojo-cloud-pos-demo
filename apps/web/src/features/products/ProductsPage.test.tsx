// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { PartialSaveError } from "../../data/mutations";
import type { Product } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listProducts: vi.fn(),
  listCategories: vi.fn(async () => ["Sembako"]),
  setProductActive: vi.fn(),
  saveProduct: vi.fn(),
}));

vi.mock("@solidjs/router", () => ({
  useLocation: () => ({ query: {} }),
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
    listProducts: mocks.listProducts,
    listCategories: mocks.listCategories,
    setProductActive: mocks.setProductActive,
    saveProduct: mocks.saveProduct,
  },
}));

import { ProductsPage } from "./ProductsPage";

const product = (id: string, name: string, active = true): Product => ({
  id,
  sku: `SKU-${id}`,
  barcode: `899-${id}`,
  name,
  category: "Sembako",
  brand: "",
  unit: "Pcs",
  cost: 1000,
  price: 2000,
  warehouseStock: 5,
  storeStock: 2,
  minStock: 1,
  minStoreStock: 1,
  color: "",
  active,
  units: [
    {
      id: `unit-${id}`,
      name: "Pcs",
      conversionQty: 1,
      sellingPrice: 2000,
      barcode: `899-${id}`,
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

const changeCheckbox = (element: HTMLInputElement, checked: boolean) => {
  element.checked = checked;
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
          <ProductsPage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return { root, queryClient };
}

function checkboxByLabel(root: HTMLElement, label: string) {
  const labelElement = [...root.querySelectorAll("label")].find((entry) =>
    entry.textContent?.includes(label),
  );
  return labelElement?.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("product archive and restore failures", () => {
  it("handles a partial archive batch, invalidates, and reports failures", async () => {
    mocks.listProducts.mockResolvedValue([
      product("prd-1", "Beras Satu"),
      product("prd-2", "Beras Dua"),
    ]);
    mocks.setProductActive.mockImplementation(async (id: string) => {
      if (id === "prd-2") throw new Error("gagal arsip");
      return null;
    });
    const { root } = mount();
    await wait(100);
    expect(mocks.listProducts).toHaveBeenCalledTimes(1);

    changeCheckbox(checkboxByLabel(root, "Pilih Beras Satu")!, true);
    changeCheckbox(checkboxByLabel(root, "Pilih Beras Dua")!, true);
    await wait(40);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Arsipkan",
      )!,
    );
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    click(
      [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Arsipkan",
      )!,
    );
    await wait(100);

    expect(mocks.setProductActive).toHaveBeenCalledTimes(2);
    expect(mocks.listProducts.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain("1 produk diarsipkan");
    expect(document.body.textContent).toContain("1 gagal");
  });

  it("invalidates and reports a restore failure", async () => {
    mocks.listProducts.mockResolvedValue([
      product("prd-1", "Beras Satu", false),
    ]);
    mocks.setProductActive.mockRejectedValue(new Error("gagal pulih"));
    const { root } = mount();
    await wait(100);

    changeCheckbox(checkboxByLabel(root, "Tampilkan arsip")!, true);
    await wait(60);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Pulihkan",
      )!,
    );
    await wait(100);

    expect(mocks.setProductActive).toHaveBeenCalledWith("prd-1", true);
    expect(mocks.listProducts.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain("Gagal memulihkan produk");
  });

  it("ignores a double click on batch archive", async () => {
    mocks.listProducts.mockResolvedValue([
      product("prd-1", "Beras Satu"),
      product("prd-2", "Beras Dua"),
    ]);
    let resolveActive: (() => void) | undefined;
    mocks.setProductActive.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveActive = resolve;
        }),
    );
    const { root } = mount();
    await wait(100);
    changeCheckbox(checkboxByLabel(root, "Pilih Beras Satu")!, true);
    changeCheckbox(checkboxByLabel(root, "Pilih Beras Dua")!, true);
    await wait(40);
    click(
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Arsipkan",
      )!,
    );
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    const confirm = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Arsipkan",
    )!;
    click(confirm);
    click(confirm);
    await wait(40);
    expect(mocks.setProductActive).toHaveBeenCalledTimes(2);
    resolveActive?.();
    await wait(60);
  });

  it("clears stale ids from the selection after products refresh", async () => {
    mocks.listProducts.mockResolvedValueOnce([
      product("prd-1", "Beras Satu"),
      product("prd-2", "Beras Dua"),
    ]);
    mocks.listProducts.mockResolvedValue([product("prd-1", "Beras Satu")]);
    const { root, queryClient } = mount();
    await wait(100);
    changeCheckbox(checkboxByLabel(root, "Pilih Beras Satu")!, true);
    changeCheckbox(checkboxByLabel(root, "Pilih Beras Dua")!, true);
    await wait(40);
    expect(root.textContent).toContain("2 produk dipilih");

    await queryClient.refetchQueries();
    await wait(100);

    expect(root.textContent).toContain("1 produk dipilih");
    expect(root.textContent).not.toContain("2 produk dipilih");
  });

  it("ignores a double click on product restore", async () => {
    mocks.listProducts.mockResolvedValue([
      product("prd-1", "Beras Satu", false),
    ]);
    let resolveRestore: (() => void) | undefined;
    mocks.setProductActive.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRestore = resolve;
        }),
    );
    const { root } = mount();
    await wait(100);
    changeCheckbox(checkboxByLabel(root, "Tampilkan arsip")!, true);
    await wait(60);
    const restore = [...root.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Pulihkan",
    )!;
    click(restore);
    click(restore);
    await wait(40);
    expect(mocks.setProductActive).toHaveBeenCalledTimes(1);
    resolveRestore?.();
    await wait(60);
  });
});

describe("product update partial save", () => {
  it("invalidates products and shows the original error when set-active fails", async () => {
    mocks.listProducts.mockResolvedValue([product("prd-edit", "Beras Lama")]);
    mocks.saveProduct.mockRejectedValueOnce(
      new PartialSaveError("prd-edit", new AppError("FORBIDDEN"), false),
    );
    const { root } = mount();
    await wait(100);
    expect(mocks.listProducts).toHaveBeenCalledTimes(1);

    const editButton = [...root.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Edit",
    );
    expect(editButton).toBeDefined();
    click(editButton!);
    await wait(60);

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    expect(saveButton).toBeDefined();
    click(saveButton!);
    await wait(150);

    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(mocks.listProducts.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(document.body.textContent).toContain(
      "Data tersimpan, tetapi status aktif gagal diubah.",
    );
    expect(document.body.textContent).toContain("Anda tidak punya akses.");
  });
});
