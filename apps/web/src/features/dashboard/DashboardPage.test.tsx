// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import type { DashboardData, Role } from "../../data/types";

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

const summary = (): DashboardData => ({
  asOf: "2026-12-08T01:00:00Z",
  salesTotal: 22500,
  salesSeries: [{ date: "2026-12-08", total: 22500, saleCount: 1 }],
  cogsTotal: null,
  grossProfit: null,
  marginPercent: null,
  lowStock: [],
  stockStatus: { aman: 3, menipis: 0, habis: 0 },
  recentSales: [],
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
});
