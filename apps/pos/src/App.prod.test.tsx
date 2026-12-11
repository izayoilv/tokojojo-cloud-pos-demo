// @vitest-environment happy-dom
import { PreferencesProvider, ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { PosProvider } from "./app/PosProvider";
import { createPosStore } from "./app/store";
import {
  createFakeIpc,
  type FakeIpc,
  testAuth,
  testBootstrap,
  testSaleView,
  testShift,
  testUser,
} from "./app/testIpc";

const click = (element: Element) => {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );
};

const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(label),
  );

const pressPin = (root: HTMLElement, pin: string) => {
  for (const digit of pin) {
    const button = root.querySelector<HTMLButtonElement>(
      `[data-pin-digit="${digit}"]`,
    );
    expect(button).not.toBeNull();
    click(button!);
  }
  const submit = findButton(root, "Buka");
  expect(submit).toBeDefined();
  click(submit!);
};

let dispose: (() => void) | undefined;

function mount(ipc: FakeIpc) {
  const root = document.createElement("div");
  document.body.append(root);
  const store = createPosStore({ ipc });

  dispose = render(
    () => (
      <PreferencesProvider defaultTheme="light">
        <ToastProvider>
          <PosProvider store={store}>
            <App />
          </PosProvider>
        </ToastProvider>
      </PreferencesProvider>
    ),
    root,
  );

  return { root, store };
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  window.localStorage.clear();
});

describe("production IPC boundary", () => {
  it("bootstraps and unlocks through IPC with no demo controls or credentials", async () => {
    const ipc = createFakeIpc();
    const user = testUser();
    let unlocked = false;
    ipc.setHandler("bootstrap", () =>
      unlocked
        ? testBootstrap({
            auth: testAuth({ unlocked: true, userId: "device-1" }),
            session: { user, shift: testShift() },
            users: [user],
            connection: "ONLINE",
            state: { connection: "ONLINE", posState: "ONLINE", reason: null },
          })
        : testBootstrap(),
    );
    ipc.setHandler("unlock", () => {
      unlocked = true;
      return {
        unlocked: true,
        failedAttempts: 0,
        attemptsRemaining: 10,
        lockedUntil: null,
        supportRequired: false,
      };
    });
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);

    const { root, store } = mount(ipc);

    await vi.waitFor(() => expect(store.state.screen()).toBe("LOCK"));
    expect(root.textContent).toContain("Masukkan PIN");
    expect(
      root.querySelector<HTMLButtonElement>('[data-pin-digit="1"]')?.disabled,
    ).toBe(false);

    for (const forbidden of [
      "Kontrol demo",
      "Hanya untuk demo",
      "Ganti pengguna",
      "Setujui perangkat",
      "Aktifkan perangkat",
      "#8",
      "4321",
      "tokojojo",
    ]) {
      expect(root.textContent).not.toContain(forbidden);
    }

    pressPin(root, "1234");
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));

    expect(ipc.calls.find((call) => call.command === "unlock")?.args).toEqual({
      pin: "1234",
    });
    expect(root.textContent).not.toContain("Hanya untuk demo");
  });

  it("shows the enrollment screen from bootstrap without demo approval buttons", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-BARU",
        deviceStatus: "PENDING",
        state: { connection: "LOCKED", posState: "ENROLLMENT", reason: null },
      }),
    );

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    expect(root.textContent).toContain("Aktivasi perangkat");
    expect(findButton(root, "Setujui perangkat")).toBeUndefined();
    expect(findButton(root, "Aktifkan perangkat")).toBeUndefined();
    expect(findButton(root, "Cek status")).toBeDefined();
    for (const forbidden of ["Hanya untuk demo", "#8", "Kontrol demo"]) {
      expect(root.textContent).not.toContain(forbidden);
    }
  });

  it("does not show activation for a BLOCKED active device", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        state: {
          connection: "ONLINE",
          posState: "BLOCKED",
          reason: "unlock attempts exhausted",
        },
      }),
    );

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));

    expect(root.textContent).not.toContain("Aktifkan perangkat");
    expect(root.textContent).not.toContain("Lanjutkan ke PIN");
    expect(root.textContent).toContain("Terkunci");
    expect(root.textContent).toContain("unlock attempts exhausted");
  });

  it("keeps history free of mock return, void, and role actions", async () => {
    const ipc = createFakeIpc();
    const user = testUser({ role: "OWNER" });
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        session: { user, shift: testShift() },
        users: [user],
        connection: "ONLINE",
        state: { connection: "ONLINE", posState: "ONLINE", reason: null },
      }),
    );
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("sales", () => ({
      items: [testSaleView({ clientOrderId: "sale-prod" })],
      total: 1,
    }));

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));

    store.actions.go("HISTORY");
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Riwayat Transaksi"),
    );
    await vi.waitFor(() => expect(root.textContent).toContain("INV/"));

    expect(findButton(root, "Retur")).toBeUndefined();
    expect(findButton(root, "Void")).toBeUndefined();
    expect(findButton(root, "Aktifkan izin demo OWNER")).toBeUndefined();
    expect(root.textContent).not.toContain("Hanya untuk demo");
    expect(root.textContent).not.toContain("#8");
  });
});
