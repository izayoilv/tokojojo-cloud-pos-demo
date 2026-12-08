// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resetUserPassword: vi.fn(async () => "tj-rahasia-sekali"),
  saveUser: vi.fn(async () => {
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
    listUsers: async () => [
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
    ],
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
});

describe("temporary password", () => {
  it("stays in component memory only and clears when the modal closes", async () => {
    const { root, queryClient } = mount();
    await wait(80);

    const reset = root.querySelector<HTMLButtonElement>(
      'button[aria-label="Reset password Owner"]',
    );
    expect(reset).not.toBeNull();
    expect(reset!.disabled).toBe(false);
    click(reset!);
    await wait(60);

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
