// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listCashFlows: vi.fn(async () => [
    {
      id: "cf-1",
      time: "2026-12-08T00:00:00Z",
      type: "OUT",
      category: "Lainnya",
      method: "TUNAI",
      amount: 10000,
      reference: "REF-LAMA",
      source: "MANUAL",
      createdBy: "Owner",
    },
  ]),
  listReceivables: vi.fn(async () => []),
  listPayables: vi.fn(async () => []),
  getFinanceReport: vi.fn(async () => ({
    generatedAt: "2026-12-08T00:00:00Z",
    cashIn: 0,
    cashOut: 10000,
    netCash: -10000,
    payablesOutstanding: 0,
    receivablesOutstanding: 0,
    byCategory: [],
  })),
  createCashFlow: vi.fn(async (input: unknown) => input),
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
    listCashFlows: mocks.listCashFlows,
    listReceivables: mocks.listReceivables,
    listPayables: mocks.listPayables,
    getFinanceReport: mocks.getFinanceReport,
    createCashFlow: mocks.createCashFlow,
  },
}));

import { FinancePage } from "./FinancePage";

const wait = (milliseconds = 60) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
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
          <FinancePage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return root;
}

function fieldControl(labelText: string) {
  const label = [...document.querySelectorAll("label")].find((entry) =>
    entry.textContent?.trim().startsWith(labelText),
  );
  expect(label).toBeDefined();
  return document.getElementById(label!.htmlFor) as
    HTMLInputElement | HTMLSelectElement;
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("manual cash flow form", () => {
  it("offers only API-accepted manual categories, a valid default, and persists reference", async () => {
    const root = mount();
    await wait(80);
    expect(root.textContent).toContain("REF-LAMA");

    click(
      [...root.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Catat Kas"),
      )!,
    );
    await wait(40);
    const category = fieldControl("Kategori") as HTMLSelectElement;
    expect([...category.options].map((option) => option.textContent)).toEqual([
      "Pengeluaran",
      "Modal",
      "Lainnya",
    ]);
    expect(category.value).toBe("Lainnya");

    const amount = fieldControl("Nominal") as HTMLInputElement;
    amount.value = "25000";
    amount.dispatchEvent(new Event("input", { bubbles: true }));
    const reference = fieldControl("Referensi") as HTMLInputElement;
    reference.value = "REF-BARU";
    reference.dispatchEvent(new Event("input", { bubbles: true }));
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan",
      )!,
    );
    await wait(80);

    expect(mocks.createCashFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "Lainnya",
        reference: "REF-BARU",
      }),
    );
  });
});
