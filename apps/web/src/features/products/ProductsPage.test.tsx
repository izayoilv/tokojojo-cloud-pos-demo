// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { MutationOutcomeUnknown, PartialSaveError } from "../../data/mutations";
import type { Product } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listProducts: vi.fn(),
  listCategories: vi.fn(async () => ["Sembako"]),
  createCategory: vi.fn(),
  renameCategory: vi.fn(),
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
    createCategory: mocks.createCategory,
    renameCategory: mocks.renameCategory,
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

describe("category management", () => {
  const buttonByText = (container: ParentNode, text: string) =>
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === text,
    );

  const setInputValue = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  beforeEach(() => {
    mocks.listCategories.mockImplementation(async () => ["Sembako"]);
    mocks.createCategory.mockReset();
    mocks.renameCategory.mockReset();
  });

  it("creates a category from the management modal and refreshes categories", async () => {
    let categories = ["Sembako"];
    mocks.listProducts.mockResolvedValue([]);
    mocks.listCategories.mockImplementation(async () => [...categories]);
    mocks.createCategory.mockImplementation(async (name: string) => {
      categories = [...categories, name].sort();
      return name;
    });
    const { root } = mount();
    await wait(100);

    click(buttonByText(root, "Kelola Kategori")!);
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Kelola Kategori");

    const label = [...dialog!.querySelectorAll("label")].find((entry) =>
      entry.textContent?.includes("Nama kategori baru"),
    );
    expect(label).toBeDefined();
    const input = document.getElementById(
      label!.htmlFor,
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    setInputValue(input!, "Minuman");
    click(buttonByText(dialog!, "Tambah kategori")!);
    await wait(120);

    expect(mocks.createCategory).toHaveBeenCalledWith("Minuman");
    expect(mocks.listCategories.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(dialog?.textContent).toContain("Minuman");
  });

  it("renames a category and refreshes categories and products", async () => {
    let categories = ["Sembako"];
    let products = [product("prd-1", "Beras Satu")];
    mocks.listProducts.mockImplementation(async () => products);
    mocks.listCategories.mockImplementation(async () => [...categories]);
    mocks.renameCategory.mockImplementation(
      async (current: string, next: string) => {
        categories = categories
          .map((name) => (name === current ? next : name))
          .sort();
        products = products.map((entry) =>
          entry.category === current ? { ...entry, category: next } : entry,
        );
        return next;
      },
    );
    const { root } = mount();
    await wait(100);
    const categoryFilter = root.querySelector<HTMLSelectElement>(
      'select[aria-label="Kategori"]',
    )!;
    categoryFilter.value = "Sembako";
    categoryFilter.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(30);
    expect(root.textContent).toContain("Beras Satu");

    click(buttonByText(root, "Kelola Kategori")!);
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    click(dialog!.querySelector('button[aria-label="Ubah nama Sembako"]')!);
    await wait(30);
    const input = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Nama baru untuk Sembako"]',
    );
    expect(input).not.toBeNull();
    setInputValue(input!, "Bahan Pokok");
    click(buttonByText(dialog!, "Simpan nama")!);
    await wait(120);

    expect(mocks.renameCategory).toHaveBeenCalledWith("Sembako", "Bahan Pokok");
    expect(mocks.listProducts.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.listCategories.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(categoryFilter.value).toBe("");
    expect(root.textContent).toContain("Beras Satu");
    expect(dialog?.textContent).toContain("Bahan Pokok");
    expect(dialog?.textContent).not.toContain("Sembako");
  });

  it("selects a category when categories arrive after the product form opens", async () => {
    let resolveCategories: ((value: string[]) => void) | undefined;
    mocks.listProducts.mockResolvedValue([]);
    mocks.listCategories.mockImplementation(
      () =>
        new Promise<string[]>((resolve) => {
          resolveCategories = resolve;
        }),
    );
    const { root } = mount();
    await wait(60);

    click(buttonByText(root, "Tambah Produk")!);
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Belum ada kategori");

    resolveCategories?.(["Sembako"]);
    await wait(80);
    const categoryLabel = [...dialog!.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("Kategori"),
    );
    const categorySelect = document.getElementById(
      categoryLabel!.htmlFor,
    ) as HTMLSelectElement | null;
    expect(categorySelect?.value).toBe("Sembako");
    expect(
      (buttonByText(dialog!, "Simpan perubahan") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("refreshes categories after an unknown create outcome", async () => {
    mocks.listProducts.mockResolvedValue([]);
    mocks.createCategory.mockRejectedValueOnce(new MutationOutcomeUnknown());
    const { root } = mount();
    await wait(100);

    click(buttonByText(root, "Kelola Kategori")!);
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    const label = [...dialog!.querySelectorAll("label")].find((entry) =>
      entry.textContent?.includes("Nama kategori baru"),
    );
    const input = document.getElementById(
      label!.htmlFor,
    ) as HTMLInputElement | null;
    setInputValue(input!, "Minuman");
    click(buttonByText(dialog!, "Tambah kategori")!);
    await wait(120);

    expect(mocks.createCategory).toHaveBeenCalledWith("Minuman");
    expect(mocks.listCategories.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain(
      "Status tidak diketahui. Muat ulang dan periksa data terbaru",
    );
  });

  it("shows an empty category state with an action instead of Lainnya", async () => {
    mocks.listProducts.mockResolvedValue([]);
    mocks.listCategories.mockResolvedValue([]);
    const { root } = mount();
    await wait(100);

    click(buttonByText(root, "Tambah Produk")!);
    await wait(60);
    const productDialog =
      document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(productDialog?.textContent).toContain("Belum ada kategori");
    expect(productDialog?.textContent).not.toContain("Lainnya");
    expect(
      (buttonByText(productDialog!, "Simpan perubahan") as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    click(buttonByText(productDialog!, "Kelola kategori")!);
    await wait(60);
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].some(
        (dialog) => dialog.textContent?.includes("Kelola Kategori"),
      ),
    ).toBe(true);
  });
});

describe("category duplicate handling", () => {
  const buttonByText = (container: ParentNode, text: string) =>
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === text,
    );

  const setInputValue = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const openCategoryManager = async (categories: string[]) => {
    mocks.listProducts.mockResolvedValue([]);
    mocks.listCategories.mockResolvedValue(categories);
    const { root } = mount();
    await wait(100);
    click(buttonByText(root, "Kelola Kategori")!);
    await wait(40);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const label = [...dialog!.querySelectorAll("label")].find((entry) =>
      entry.textContent?.includes("Nama kategori baru"),
    );
    expect(label).toBeDefined();
    const input = document.getElementById(
      label!.htmlFor,
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    return { dialog: dialog!, input: input! };
  };

  beforeEach(() => {
    mocks.createCategory.mockReset();
    mocks.renameCategory.mockReset();
  });

  it("does not create and selects the existing category for a case-insensitive match", async () => {
    const { dialog, input } = await openCategoryManager(["Sembako"]);
    setInputValue(input, "sembako");
    click(buttonByText(dialog, "Tambah kategori")!);
    await wait(100);

    expect(mocks.createCategory).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Kategori sudah ada");
    expect(
      dialog.querySelector('[data-selected="true"]')?.textContent,
    ).toContain("Sembako");
  });

  it("ignores surrounding whitespace when matching an existing category", async () => {
    const { dialog, input } = await openCategoryManager(["Minuman"]);
    setInputValue(input, "  minuman  ");
    click(buttonByText(dialog, "Tambah kategori")!);
    await wait(100);

    expect(mocks.createCategory).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Kategori sudah ada");
    expect(
      dialog.querySelector('[data-selected="true"]')?.textContent,
    ).toContain("Minuman");
  });

  it("still creates a genuinely different category name", async () => {
    const { dialog, input } = await openCategoryManager(["Sembako"]);
    mocks.createCategory.mockResolvedValueOnce("Sembako Baru");
    setInputValue(input, "Sembako Baru");
    click(buttonByText(dialog, "Tambah kategori")!);
    await wait(100);

    expect(mocks.createCategory).toHaveBeenCalledWith("Sembako Baru");
  });

  it("shows the duplicate message when the server returns CONFLICT", async () => {
    const { dialog, input } = await openCategoryManager(["Sembako"]);
    mocks.createCategory.mockRejectedValueOnce(new AppError("CONFLICT"));
    setInputValue(input, "Minuman");
    click(buttonByText(dialog, "Tambah kategori")!);
    await wait(100);

    expect(mocks.createCategory).toHaveBeenCalledWith("Minuman");
    expect(document.body.textContent).toContain("Kategori sudah ada");
  });
});
