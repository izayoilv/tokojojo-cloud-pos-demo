// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  role: "CASHIER" as "OWNER" | "CASHIER",
  forbidden: vi.fn(() => null),
  getSalesReport: vi.fn(),
  getInventoryReport: vi.fn(),
  getFinanceReport: vi.fn(),
  listPayables: vi.fn(),
  listMovements: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock("../../data/repository", () => ({
  repository: {
    getSalesReport: mocks.getSalesReport,
    getInventoryReport: mocks.getInventoryReport,
    getFinanceReport: mocks.getFinanceReport,
    listPayables: mocks.listPayables,
    listMovements: mocks.listMovements,
    getSettings: mocks.getSettings,
  },
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-1",
      name: "Kasir",
      username: "kasir",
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

vi.mock("../errors/ErrorPages", () => ({
  ForbiddenPage: mocks.forbidden,
}));

import { ReportsPage } from "./ReportsPage";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  mocks.role = "CASHIER";
  vi.clearAllMocks();
});

describe("report labels", () => {
  it("matches product and cashier report titles to actual grouping", async () => {
    mocks.role = "OWNER";
    mocks.getSalesReport.mockResolvedValue({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: 0,
      cogsTotal: 0,
      grossProfitTotal: 0,
      discountTotal: 0,
      returnsTotal: 0,
      saleCount: 1,
      marginPercent: null,
      rows: [
        {
          groupKey: "Dewi",
          groupLabel: "Dewi",
          qtyBase: 1,
          saleCount: 1,
          sales: 10000,
          cogs: 5000,
          grossProfit: 5000,
          discount: 0,
          returns: 0,
        },
      ],
    });
    mocks.getSettings.mockResolvedValue({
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
    });
    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <ReportsPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(root.textContent).toContain("Penjualan per Produk");
    expect(root.textContent).not.toContain("Penjualan per Produk / Kategori");
    expect(root.textContent).toContain("Penjualan per Kasir");
    expect(root.textContent).not.toContain("Penjualan per Kasir / Metode");

    const cashierButton = [...root.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Penjualan per Kasir"),
    );
    cashierButton!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(root.querySelector("thead")?.textContent).toContain("Kasir");
    expect(root.querySelector("thead")?.textContent).not.toContain("Metode");
  });
});

describe("reports role gate", () => {
  it("maps a CASHIER to the 403 state without firing report queries", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <ReportsPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );

    expect(mocks.forbidden).toHaveBeenCalled();
    expect(mocks.getSalesReport).not.toHaveBeenCalled();
    expect(mocks.getInventoryReport).not.toHaveBeenCalled();
    expect(mocks.getFinanceReport).not.toHaveBeenCalled();
    expect(mocks.listPayables).not.toHaveBeenCalled();
    expect(mocks.listMovements).not.toHaveBeenCalled();
    expect(mocks.getSettings).not.toHaveBeenCalled();
  });

  it("shows the server inventory total instead of deriving the report total", async () => {
    mocks.role = "OWNER";
    mocks.getSalesReport.mockResolvedValue({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: 0,
      cogsTotal: 0,
      grossProfitTotal: 0,
      discountTotal: 0,
      returnsTotal: 0,
      saleCount: 0,
      marginPercent: null,
      rows: [],
    });
    mocks.getSettings.mockResolvedValue({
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
    });
    mocks.getInventoryReport.mockResolvedValue({
      generatedAt: "2026-12-08T01:00:00Z",
      totalValue: 150000,
      lowCount: 0,
      outCount: 0,
      rows: [
        {
          productId: "prd-1",
          productName: "Beras",
          sku: "SKU-1",
          location: "WH-BACK",
          openingQty: 12,
          receivedQty: 0,
          soldQty: 0,
          adjustedQty: 0,
          closingQty: 12,
          minQty: 10,
          status: "AMAN",
          avgCost: 12000,
          value: 144000,
        },
        {
          productId: "prd-2",
          productName: "Gula",
          sku: "SKU-2",
          location: "STORE-FRONT",
          openingQty: 1,
          receivedQty: 0,
          soldQty: 0,
          adjustedQty: 0,
          closingQty: 1,
          minQty: 1,
          status: "AMAN",
          avgCost: 6000,
          value: 6000,
        },
      ],
    });
    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <ReportsPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    const inventoryButton = [...root.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Persediaan",
    );
    inventoryButton!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(root.textContent).toContain("Rp 150.000");
    const totalRow = [...root.querySelectorAll("tr")].find(
      (row) => row.querySelectorAll("td")[0]?.textContent === "Total",
    );
    expect(totalRow?.textContent).toContain("Rp 150.000");
  });

  it("shows gross sales, returns, net sales, HPP, and matching margin in the P&L report", async () => {
    mocks.role = "OWNER";
    mocks.getSalesReport.mockResolvedValue({
      generatedAt: "2026-12-08T01:00:00Z",
      salesTotal: 22500,
      cogsTotal: 12000,
      grossProfitTotal: 8000,
      discountTotal: 0,
      returnsTotal: 2500,
      saleCount: 2,
      marginPercent: 40,
      rows: [],
    });
    mocks.getSettings.mockResolvedValue({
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
    });
    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <ReportsPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    const profitButton = [...root.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Laba Rugi (P&L)"),
    );
    expect(profitButton).toBeDefined();
    profitButton!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    const rows = Object.fromEntries(
      [...root.querySelectorAll("tbody tr")].map((row) => [
        row.querySelector("td")?.textContent?.trim(),
        row.querySelectorAll("td")[1]?.textContent?.trim(),
      ]),
    );
    expect(rows).toMatchObject({
      "Penjualan Bruto": "Rp 22.500",
      "Retur Penjualan": "Rp 2.500",
      "Penjualan Bersih": "Rp 20.000",
      HPP: "Rp 12.000",
      "Laba Kotor": "Rp 8.000",
      Margin: "40,0%",
    });
  });
});
