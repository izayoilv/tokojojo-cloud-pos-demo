// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppError } from "../../data/graphql/errors";
import { MutationOutcomeUnknown, PartialSaveError } from "../../data/mutations";

const mocks = vi.hoisted(() => ({
  listUsers: vi.fn(async () => [
    {
      id: "usr-owner",
      name: "Owner",
      username: "owner",
      role: "OWNER",
      email: "",
      phone: "",
      active: true,
      lastLogin: "",
    },
  ]),
  resetUserPassword: vi.fn(async () => "tj-rahasia-sekali"),
  saveUser: vi.fn(async (...args: unknown[]): Promise<unknown> => {
    void args;
    throw new Error("tidak dipakai");
  }),
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-admin",
      name: "Admin",
      username: "admin",
      role: "ADMIN",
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
    listUsers: mocks.listUsers,
    listAuditEvents: async () => [],
    resetUserPassword: mocks.resetUserPassword,
    saveUser: mocks.saveUser,
  },
}));

import { UsersPage } from "./UsersPage";

const wait = (milliseconds = 40) =>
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
          <UsersPage />
        </ToastProvider>
      </QueryClientProvider>
    ),
    root,
  );
  return { root, queryClient };
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("temporary password", () => {
  const confirmButton = (dialog: HTMLElement) => {
    const button = [...dialog.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === "Reset password",
    );
    expect(button).toBeDefined();
    return button!;
  };

  it("requires confirmation before resetting and makes no call on cancel", async () => {
    const { root } = mount();
    await wait(80);

    const reset = root.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset password Owner"]',
    );
    expect(reset).not.toBeNull();
    click(reset!);
    await wait(40);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("Reset password Owner?");
    expect(dialog?.textContent).toContain("password sementara acak");
    expect(dialog?.textContent).toContain("Sesi dan token");
    expect(dialog?.textContent).toContain("dicabut");
    expect(mocks.resetUserPassword).not.toHaveBeenCalled();

    const cancel = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Batal",
    );
    expect(cancel).toBeDefined();
    click(cancel!);
    await wait(40);

    expect(mocks.resetUserPassword).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("stays in component memory only and clears when the modal closes", async () => {
    const { root, queryClient } = mount();
    await wait(80);

    const reset = root.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset password Owner"]',
    );
    expect(reset).not.toBeNull();
    expect(reset!.disabled).toBe(false);
    click(reset!);
    await wait(40);
    const confirmation = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(confirmation?.textContent).toContain("Reset password Owner?");
    click(confirmButton(confirmation!));
    await wait(60);

    expect(mocks.resetUserPassword).toHaveBeenCalledWith("usr-owner");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    const password = dialog?.querySelector<HTMLInputElement>(
      'input[aria-label="Password sementara"]',
    );
    expect(password?.value).toBe("tj-rahasia-sekali");

    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    );
    expect(cached).not.toContain("tj-rahasia-sekali");
    expect(JSON.stringify(localStorage)).not.toContain("tj-rahasia-sekali");
    expect(JSON.stringify(sessionStorage)).not.toContain("tj-rahasia-sekali");

    const close = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Tutup",
    );
    click(close!);
    await wait(60);

    expect(document.body.textContent).not.toContain("tj-rahasia-sekali");
  });

  it("reports a reset failure without showing a temporary password", async () => {
    mocks.resetUserPassword.mockRejectedValueOnce(
      new Error("Reset gagal di server."),
    );
    const { root } = mount();
    await wait(80);

    click(
      root.querySelector<HTMLButtonElement>(
        'button[aria-label="Reset password Owner"]',
      )!,
    );
    await wait(40);
    const confirmation = document.querySelector<HTMLElement>('[role="dialog"]');
    click(confirmButton(confirmation!));
    await wait(60);

    expect(mocks.resetUserPassword).toHaveBeenCalledWith("usr-owner");
    expect(document.body.textContent).toContain("Reset gagal di server.");
    expect(confirmation?.textContent).toContain("Reset password Owner?");
    expect(confirmButton(confirmation!).hasAttribute("disabled")).toBe(false);
    expect(
      document.querySelector('input[aria-label="Password sementara"]'),
    ).toBeNull();
  });

  it("reconciles lists on an unknown reset outcome for another user", async () => {
    mocks.resetUserPassword.mockRejectedValueOnce(new MutationOutcomeUnknown());
    const { root } = mount();
    await wait(80);

    click(
      root.querySelector<HTMLButtonElement>(
        'button[aria-label="Reset password Owner"]',
      )!,
    );
    await wait(40);
    const confirmation = document.querySelector<HTMLElement>('[role="dialog"]');
    click(confirmButton(confirmation!));
    await wait(80);

    expect(mocks.resetUserPassword).toHaveBeenCalledWith("usr-owner");
    expect(mocks.listUsers.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain(
      "Status tidak diketahui. Muat ulang dan periksa data terbaru",
    );
  });

  it("keeps the temporary password visible when resetting the signed-in account", async () => {
    mocks.listUsers.mockResolvedValueOnce([
      {
        id: "usr-admin",
        name: "Admin",
        username: "admin",
        role: "ADMIN",
        email: "",
        phone: "",
        active: true,
        lastLogin: "",
      },
      {
        id: "usr-owner",
        name: "Owner",
        username: "owner",
        role: "OWNER",
        email: "",
        phone: "",
        active: true,
        lastLogin: "",
      },
    ]);
    const { root } = mount();
    await wait(80);

    click(
      root.querySelector<HTMLButtonElement>(
        'button[aria-label="Reset password Admin"]',
      )!,
    );
    await wait(40);
    const confirmation = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(confirmation?.textContent).toContain("Ini adalah akun Anda sendiri");
    expect(confirmation?.textContent).toContain("password sementara");
    click(confirmButton(confirmation!));
    await wait(80);

    expect(mocks.resetUserPassword).toHaveBeenCalledWith("usr-admin");
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="Password sementara"]',
      )?.value,
    ).toBe("tj-rahasia-sekali");
  });

  it("ignores repeated confirm clicks while a reset is in flight", async () => {
    let finish: ((password: string) => void) | undefined;
    mocks.resetUserPassword.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const { root } = mount();
    await wait(80);

    click(
      root.querySelector<HTMLButtonElement>(
        'button[aria-label="Reset password Owner"]',
      )!,
    );
    await wait(40);
    const confirmation = document.querySelector<HTMLElement>('[role="dialog"]');
    const confirm = confirmButton(confirmation!);
    click(confirm);
    click(confirm);
    await wait(20);

    expect(mocks.resetUserPassword).toHaveBeenCalledTimes(1);
    finish?.("tj-rahasia-sekali");
    await wait(60);
    expect(
      document.querySelector<HTMLInputElement>(
        'input[aria-label="Password sementara"]',
      )?.value,
    ).toBe("tj-rahasia-sekali");
  });

  it("does not pre-empt OWNER protection for an ADMIN", async () => {
    const { root } = mount();
    await wait(80);

    const edit = [...root.querySelectorAll("button")].find(
      (button) =>
        button.textContent?.trim() === "Edit" &&
        !button.hasAttribute("disabled"),
    );
    expect(edit).toBeDefined();
    expect(edit!.hasAttribute("disabled")).toBe(false);

    click(edit!);
    await wait(40);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
  });
});

