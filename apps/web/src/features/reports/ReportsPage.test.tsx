// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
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
      role: "CASHIER",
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
  vi.clearAllMocks();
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
});
