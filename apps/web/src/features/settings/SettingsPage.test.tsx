// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { PreferencesProvider, ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  location: { query: { tab: "perangkat" } as { tab?: string } },
  userRole: "OWNER" as "OWNER" | "ADMIN" | "CASHIER" | "WAREHOUSE",
  getSettings: vi.fn(async () => ({
    name: "TOKO JOJO",
    tagline: "",
    address: "",
    city: "",
    phone: "",
    taxId: "",
    receiptSize: "",
    showPrice: false,
    defaultLocation: "WH-BACK",
    lowStockGuidance: "Segera restok.",
  })),
  saveSettings: vi.fn(async (settings: unknown) => settings),
  devices: [] as Array<{
    id: string;
    name: string;
    platform: "WEB" | "POS" | "ANDROID";
    status: "APPROVED" | "PENDING" | "REVOKED";
    lastSeen: string;
  }>,
  revokeSession: vi.fn(async () => undefined),
  changePassword: vi.fn(async () => undefined),
}));

vi.mock("@solidjs/router", () => ({
  useBeforeLeave: () => undefined,
  useLocation: () => ({ pathname: "/pengaturan", query: mocks.location.query }),
  useNavigate: () => () => undefined,
}));

vi.mock("../../app/auth", () => ({
  useAuth: () => ({
    user: () => ({
      id: "usr-1",
      name: "Owner",
      username: "owner",
      role: mocks.userRole,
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
    getSettings: mocks.getSettings,
    saveSettings: mocks.saveSettings,
    getReceiptSettings: async () => ({
      paperSize: "58mm",
      showPrice: true,
      footer: "",
      autoPrint: false,
    }),
    listDevices: async () => mocks.devices,
    listSessions: async () => [
      {
        id: "ses-1",
        device: "",
        created: "2026-12-08T01:00:00Z",
        lastSeen: "2026-12-08T01:00:00Z",
        current: null,
      },
    ],
    revokeSession: mocks.revokeSession,
    changePassword: mocks.changePassword,
  },
}));

import { AppError } from "../../data/graphql/errors";
import { SettingsPage } from "./SettingsPage";

const wait = (milliseconds = 30) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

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
        <PreferencesProvider>
          <ToastProvider>
            <SettingsPage />
          </ToastProvider>
        </PreferencesProvider>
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
  mocks.location.query = { tab: "perangkat" };
  mocks.userRole = "OWNER";
  mocks.devices = [];
  vi.clearAllMocks();
});

describe("account password change", () => {
  const click = (element: Element) =>
    element.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  const setField = (label: string, value: string) => {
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
  };
  const fill = (current: string, next: string, confirm = next) => {
    setField("Password saat ini", current);
    setField("Password baru", next);
    setField("Konfirmasi password baru", confirm);
  };
  const submit = () =>
    click(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan password",
      )!,
    );

  beforeEach(() => {
    mocks.location.query = { tab: "akun" };
    mocks.changePassword.mockReset();
  });

  it("changes the password from the Akun tab and clears the form", async () => {
    mocks.changePassword.mockResolvedValueOnce(undefined);
    const root = mount();
    await wait(100);

    expect(root.textContent).toContain("Ubah Password");
    fill("tokojojo123", "password-baru-123");
    submit();
    await wait(80);

    expect(mocks.changePassword).toHaveBeenCalledWith(
      "tokojojo123",
      "password-baru-123",
    );
    const currentLabel = [...document.querySelectorAll("label")].find((entry) =>
      entry.textContent?.trim().startsWith("Password saat ini"),
    );
    expect(
      (document.getElementById(currentLabel!.htmlFor) as HTMLInputElement)
        .value,
    ).toBe("");
    expect(document.body.textContent).toContain("Password berhasil diubah");
  });

  it("shows a wrong current password error without leaving the account form", async () => {
    mocks.changePassword.mockRejectedValueOnce(
      new AppError(
        "VALIDATION_FAILED",
        "Periksa kembali isian.",
        undefined,
        "Password saat ini salah.",
      ),
    );
    const root = mount();
    await wait(100);

    fill("password-salah", "password-baru-123");
    submit();
    await wait(80);

    expect(mocks.changePassword).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("Ubah Password");
    expect(document.body.textContent).toContain("Password saat ini salah.");
  });

  it("validates password length and confirmation before calling the repository", async () => {
    mount();
    await wait(100);

    fill("tokojojo123", "pendek", "pendek");
    submit();
    await wait(30);
    expect(mocks.changePassword).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "Password baru minimal 12 karakter.",
    );

    setField("Password baru", "password-baru-123");
    await wait(10);
    expect(document.body.textContent).not.toContain(
      "Password baru minimal 12 karakter.",
    );
    fill("tokojojo123", "password-baru-123", "password-baru-456");
    submit();
    await wait(30);
    expect(mocks.changePassword).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "Konfirmasi password baru tidak cocok.",
    );
  });

  it("keeps the Akun password form available to non-managing roles", async () => {
    mocks.userRole = "WAREHOUSE";
    const root = mount();
    await wait(100);

    expect(root.textContent).toContain("Ubah Password");
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].some((tab) =>
        tab.textContent?.includes("Akun"),
      ),
    ).toBe(true);
  });
});

