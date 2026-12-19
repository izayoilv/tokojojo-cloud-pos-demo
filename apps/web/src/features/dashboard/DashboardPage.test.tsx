// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import type { DashboardData, Role, Sale } from "../../data/types";

const mocks = vi.hoisted(() => ({
  role: "OWNER" as Role,
  summary: vi.fn<() => Promise<DashboardData>>(),
  payables: vi.fn<() => Promise<unknown[]>>(),
  transfers: vi.fn<() => Promise<unknown[]>>(),
  opnames: vi.fn<() => Promise<unknown[]>>(),
}));

vi.mock("@solidjs/router", () => ({
  A: (props: { href: string; children?: JSX.Element; class?: string }) => (
    <a href={props.href} class={props.class}>
      {props.children}
    </a>
  ),
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-1",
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

vi.mock("../../data/repository", () => ({
  repository: {
    getDashboardSummary: () => mocks.summary(),
    listPayables: () => mocks.payables(),
    listTransfers: () => mocks.transfers(),
    listOpnames: () => mocks.opnames(),
  },
}));

import { DashboardPage } from "./DashboardPage";

const wait = (milliseconds = 20) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const summary = (overrides: Partial<DashboardData> = {}): DashboardData => ({
  asOf: "2026-12-08T01:00:00Z",
  salesTotal: 22500,
  salesSeries: [{ date: "2026-12-08", total: 22500, saleCount: 1 }],
  cogsTotal: null,
  grossProfit: null,
  marginPercent: null,
  hppPercent: null,
  lowStock: [],
  stockStatus: { aman: 3, menipis: 0, habis: 0 },
  recentSales: [],
  ...overrides,
});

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
        <DashboardPage />
      </QueryClientProvider>
    ),
    root,
  );
  return root;
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("dashboard section isolation", () => {
  it("shows the margin card without a target footer", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(
      summary({
        cogsTotal: 12000,
        grossProfit: 10500,
        marginPercent: 46.67,
        hppPercent: 53.33,
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    const label = [...root.querySelectorAll("div")].find(
      (element) =>
        element.children.length === 0 &&
        element.textContent?.trim() === "Margin",
    );
    expect(label).toBeDefined();
    const card = label!.parentElement!;
    expect(card.textContent).toContain("46,7%");
    expect(card.textContent).not.toContain("Target 30%");
    expect(card.children).toHaveLength(2);
  });

  it("labels the stock status donut total as stock balances", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(
      summary({
        stockStatus: { aman: 2, menipis: 1, habis: 0 },
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    const donut = root.querySelector('svg[aria-label="Komposisi status stok"]');
    expect(donut).not.toBeNull();
    expect(donut!.textContent).toContain("saldo stok");
    expect(donut!.textContent).not.toContain("SKU");
    const titles = [...donut!.querySelectorAll("title")].map(
      (element) => element.textContent ?? "",
    );
    expect(titles).toContain("Aman: 2 saldo stok");
    expect(titles).toContain("Menipis: 1 saldo stok");
  });

  it("keeps the page alive when one gated section fails and renders null cost as unavailable", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(summary());
    mocks.payables.mockRejectedValue(new AppError("FORBIDDEN"));
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Ringkasan");
    expect(root.textContent).toContain("Penjualan");
    expect(root.textContent).toContain("Tidak tersedia");
    expect(root.textContent).toContain("Hutang supplier tidak dapat dimuat.");
    expect(root.textContent).not.toContain("Ringkasan tidak dapat dimuat.");

    const marginBadge = [...root.querySelectorAll("span")].find((element) =>
      element.textContent?.includes("Margin —"),
    );
    expect(marginBadge?.className).toContain("bg-subtle");
    expect(marginBadge?.className).not.toContain("bg-warning-soft");
    expect(marginBadge?.className).not.toContain("bg-success-soft");
  });

  it("shows a return badge for recent sales", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(
      summary({
        recentSales: [
          {
            id: "sale-1",
            number: "INV-1",
            time: "2026-12-08T01:00:00Z",
            cashier: "Dewi",
            terminal: "POS-1",
            method: "TUNAI",
            status: "PARTIAL_RETURN",
            received: 22500,
            paid: 22500,
            items: [],
            totals: {
              subtotal: 22500,
              discount: 0,
              grandTotal: 22500,
              cogs: 0,
            },
          } satisfies Sale,
        ],
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Retur sebagian");
  });

  it("uses warning below 30 and success at 30 without float comparison", async () => {
    for (const [marginPercent, expectedTone] of [
      [29.9999, "bg-warning-soft"],
      [30, "bg-success-soft"],
    ] as const) {
      dispose?.();
      dispose = undefined;
      document.body.innerHTML = "";
      mocks.role = "OWNER";
      mocks.summary.mockResolvedValue(
        summary({
          cogsTotal: 12000,
          grossProfit: 10500,
          marginPercent,
          hppPercent: 100 - marginPercent,
        }),
      );
      mocks.payables.mockResolvedValue([]);
      mocks.transfers.mockResolvedValue([]);
      mocks.opnames.mockResolvedValue([]);

      const root = mount();
      await wait(200);

      const marginBadge = [...root.querySelectorAll("span")].find((element) =>
        element.textContent?.includes("Margin"),
      );
      expect(marginBadge?.className).toContain(expectedTone);
      expect(marginBadge?.className).not.toContain(
        expectedTone === "bg-warning-soft"
          ? "bg-success-soft"
          : "bg-warning-soft",
      );
    }
  });

  it("shows HPP from the same server margin value", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(
      summary({
        cogsTotal: 12000,
        grossProfit: 10500,
        marginPercent: 46.67,
        hppPercent: 53.33,
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Margin 46,7%");
    expect(root.textContent).toContain("53,3% dari penjualan");
  });

  it("labels CASHIER dashboard sales metrics as own-shift", async () => {
    mocks.role = "CASHIER";
    mocks.summary.mockResolvedValue(summary());
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Penjualan shift saya");
    expect(root.textContent).toContain("Tren penjualan shift saya");
  });

  it("does not fire payables for a CASHIER", async () => {
    mocks.role = "CASHIER";
    mocks.summary.mockResolvedValue(summary());
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    mount();
    await wait(200);

    expect(mocks.summary).toHaveBeenCalled();
    expect(mocks.payables).not.toHaveBeenCalled();
    expect(mocks.transfers).not.toHaveBeenCalled();
    expect(mocks.opnames).not.toHaveBeenCalled();
  });

  it("labels the stock balance KPI and shows low stock per product and location", async () => {
    mocks.role = "WAREHOUSE";
    mocks.summary.mockResolvedValue(
      summary({
        lowStock: [
          {
            productId: "prd-1",
            productName: "Beras",
            sku: "SKU-1",
            location: "WH-BACK",
            qty: 4,
            minQty: 10,
            status: "MENIPIS",
          },
          {
            productId: "prd-1",
            productName: "Beras",
            sku: "SKU-1",
            location: "STORE-FRONT",
            qty: 0,
            minQty: 2,
            status: "HABIS",
          },
        ],
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Saldo stok");
    expect(root.textContent).toContain("Per produk dan lokasi");
    expect(root.textContent).not.toContain("Total SKU");
    const rows = [...root.querySelectorAll("tbody tr")].filter((row) =>
      row.textContent?.includes("Beras"),
    );
    expect(rows).toHaveLength(2);
    const cells = rows.map((row) =>
      [...row.querySelectorAll("td")].map((cell) => cell.textContent?.trim()),
    );
    expect(cells[0]?.[1]).toBe("Gudang belakang");
    expect(cells[0]?.[2]).toBe("4");
    expect(cells[0]?.[3]).toBe("10");
    expect(cells[0]?.[4]).toContain("Menipis");
    expect(cells[1]?.[1]).toBe("Area toko");
    expect(cells[1]?.[2]).toBe("0");
    expect(cells[1]?.[3]).toBe("2");
    expect(cells[1]?.[4]).toContain("Habis");
  });

  it("shows the server profit formula including returns", async () => {
    mocks.role = "OWNER";
    mocks.summary.mockResolvedValue(
      summary({
        cogsTotal: 12000,
        grossProfit: 8000,
        marginPercent: 40,
        hppPercent: 60,
      }),
    );
    mocks.payables.mockResolvedValue([]);
    mocks.transfers.mockResolvedValue([]);
    mocks.opnames.mockResolvedValue([]);

    const root = mount();
    await wait(200);

    expect(root.textContent).toContain("Penjualan − Retur − HPP");
    expect(root.textContent).not.toContain("Penjualan − HPP");
  });
});