describe("unsupported contact placeholders", () => {
  it("hides email and phone fields in API mode", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const { root } = mount();
    await wait(80);

    const edit = [...root.querySelectorAll("button")].find(
      (button) =>
        button.textContent?.trim() === "Edit" &&
        !button.hasAttribute("disabled"),
    );
    expect(edit).toBeDefined();
    click(edit!);
    await wait(40);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).not.toContain("Email");
    expect(dialog!.textContent).not.toContain("Telepon");
  });
});

describe("user create retry", () => {
  it("retains the created user id in API mode and switches to locked edit mode", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    mocks.saveUser
      .mockRejectedValueOnce(
        new PartialSaveError("usr-new", new Error("active failed")),
      )
      .mockResolvedValueOnce({
        id: "usr-new",
        name: "Kasir Baru",
        username: "kasirbaru",
        role: "CASHIER",
        email: "",
        phone: "",
        active: true,
        lastLogin: "",
      });
    const { root } = mount();
    await wait(80);

    const addButton = [...root.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Tambah Pengguna"),
    );
    expect(addButton).toBeDefined();
    click(addButton!);
    await wait(40);

    const setField = (label: string, value: string) => {
      const labelElement = [...document.querySelectorAll("label")].find(
        (entry) => entry.textContent?.trim().startsWith(label),
      );
      expect(labelElement).toBeDefined();
      const input = document.getElementById(
        labelElement!.htmlFor,
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      input!.value = value;
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    };
    setField("Nama", "Kasir Baru");
    setField("Username", "kasirbaru");
    setField("Password awal", "rahasia-awal");
    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan",
    );
    expect(saveButton).toBeDefined();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveUser).toHaveBeenCalledTimes(1);
    expect(saveButton!.isConnected).toBe(true);
    expect(document.body.textContent).toContain("Edit Pengguna");
    const usernameLabel = [...document.querySelectorAll("label")].find(
      (entry) => entry.textContent?.trim().startsWith("Username"),
    );
    expect(
      (document.getElementById(usernameLabel!.htmlFor) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(document.body.textContent).not.toContain("Password awal");

    click(saveButton!);
    await wait(60);
    expect(mocks.saveUser).toHaveBeenCalledTimes(2);
    expect(mocks.saveUser.mock.calls[1]?.[0]).toMatchObject({
      id: "usr-new",
    });
  });
});

describe("user update partial save", () => {
  it("invalidates the list and shows the original error when set-active fails", async () => {
    mocks.listUsers.mockResolvedValueOnce([
      {
        id: "usr-cashier",
        name: "Kasir Lama",
        username: "kasirlama",
        role: "CASHIER",
        email: "",
        phone: "",
        active: true,
        lastLogin: "",
      },
    ]);
    mocks.saveUser.mockRejectedValueOnce(
      new PartialSaveError("usr-cashier", new AppError("FORBIDDEN"), false),
    );
    const { root } = mount();
    await wait(80);
    expect(mocks.listUsers).toHaveBeenCalledTimes(1);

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

    expect(mocks.saveUser).toHaveBeenCalledTimes(1);
    expect(mocks.listUsers).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain(
      "Data tersimpan, tetapi status aktif gagal diubah.",
    );
    expect(document.body.textContent).toContain("Anda tidak punya akses.");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