describe("store stock guidance", () => {
  it("loads, saves, and clears lowStockGuidance from the Stok tab", async () => {
    mocks.location.query = { tab: "stok" };
    const root = mount();
    await wait(100);

    expect(root.textContent).not.toContain("Ambang stok menipis");
    const field = root.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Panduan stok menipis"]',
    );
    expect(field).not.toBeNull();
    expect(field!.value).toBe("Segera restok.");

    const setValue = (value: string) => {
      field!.value = value;
      field!.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const save = () =>
      [...root.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Simpan perubahan",
      ) as HTMLButtonElement;
    const clickSave = () =>
      save().dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );

    expect(save().disabled).toBe(true);
    setValue("Hubungi gudang.");
    await wait(30);
    expect(save().disabled).toBe(false);
    clickSave();
    await wait(100);

    expect(mocks.saveSettings).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        lowStockGuidance: "Hubungi gudang.",
        defaultLocation: "WH-BACK",
      }),
    );

    setValue("");
    await wait(30);
    clickSave();
    await wait(100);

    expect(mocks.saveSettings).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ lowStockGuidance: "" }),
    );
  });
});

describe("session self-revoke", () => {
  it("confirms before revoking a session whose current marker is unknown", async () => {
    const root = mount();
    await wait(100);

    const revoke = [...root.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Cabut",
    );
    expect(revoke).toBeDefined();
    revoke!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await wait(50);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(
      "Jika ini sesi aktif Anda, mencabutnya akan langsung mengeluarkan Anda.",
    );
    expect(mocks.revokeSession).not.toHaveBeenCalled();

    const confirm = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Cabut sesi",
    );
    confirm!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
    await wait(50);

    expect(mocks.revokeSession).toHaveBeenCalledWith("ses-1");
  });
});

describe("device approval actions", () => {
  it("only offers Setujui for pending devices", async () => {
    mocks.devices = [
      {
        id: "dev-pending",
        name: "POS-PENDING",
        platform: "POS",
        status: "PENDING",
        lastSeen: "2026-12-08T01:00:00Z",
      },
      {
        id: "dev-revoked",
        name: "POS-REVOKED",
        platform: "POS",
        status: "REVOKED",
        lastSeen: "2026-12-08T01:00:00Z",
      },
    ];
    const root = mount();
    await wait(100);

    const rows = [...root.querySelectorAll("tbody tr")];
    const pending = rows.find((row) =>
      row.textContent?.includes("POS-PENDING"),
    );
    const revoked = rows.find((row) =>
      row.textContent?.includes("POS-REVOKED"),
    );
    expect(pending).toBeDefined();
    expect(revoked).toBeDefined();

    const hasButton = (row: Element, label: string) =>
      [...row.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === label,
      );
    expect(hasButton(pending!, "Setujui")).toBe(true);
    expect(hasButton(revoked!, "Setujui")).toBe(false);
    expect(hasButton(revoked!, "Cabut")).toBe(false);
  });
});
