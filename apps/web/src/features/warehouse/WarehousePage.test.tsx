// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Opname, Product } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listTransfers: vi.fn(async () => []),
  listOpnames: vi.fn(),
  listProducts: vi.fn(),
  createOpname: vi.fn(),
  updateOpname: vi.fn(),
  submitOpname: vi.fn(),
  setOpnameStatus: vi.fn(),
}));

vi.mock("@solidjs/router", () => ({
  useLocation: () => ({ query: { tab: "opname" } }),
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
    listTransfers: mocks.listTransfers,
    listOpnames: mocks.listOpnames,
    listProducts: mocks.listProducts,
    createOpname: mocks.createOpname,
    updateOpname: mocks.updateOpname,
    submitOpname: mocks.submitOpname,
    setOpnameStatus: mocks.setOpnameStatus,
  },
}));

import { WarehousePage } from "./WarehousePage";

const product: Product = {
  id: "prd-1",
  sku: "SKU-1",
  barcode: "899-1",
  name: "Beras",
  category: "Sembako",
  brand: "",
  unit: "Pcs",
  cost: 1000,
  price: 1500,
  warehouseStock: 10,
  storeStock: 5,
  minStock: 1,
  minStoreStock: 1,
  color: "",
  active: true,
  units: [
    {
      id: "unit-1",
      name: "Pcs",
      conversionQty: 1,
      sellingPrice: 1500,
      barcode: "899-1",
      isBase: true,
    },
  ],
};

const draftOpname = (overrides: Partial<Opname> = {}): Opname => ({
  id: "opn-draft",
  number: "OPN/2026/11/003",
  location: "STORE-FRONT",
  status: "DRAFT",
  created: "2026-12-08T00:00:00Z",
  createdBy: "Hendra",
  reviewedBy: null,
  items: [
    {
      productId: "prd-1",
      productName: "Beras",
      systemQty: 5,
      physicalQty: 4,
    },
  ],
  ...overrides,
});

const wait = (milliseconds = 60) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );

const buttonByText = (container: ParentNode, text: string) =>
  [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === text,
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
          <WarehousePage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return root;
}

