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
  testProduct,
  testSaleView,
  testSettings,
  testShift,
  testUser,
} from "./app/testIpc";

const click = (element: Element) => {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
  );
};

const findButton = (
  root: HTMLElement,
  label: string,
  scope: ParentNode = root,
) =>
  [...scope.querySelectorAll("button")].find((button) =>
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

function onboardingIpc() {
  const ipc = createFakeIpc();
  const user = testUser();
  let unlocked = false;
  ipc.setHandler("bootstrap", () =>
    unlocked
      ? testBootstrap({
          auth: testAuth({ unlocked: true, userId: "device-1" }),
          session: { user, shift: null },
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
  ipc.setHandler("products", () => [testProduct()]);
  ipc.setHandler("customers", () => []);
  ipc.setHandler("open_shift", () => testShift());
  return ipc;
}

describe("POS screens through IPC", () => {
  it("unlocks, opens a shift, sells, and reaches the receipt", async () => {
    const ipc = onboardingIpc();
    ipc.setHandler("create_sale", () => ({
      sale: testSaleView({ totalAmount: "20000", subtotal: "20000" }),
      duplicate: false,
      synced: true,
    }));

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("LOCK"));

    pressPin(root, "1234");
    await vi.waitFor(() => expect(store.state.screen()).toBe("OPEN_SHIFT"));

    const openingCash = root.querySelector<HTMLInputElement>(
      'input[inputmode="numeric"]',
    );
    expect(openingCash).not.toBeNull();
    openingCash!.value = "100000";
    openingCash!.dispatchEvent(new Event("input", { bubbles: true }));
    click(findButton(root, "Buka shift")!);

    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    const product = findButton(root, "Beras");
    expect(product).toBeDefined();
    click(product!);
    expect(store.state.cart()).toHaveLength(1);
    expect(store.state.totals().total).toBe(20000);

    click(findButton(root, "Bayar")!);
    await vi.waitFor(() => expect(store.state.screen()).toBe("PAYMENT"));

    click(findButton(root, "Selesaikan & Cetak Struk")!);
    await vi.waitFor(() => expect(store.state.screen()).toBe("RECEIPT"));

    expect(store.state.receipt()?.total).toBe(20000);
    expect(store.state.receipt()?.payments[0]?.method).toBe("CASH");
    const request = (
      ipc.calls.find((call) => call.command === "create_sale")?.args as {
        request: { payments: Array<{ method: string; amount: string }> };
      }
    ).request;
    expect(request.payments).toEqual([
      expect.objectContaining({ method: "CASH", amount: "20000" }),
    ]);
    expect(root.textContent).not.toContain("#8");
  });

  it("updates paper size through the IPC settings command", async () => {
    const ipc = onboardingIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        session: { user: testUser(), shift: testShift() },
        users: [testUser()],
        connection: "ONLINE",
        state: { connection: "ONLINE", posState: "ONLINE", reason: null },
      }),
    );
    ipc.setHandler("update_settings", (args) => {
      const update = (args as { update: { paperSize: string | null } }).update;
      return testSettings({
        paperSize: update.paperSize === "MM58" ? "MM58" : "MM80",
      });
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));

    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));

    click(findButton(root, "58 mm")!);
    await vi.waitFor(() =>
      expect(store.state.settings().paperSize).toBe("MM58"),
    );
    expect(
      ipc.calls.find((call) => call.command === "update_settings")?.args,
    ).toEqual({
      update: {
        paperSize: "MM58",
        autoPrint: null,
        theme: null,
        textScale: null,
      },
    });
  });
});
