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
