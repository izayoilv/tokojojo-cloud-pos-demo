// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { PartialSaveError } from "../../data/mutations";
import type { Customer } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listCustomers: vi.fn(async (): Promise<Customer[]> => []),
  saveCustomer: vi.fn(),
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
  }),
}));

vi.mock("../../data/repository", () => ({
  repository: {
    listCustomers: mocks.listCustomers,
    saveCustomer: mocks.saveCustomer,
  },
}));

import { CustomersPage } from "./CustomersPage";

const wait = (milliseconds = 40) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const click = (element: Element) =>
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );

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

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("customer create retry", () => {
  it("retains the created customer id when set-active fails", async () => {
    mocks.saveCustomer
      .mockRejectedValueOnce(
        new PartialSaveError("cus-new", new Error("active failed")),
      )
      .mockResolvedValueOnce({
        id: "cus-new",
        name: "Budi Baru",
        active: true,
      } as Customer);

    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <CustomersPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );
    await wait(60);

    const addButton = [...root.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Tambah Pelanggan"),
    );
    expect(addButton).toBeDefined();
    click(addButton!);
    await wait(40);

    setField("Nama pelanggan", "Budi Baru");
    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan",
    );
    expect(saveButton).toBeDefined();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveCustomer).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Edit Pelanggan");
    expect(saveButton!.isConnected).toBe(true);

    click(saveButton!);
    await wait(60);
    expect(mocks.saveCustomer).toHaveBeenCalledTimes(2);
    expect(mocks.saveCustomer.mock.calls[1]?.[0]).toMatchObject({
      id: "cus-new",
    });
  });
});

describe("customer update partial save", () => {
  it("invalidates the list and shows the original error when set-active fails", async () => {
    mocks.listCustomers.mockResolvedValue([
      {
        id: "cus-1",
        name: "Budi Lama",
        phone: "0811",
        address: "Jl. Lama",
        notes: "",
        outstanding: 0,
        active: true,
      } as Customer,
    ]);
    mocks.saveCustomer.mockRejectedValueOnce(
      new PartialSaveError("cus-1", new AppError("FORBIDDEN"), false),
    );

    const root = document.createElement("div");
    document.body.append(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <CustomersPage />
          </ToastProvider>
        </QueryClientProvider>
      ),
      root,
    );
    await wait(60);
    expect(mocks.listCustomers).toHaveBeenCalledTimes(1);

    const editButton = [...root.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Edit",
    );
    expect(editButton).toBeDefined();
    click(editButton!);
    await wait(40);

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan",
    );
    expect(saveButton).toBeDefined();
    click(saveButton!);
    await wait(80);

    expect(mocks.saveCustomer).toHaveBeenCalledTimes(1);
    expect(mocks.listCustomers).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain(
      "Data tersimpan, tetapi status aktif gagal diubah.",
    );
    expect(document.body.textContent).toContain("Anda tidak punya akses.");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