beforeEach(() => {
  mocks.listProducts.mockResolvedValue([product]);
  mocks.updateOpname.mockReset();
  mocks.submitOpname.mockReset();
  mocks.createOpname.mockReset();
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("opname draft recovery", () => {
  it("edits a draft opname and submits it from the row", async () => {
    let state = draftOpname();
    mocks.listOpnames.mockImplementation(async () => [state]);
    mocks.updateOpname.mockImplementation(
      async (
        _id: string,
        items: Array<{ productId: string; physicalQty: number }>,
      ) => {
        state = {
          ...state,
          items: state.items.map((item) => ({
            ...item,
            physicalQty:
              items.find((entry) => entry.productId === item.productId)
                ?.physicalQty ?? item.physicalQty,
          })),
        };
        return state;
      },
    );
    mocks.submitOpname.mockImplementation(async () => {
      state = { ...state, status: "PENDING_REVIEW" };
      return state;
    });
    const root = mount();
    await wait(100);

    expect(root.textContent).toContain("Draf");
    click(buttonByText(root, "Edit")!);
    await wait(50);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Edit Opname");
    const location = dialog!.querySelector<HTMLSelectElement>("select");
    expect(location?.disabled).toBe(true);
    const physical = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah fisik"]',
    )!;
    expect(physical.value).toBe("4");
    physical.value = "2";
    physical.dispatchEvent(new Event("input", { bubbles: true }));
    click(buttonByText(dialog!, "Simpan draf")!);
    await wait(100);

    expect(mocks.updateOpname).toHaveBeenCalledWith("opn-draft", [
      { productId: "prd-1", physicalQty: 2 },
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.listOpnames.mock.calls.length).toBeGreaterThanOrEqual(2);

    const submit = buttonByText(root, "Ajukan");
    expect(submit).toBeDefined();
    click(submit!);
    await wait(100);

    expect(mocks.submitOpname).toHaveBeenCalledWith("opn-draft");
    expect(root.textContent).toContain("Menunggu review");
    expect(root.textContent).toContain("Setujui");
  });

  it("keeps focus in the physical quantity field while typing", async () => {
    mocks.listOpnames.mockResolvedValue([draftOpname()]);
    const root = mount();
    await wait(100);

    click(buttonByText(root, "Edit")!);
    await wait(50);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const physical = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah fisik"]',
    )!;
    physical.focus();
    physical.value = "2";
    physical.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(10);
    expect(document.activeElement).toBe(physical);
    physical.value = "23";
    physical.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(10);
    expect(document.activeElement).toBe(physical);
    expect(physical.value).toBe("23");
  });

  it("keeps the remaining row in sync after adding and removing opname rows", async () => {
    const second: Product = {
      ...product,
      id: "prd-2",
      sku: "SKU-2",
      barcode: "899-2",
      name: "Gula",
      storeStock: 7,
      units: [
        {
          ...product.units![0]!,
          id: "unit-2",
          barcode: "899-2",
        },
      ],
    };
    mocks.listProducts.mockResolvedValue([product, second]);
    mocks.listOpnames.mockResolvedValue([]);
    const root = mount();
    await wait(100);

    click(buttonByText(root, "Buat Opname")!);
    await wait(50);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    let productSelects = [
      ...dialog.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk opname"]',
      ),
    ];
    productSelects[0]!.value = "prd-1";
    productSelects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(20);
    click(buttonByText(dialog, "Tambah produk")!);
    await wait(20);
    productSelects = [
      ...dialog.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk opname"]',
      ),
    ];
    expect(productSelects).toHaveLength(2);
    productSelects[1]!.value = "prd-2";
    productSelects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(20);

    click(
      dialog.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Hapus produk opname"]',
      )[0]!,
    );
    await wait(20);
    productSelects = [
      ...dialog.querySelectorAll<HTMLSelectElement>(
        'select[aria-label="Produk opname"]',
      ),
    ];
    expect(productSelects).toHaveLength(1);
    expect(productSelects[0]!.value).toBe("prd-2");
    expect(
      dialog.querySelector<HTMLInputElement>('input[aria-label="Jumlah fisik"]')
        ?.value,
    ).toBe("7");
    expect(dialog.textContent).toContain("Stok sistem: 7");
  });

  it("keeps a draft row recoverable when submission fails", async () => {
    mocks.listOpnames.mockResolvedValue([draftOpname()]);
    mocks.submitOpname.mockRejectedValueOnce(new Error("Server sibuk."));
    const root = mount();
    await wait(100);

    click(buttonByText(root, "Ajukan")!);
    await wait(100);

    expect(mocks.submitOpname).toHaveBeenCalledWith("opn-draft");
    expect(mocks.listOpnames.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(root.textContent).toContain("Draf");
    expect(root.textContent).toContain("Server sibuk.");
    expect(buttonByText(root, "Edit")).toBeDefined();
    expect(buttonByText(root, "Ajukan")).toBeDefined();
  });

  it("disables Edit while a draft submission is in flight", async () => {
    let finishSubmit: ((value: Opname) => void) | undefined;
    mocks.listOpnames.mockResolvedValue([draftOpname()]);
    mocks.submitOpname.mockImplementation(
      () =>
        new Promise<Opname>((resolve) => {
          finishSubmit = resolve;
        }),
    );
    const root = mount();
    await wait(100);

    click(buttonByText(root, "Ajukan")!);
    await wait(30);
    expect((buttonByText(root, "Edit") as HTMLButtonElement).disabled).toBe(
      true,
    );
    finishSubmit?.(draftOpname({ status: "PENDING_REVIEW" }));
    await wait(80);
    expect(
      (buttonByText(root, "Edit") as HTMLButtonElement | undefined)?.disabled ??
        false,
    ).toBe(false);
  });

  it("shows a failed-create draft after closing the create modal", async () => {
    let opnames: Opname[] = [];
    mocks.listOpnames.mockImplementation(async () => [...opnames]);
    mocks.createOpname.mockImplementation(async () => {
      opnames = [draftOpname()];
      throw new Error(
        "Opname tersimpan sebagai draf dan belum diajukan: Server sibuk.",
      );
    });
    const root = mount();
    await wait(100);

    click(buttonByText(root, "Buat Opname")!);
    await wait(50);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const selects = dialog!.querySelectorAll<HTMLSelectElement>("select");
    selects[1]!.value = "prd-1";
    selects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(30);
    const physical = dialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Jumlah fisik"]',
    )!;
    physical.value = "3";
    physical.dispatchEvent(new Event("input", { bubbles: true }));
    click(buttonByText(dialog!, "Simpan opname")!);
    await wait(120);

    expect(dialog!.textContent).toContain("Opname tersimpan sebagai draf");
    click(buttonByText(dialog!, "Batal")!);
    await wait(80);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(root.textContent).toContain("Draf");
    expect(buttonByText(root, "Edit")).toBeDefined();
    expect(buttonByText(root, "Ajukan")).toBeDefined();
  });
});
