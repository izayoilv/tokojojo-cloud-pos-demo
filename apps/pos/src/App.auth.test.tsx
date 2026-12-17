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
  type FakeIpcHandler,
  testAuth,
  testBootstrap,
  testPinLockout,
  testProduct,
  testSettings,
  testShift,
  testSyncStatus,
  testUser,
} from "./app/testIpc";
import { IpcError } from "./lib/ipc";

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

const inputByLabel = (root: HTMLElement, label: string) =>
  root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const pressPin = (root: HTMLElement, pin: string) => {
  for (const digit of pin) {
    const button = root.querySelector<HTMLButtonElement>(
      `[data-pin-digit="${digit}"]`,
    );
    expect(button).not.toBeNull();
    click(button!);
  }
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

const lockedBootstrap = (overrides = {}) =>
  testBootstrap({
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    auth: testAuth(),
    state: { connection: "LOCKED", posState: "LOCK", reason: null },
    sync: testSyncStatus({ connection: "LOCKED" }),
    ...overrides,
  });

const unlockedBootstrap = (overrides = {}) => {
  const user = testUser();
  const shift = testShift();
  return testBootstrap({
    deviceName: "POS-01",
    deviceStatus: "ACTIVE",
    auth: testAuth({ unlocked: true, userId: "device-1" }),
    session: { user, shift },
    users: [user],
    connection: "ONLINE",
    state: { connection: "ONLINE", posState: "ONLINE", reason: null },
    sync: testSyncStatus({ connection: "ONLINE" }),
    ...overrides,
  });
};

const waitForLockedBootstrap = async (
  store: ReturnType<typeof createPosStore>,
) => {
  await vi.waitFor(() => expect(store.state.device().name).toBe("POS-01"));
};

const fillEnrollment = (root: HTMLElement, pin: string) => {
  setInput(inputByLabel(root, "Username admin")!, "owner");
  setInput(inputByLabel(root, "Kata sandi admin")!, "secret");
  setInput(inputByLabel(root, "PIN baru")!, pin);
  setInput(inputByLabel(root, "Konfirmasi PIN")!, pin);
};

async function enrollmentStore() {
  const ipc = createFakeIpc();
  let enrolled = false;
  ipc.setHandler("bootstrap", () =>
    enrolled
      ? testBootstrap({
          deviceName: "pos-host",
          deviceStatus: "PENDING",
          auth: testAuth({ unlocked: true }),
          state: {
            connection: "LOCKED",
            posState: "PENDING",
            reason: "device pending activation",
          },
          sync: testSyncStatus({ connection: "LOCKED" }),
          supportPhone: "+62 812 0000 0000",
          supportQr: "https://support.example.test/qr",
        })
      : testBootstrap({
          deviceName: null,
          deviceStatus: null,
          auth: testAuth(),
          state: {
            connection: "LOCKED",
            posState: "ENROLLMENT",
            reason: "no device enrollment",
          },
          sync: testSyncStatus({ connection: "LOCKED" }),
          supportPhone: "+62 812 0000 0000",
          supportQr: "https://support.example.test/qr",
        }),
  );
  ipc.setHandler("enroll", () => {
    enrolled = true;
    return {
      deviceId: "device-1",
      deviceStatus: "PENDING",
    };
  });
  ipc.setHandler("pos_users", () => []);
  return ipc;
}

describe("enrollment", () => {
  it("submits the admin credentials and PIN without asking for a device name", async () => {
    const ipc = await enrollmentStore();
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    expect(inputByLabel(root, "Nama perangkat")).toBeNull();
    fillEnrollment(root, "1234");
    click(findButton(root, "Daftarkan perangkat")!);

    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "enroll")).toBe(true),
    );
    expect(ipc.calls.find((call) => call.command === "enroll")?.args).toEqual({
      adminUsername: "owner",
      adminPassword: "secret",
      pin: "1234",
    });
    await vi.waitFor(() =>
      expect(root.textContent).toContain("menunggu persetujuan admin"),
    );
    expect(root.textContent).toContain("pos-host");
    expect(root.textContent).not.toContain("Daftarkan perangkat");
    expect(root.textContent).not.toContain("Masukkan PIN");
  });

  it("checks pending status by retrying signed login", async () => {
    const ipc = await enrollmentStore();
    ipc.setHandler("login", () => ({
      userId: "user-1",
      deviceStatus: "PENDING",
      tokensIssued: false,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      offlineExpiresAt: null,
      graceUntil: null,
    }));
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    fillEnrollment(root, "1234");
    click(findButton(root, "Daftarkan perangkat")!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("menunggu persetujuan admin"),
    );

    expect(inputByLabel(root, "Username admin")?.value).toBe("owner");
    expect(inputByLabel(root, "Kata sandi admin")?.value).toBe("secret");
    click(findButton(root, "Cek status")!);

    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "login")).toBe(true),
    );
    expect(ipc.calls.find((call) => call.command === "login")?.args).toEqual({
      username: "owner",
      password: "secret",
    });
    await vi.waitFor(() =>
      expect(root.textContent).toContain(
        "Status masih menunggu persetujuan admin.",
      ),
    );
    expect(store.state.screen()).toBe("ENROLLMENT");
  });

  it("asks for credentials before checking a pending device after restart", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "pos-host",
        deviceStatus: "PENDING",
        auth: testAuth({ unlocked: true }),
        state: {
          connection: "LOCKED",
          posState: "PENDING",
          reason: "device pending activation",
        },
        sync: testSyncStatus({ connection: "LOCKED" }),
      }),
    );
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    click(findButton(root, "Cek status")!);
    expect(root.textContent).toContain(
      "Username dan kata sandi admin wajib diisi.",
    );
    expect(ipc.calls.some((call) => call.command === "login")).toBe(false);

    setInput(inputByLabel(root, "Username admin")!, "owner");
    setInput(inputByLabel(root, "Kata sandi admin")!, "secret");
    ipc.setHandler("login", () => ({
      userId: "user-1",
      deviceStatus: "PENDING",
      tokensIssued: false,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      offlineExpiresAt: null,
      graceUntil: null,
    }));
    click(findButton(root, "Cek status")!);

    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "login")).toBe(true),
    );
    expect(ipc.calls.find((call) => call.command === "login")?.args).toEqual({
      username: "owner",
      password: "secret",
    });
  });

  it("accepts 4- and 6-digit PINs and rejects 3 or 7 digits", async () => {
    const ipc = await enrollmentStore();
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    fillEnrollment(root, "123");
    click(findButton(root, "Daftarkan perangkat")!);
    expect(root.textContent).toContain("4–6 digit");
    expect(ipc.calls.some((call) => call.command === "enroll")).toBe(false);

    fillEnrollment(root, "1234567");
    click(findButton(root, "Daftarkan perangkat")!);
    expect(root.textContent).toContain("4–6 digit");
    expect(ipc.calls.some((call) => call.command === "enroll")).toBe(false);

    fillEnrollment(root, "123456");
    click(findButton(root, "Daftarkan perangkat")!);
    await vi.waitFor(() =>
      expect(ipc.calls.find((call) => call.command === "enroll")?.args).toEqual(
        expect.objectContaining({ pin: "123456" }),
      ),
    );
  });

  it("shows a typed enrollment error", async () => {
    const ipc = await enrollmentStore();
    ipc.setHandler("enroll", () => {
      throw new IpcError("AUTH_INVALID", "Kredensial admin salah", false);
    });
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    fillEnrollment(root, "1234");
    click(findButton(root, "Daftarkan perangkat")!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain("Kredensial admin salah"),
    );
    expect(store.state.screen()).toBe("ENROLLMENT");
    expect(store.state.errorCode()).toBe("AUTH_INVALID");
  });

  it("renders support contact without mailto or remote images", async () => {
    const ipc = await enrollmentStore();
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    expect(root.textContent).toContain("+62 812 0000 0000");
    expect(root.textContent).toContain("https://support.example.test/qr");
    expect(root.innerHTML).not.toContain("mailto:");
    expect(root.querySelector('img[src^="http"]')).toBeNull();
  });

  it("resets an incomplete local enrollment only after explicit confirmation", async () => {
    const ipc = createFakeIpc();
    let resetAvailable = true;
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: null,
        deviceStatus: null,
        enrollmentResetAvailable: resetAvailable,
        auth: testAuth(),
        state: {
          connection: "LOCKED",
          posState: "ENROLLMENT",
          reason: "no device enrollment",
        },
        sync: testSyncStatus({ connection: "LOCKED" }),
      }),
    );
    ipc.setHandler("reset_local_enrollment", () => {
      resetAvailable = false;
      return "/data/quarantine/enrollment-reset-20261217T000000000Z";
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    const openReset = findButton(root, "Reset local enrollment");
    expect(openReset).toBeDefined();
    click(openReset!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Reset local enrollment?"),
    );
    expect(document.body.textContent).toContain("admin mungkin perlu revoke");
    expect(
      ipc.calls.some((call) => call.command === "reset_local_enrollment"),
    ).toBe(false);

    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-action="confirm-reset-local-enrollment"]',
    );
    expect(confirm).not.toBeNull();
    click(confirm!);

    await vi.waitFor(() =>
      expect(
        ipc.calls.some((call) => call.command === "reset_local_enrollment"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain(
        "enrollment-reset-20261217T000000000Z",
      ),
    );
    expect(findButton(root, "Reset local enrollment")).toBeUndefined();
  });
});

const enrollmentBootstrap = (
  resetAvailable: boolean,
  reconcileRequired = false,
) =>
  testBootstrap({
    deviceName: null,
    deviceStatus: null,
    enrollmentResetAvailable: resetAvailable,
    enrollmentReconcileRequired: reconcileRequired,
    auth: testAuth(),
    state: {
      connection: "LOCKED",
      posState: "ENROLLMENT",
      reason: "no device enrollment",
    },
    sync: testSyncStatus({ connection: "LOCKED" }),
  });

describe.each([
  [
    "API_UNAVAILABLE",
    "Server 503 atau tidak dapat dihubungi.",
    false,
    "server 503/unreachable",
  ],
  [
    "ENROLLMENT_RECONCILE",
    "Perangkat pending mungkin sudah dibuat server.",
    true,
    "lost response",
  ],
])(
  "failed enrollment recovery (%s)",
  (code, message, reconcileRequired, label) => {
    it(`does not require reset after a fresh failed enroll (${label})`, async () => {
      const ipc = createFakeIpc();
      let failed = false;
      ipc.setHandler("bootstrap", () =>
        enrollmentBootstrap(false, failed && reconcileRequired),
      );
      ipc.setHandler("enroll", () => {
        failed = true;
        throw new IpcError(code, message, false);
      });

      const { root, store } = mount(ipc);
      await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));
      expect(store.state.enrollmentResetAvailable()).toBe(false);
      expect(findButton(root, "Reset local enrollment")).toBeUndefined();

      fillEnrollment(root, "1234");
      click(findButton(root, "Daftarkan perangkat")!);

      await vi.waitFor(() => expect(store.state.error()).toContain(message));
      expect(store.state.enrollmentResetAvailable()).toBe(false);
      expect(findButton(root, "Reset local enrollment")).toBeUndefined();
      expect(root.textContent).toContain(message);
      expect(store.state.enrollmentReconcileRequired()).toBe(reconcileRequired);
      if (reconcileRequired) {
        expect(root.textContent).toContain(
          "Hasil enrollment sebelumnya belum pasti.",
        );
        expect(root.textContent).toContain("revoke");
      } else {
        expect(root.textContent).not.toContain(
          "Hasil enrollment sebelumnya belum pasti.",
        );
      }
    });
  },
);

describe("persisted reconcile guidance", () => {
  it("shows the guidance from bootstrap after restart without enabling reset", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => enrollmentBootstrap(false, true));

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));

    expect(store.state.enrollmentReconcileRequired()).toBe(true);
    expect(root.textContent).toContain(
      "Hasil enrollment sebelumnya belum pasti.",
    );
    expect(root.textContent).toContain("revoke");
    expect(store.state.enrollmentResetAvailable()).toBe(false);
    expect(findButton(root, "Reset local enrollment")).toBeUndefined();
  });
});

describe("reset local enrollment failures", () => {
  it("keeps the confirmation modal open and shows the reset error", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => enrollmentBootstrap(true));
    ipc.setHandler("reset_local_enrollment", () => {
      throw new IpcError(
        "STORAGE_FAILED",
        "Reset lokal gagal dipindahkan.",
        false,
      );
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));
    click(findButton(root, "Reset local enrollment")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Reset local enrollment?"),
    );
    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-action="confirm-reset-local-enrollment"]',
    );
    expect(confirm).not.toBeNull();
    click(confirm!);

    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Reset lokal gagal dipindahkan.",
      ),
    );
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("data-closed")).toBe(false);
    expect(dialog?.hasAttribute("data-expanded")).toBe(true);
    expect(dialog?.textContent).toContain("Reset lokal gagal dipindahkan.");
    expect(
      dialog?.querySelector('[data-action="confirm-reset-local-enrollment"]'),
    ).not.toBeNull();
    expect(store.state.enrollmentResetAvailable()).toBe(true);
    expect(root.textContent).not.toContain(
      "Data lokal dipindahkan ke karantina",
    );
  });

  it("keeps the quarantine notice when refreshing bootstrap fails after reset", async () => {
    const ipc = createFakeIpc();
    let resetDone = false;
    ipc.setHandler("bootstrap", () => {
      if (resetDone) {
        throw new IpcError(
          "API_UNAVAILABLE",
          "Gagal memuat ulang status.",
          true,
        );
      }
      return enrollmentBootstrap(true);
    });
    ipc.setHandler("reset_local_enrollment", () => {
      resetDone = true;
      return "/data/quarantine/enrollment-reset-20261217T000000000Z";
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));
    click(findButton(root, "Reset local enrollment")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Reset local enrollment?"),
    );
    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-action="confirm-reset-local-enrollment"]',
    );
    expect(confirm).not.toBeNull();
    click(confirm!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain(
        "enrollment-reset-20261217T000000000Z",
      ),
    );
    expect(root.textContent).toContain("Data lokal dipindahkan ke karantina");
    expect(store.state.enrollmentResetAvailable()).toBe(false);
    expect(findButton(root, "Reset local enrollment")).toBeUndefined();
  });
});

describe("enroll versus reset concurrency", () => {
  it("disables the reset action and confirmation while enrollment is in flight", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => enrollmentBootstrap(true));
    let resolveEnroll:
      | ((value: { deviceId: string; deviceStatus: "PENDING" }) => void)
      | undefined;
    ipc.setHandler("enroll", () => {
      return new Promise((resolve) => {
        resolveEnroll = resolve;
      });
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));
    fillEnrollment(root, "1234");

    click(findButton(root, "Reset local enrollment")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Reset local enrollment?"),
    );
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    const confirm = dialog?.querySelector<HTMLButtonElement>(
      '[data-action="confirm-reset-local-enrollment"]',
    );
    const resetCardButton = findButton(root, "Reset local enrollment");
    expect(confirm).not.toBeNull();
    expect(resetCardButton).toBeDefined();

    root
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "enroll")).toBe(true),
    );

    expect(resetCardButton!.disabled).toBe(true);
    expect(confirm!.disabled).toBe(true);

    resolveEnroll?.({ deviceId: "device-1", deviceStatus: "PENDING" });
    await vi.waitFor(() =>
      expect(
        ipc.calls.filter((call) => call.command === "enroll"),
      ).toHaveLength(1),
    );
  });
});

describe("reset in flight", () => {
  it("keeps the reset dialog open, blocks enrollment, then allows enrollment after reset", async () => {
    const ipc = createFakeIpc();
    let resetDone = false;
    let resolveReset: (() => void) | undefined;
    ipc.setHandler("bootstrap", () => enrollmentBootstrap(!resetDone));
    ipc.setHandler("enroll", () => ({
      deviceId: "device-1",
      deviceStatus: "PENDING",
    }));
    ipc.setHandler("reset_local_enrollment", () => {
      return new Promise((resolve) => {
        resolveReset = () => {
          resetDone = true;
          resolve("/data/quarantine/enrollment-reset-20261217T000000000Z");
        };
      });
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("ENROLLMENT"));
    fillEnrollment(root, "1234");

    click(findButton(root, "Reset local enrollment")!);
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Reset local enrollment?"),
    );
    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-action="confirm-reset-local-enrollment"]',
    );
    expect(confirm).not.toBeNull();
    click(confirm!);
    await vi.waitFor(() =>
      expect(
        ipc.calls.some((call) => call.command === "reset_local_enrollment"),
      ).toBe(true),
    );

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.hasAttribute("data-expanded")).toBe(true);
    const close = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Tutup"]',
    );
    expect(close).toBeDefined();
    click(close!);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(dialog?.hasAttribute("data-expanded")).toBe(true);
    expect(dialog?.hasAttribute("data-closed")).toBe(false);

    const submit = findButton(root, "Daftarkan perangkat")!;
    expect(submit.disabled).toBe(true);
    root
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ipc.calls.some((call) => call.command === "enroll")).toBe(false);

    resolveReset?.();
    await vi.waitFor(() =>
      expect(store.state.enrollmentResetAvailable()).toBe(false),
    );
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    click(submit);
    await vi.waitFor(() =>
      expect(ipc.calls.some((call) => call.command === "enroll")).toBe(true),
    );
    expect(ipc.calls.find((call) => call.command === "enroll")?.args).toEqual(
      expect.objectContaining({ pin: "1234" }),
    );
  });
});

describe("PIN unlock", () => {
  it("accepts a 4-digit PIN and enters the shift flow", async () => {
    const ipc = createFakeIpc();
    let unlocked = false;
    ipc.setHandler("bootstrap", () =>
      unlocked
        ? unlockedBootstrap({
            session: { user: testUser(), shift: null },
            state: { connection: "ONLINE", posState: "ONLINE", reason: null },
          })
        : lockedBootstrap(),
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
    ipc.setHandler("pos_users", () => [testUser()]);
    ipc.setHandler("current_shift", () => null);

    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    pressPin(root, "1234");
    click(findButton(root, "Buka")!);

    await vi.waitFor(() => expect(store.state.screen()).toBe("OPEN_SHIFT"));
    expect(ipc.calls.find((call) => call.command === "unlock")?.args).toEqual({
      pin: "1234",
    });
  });

  it("accepts a 6-digit PIN", async () => {
    const ipc = createFakeIpc();
    let unlocked = false;
    ipc.setHandler("bootstrap", () =>
      unlocked ? unlockedBootstrap() : lockedBootstrap(),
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
    ipc.setHandler("pos_users", () => [testUser()]);
    ipc.setHandler("current_shift", () => null);

    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    pressPin(root, "123456");
    expect(root.querySelector('[aria-label="PIN 6 digit"]')).not.toBeNull();
    click(findButton(root, "Buka")!);

    await vi.waitFor(() =>
      expect(ipc.calls.find((call) => call.command === "unlock")?.args).toEqual(
        { pin: "123456" },
      ),
    );
  });

  it("rejects 3 digits and caps entry at 6 digits", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => lockedBootstrap());
    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    pressPin(root, "123");
    expect((findButton(root, "Buka") as HTMLButtonElement).disabled).toBe(true);

    pressPin(root, "4567");
    expect(root.querySelector('[aria-label="PIN 6 digit"]')).not.toBeNull();
    expect((findButton(root, "Buka") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("displays Rust attempt counts, lockout, and support states", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => lockedBootstrap());
    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 4,
      attemptsRemaining: 6,
      lockedUntil: null,
      supportRequired: false,
    }));
    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    pressPin(root, "0000");
    click(findButton(root, "Buka")!);
    await vi.waitFor(() => expect(store.state.pinAttempts()).toBe(4));
    expect(store.state.pinAttemptsRemaining()).toBe(6);
    expect(store.state.pinSupportRequired()).toBe(false);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("6 percobaan tersisa"),
    );

    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 5,
      attemptsRemaining: 5,
      lockedUntil: until,
      supportRequired: false,
    }));
    pressPin(root, "0000");
    click(findButton(root, "Buka")!);
    await vi.waitFor(() =>
      expect(root.textContent).toContain("Coba lagi dalam"),
    );
    expect(
      root.querySelector<HTMLButtonElement>('[data-pin-digit="1"]')?.disabled,
    ).toBe(true);

    ipc.setHandler("unlock", () => ({
      unlocked: false,
      failedAttempts: 10,
      attemptsRemaining: 0,
      lockedUntil: null,
      supportRequired: true,
    }));
    await store.actions.unlock("0000");
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));
    expect(root.querySelector("[data-pin-digit]")).toBeNull();
  });
});

describe("persisted PIN lockout", () => {
  it("shows the Rust lockout countdown after a restart", async () => {
    const ipc = createFakeIpc();
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    ipc.setHandler("bootstrap", () =>
      lockedBootstrap({
        pinLockout: testPinLockout({
          failedAttempts: 5,
          attemptsRemaining: 5,
          lockedUntil: until,
          supportRequired: false,
        }),
      }),
    );

    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    expect(root.textContent).toContain("Coba lagi dalam");
    expect(root.textContent).toContain("5 percobaan gagal");
    expect(
      root.querySelector<HTMLButtonElement>('[data-pin-digit="1"]')?.disabled,
    ).toBe(true);
  });

  it("shows support-required after a restart and disables entry", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      lockedBootstrap({
        supportPhone: "+62 812 0000 0000",
        pinLockout: testPinLockout({
          failedAttempts: 10,
          attemptsRemaining: 0,
          lockedUntil: null,
          supportRequired: true,
        }),
      }),
    );

    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);

    expect(root.textContent).toContain("Batas PIN tercapai");
    expect(root.textContent).toContain("+62 812 0000 0000");
    expect(
      root.querySelector<HTMLButtonElement>('[data-pin-digit="1"]')?.disabled,
    ).toBe(true);
  });
});

describe("AUTH_REQUIRED routing", () => {
  it("bootstraps and stays on device login, never the PIN pad", async () => {
    const ipc = createFakeIpc();
    const user = testUser();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "AUTH_REQUIRED",
          reason: "device login required",
        },
        sync: testSyncStatus({ connection: "LOCKED" }),
      }),
    );
    ipc.setHandler("login", () => ({
      userId: "device-1",
      deviceStatus: "ACTIVE",
      tokensIssued: true,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      offlineExpiresAt: null,
      graceUntil: null,
    }));

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));
    expect(inputByLabel(root, "Username perangkat")).not.toBeNull();
    expect(root.querySelector("[data-pin-digit]")).toBeNull();

    ipc.emit("auth", {
      session: { user, shift: testShift() },
      auth: testAuth({ unlocked: true, userId: "device-1" }),
    });

    expect(store.state.screen()).toBe("HARD_LOCK");
    expect(root.querySelector("[data-pin-digit]")).toBeNull();
    expect(inputByLabel(root, "Username perangkat")).not.toBeNull();
  });
});

describe("local cashier picker", () => {
  it("lists users and calls select_user for the chosen cashier", async () => {
    const ipc = createFakeIpc();
    const cashier = testUser();
    const admin = testUser({
      id: "user-2",
      username: "siti",
      name: "Siti Rahmawati",
      role: "ADMIN",
    });
    const shift = testShift({ userId: "user-2", userName: "Siti Rahmawati" });
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        session: null,
        users: [cashier, admin],
        state: { connection: "ONLINE", posState: "ONLINE", reason: null },
      }),
    );
    ipc.setHandler("pos_users", () => [cashier, admin]);
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("select_user", () => {
      ipc.emit("auth", {
        session: { user: admin, shift },
        auth: testAuth({ unlocked: true, userId: "device-1" }),
      });
      return admin;
    });
    ipc.setHandler("current_shift", () => shift);

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(root.textContent).toContain("Pilih kasir"));

    expect(root.textContent).toContain("Dewi Lestari");
    expect(root.textContent).toContain("Siti Rahmawati");
    const pickerButton = root.querySelector<HTMLButtonElement>(
      '[data-user-id="user-2"]',
    );
    expect(pickerButton).not.toBeNull();
    click(pickerButton!);

    await vi.waitFor(() =>
      expect(
        ipc.calls.find((call) => call.command === "select_user")?.args,
      ).toEqual({ id: "user-2" }),
    );
    await vi.waitFor(() => expect(store.state.session()?.id).toBe("user-2"));
  });

  it("clears the cart when switching cashiers", async () => {
    const ipc = createFakeIpc();
    const admin = testUser({
      id: "user-2",
      username: "siti",
      name: "Siti Rahmawati",
      role: "ADMIN",
    });
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("select_user", () => {
      ipc.emit("auth", {
        session: { user: admin, shift: testShift() },
        auth: testAuth({ unlocked: true, userId: "device-1" }),
      });
      return admin;
    });
    ipc.setHandler("current_shift", () => testShift());

    const { store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.addProduct("product-1", "unit-1");
    expect(store.state.cart()).toHaveLength(1);

    await store.actions.selectUser("user-2");

    expect(store.state.session()?.id).toBe("user-2");
    expect(store.state.cart()).toHaveLength(0);
    expect(store.state.selectedCustomerId()).toBeNull();
  });
});

describe("no local cashier", () => {
  it("shows a support/reload state instead of looping on the PIN pad", async () => {
    const ipc = createFakeIpc();
    let unlocked = false;
    ipc.setHandler("bootstrap", () =>
      unlocked
        ? unlockedBootstrap({
            session: null,
            users: [],
            state: { connection: "ONLINE", posState: "ONLINE", reason: null },
          })
        : lockedBootstrap(),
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
    ipc.setHandler("pos_users", () => []);

    const { root, store } = mount(ipc);
    await waitForLockedBootstrap(store);
    pressPin(root, "1234");
    click(findButton(root, "Buka")!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain("Tidak ada kasir aktif"),
    );
    expect(root.querySelector("[data-pin-digit]")).toBeNull();
    expect(findButton(root, "Muat ulang kasir")).toBeDefined();
  });
});

describe("hard lock", () => {
  it("logs in with the device account and restores the sale flow", async () => {
    const ipc = createFakeIpc();
    let loggedIn = false;
    ipc.setHandler("bootstrap", () =>
      loggedIn
        ? unlockedBootstrap()
        : testBootstrap({
            deviceName: "POS-01",
            deviceStatus: "ACTIVE",
            auth: testAuth({ unlocked: true, userId: "device-1" }),
            state: {
              connection: "LOCKED",
              posState: "AUTH_REQUIRED",
              reason: "device login required",
            },
            sync: testSyncStatus({ connection: "LOCKED" }),
          }),
    );
    ipc.setHandler("login", (args) => {
      loggedIn = true;
      expect(args).toEqual({ username: "device", password: "secret" });
      return {
        userId: "device-1",
        deviceStatus: "ACTIVE",
        tokensIssued: true,
        accessExpiresAt: null,
        refreshExpiresAt: null,
        offlineExpiresAt: null,
        graceUntil: null,
      };
    });
    ipc.setHandler("products", () => []);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("pos_users", () => [testUser()]);

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));

    setInput(inputByLabel(root, "Username perangkat")!, "device");
    setInput(inputByLabel(root, "Kata sandi perangkat")!, "secret");
    click(findButton(root, "Masuk")!);

    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    expect(ipc.calls.some((call) => call.command === "login")).toBe(true);
  });

  it("shows login errors and keeps the hard-lock screen", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "HARD_LOCK",
          reason: "offline authorization expired",
        },
        sync: testSyncStatus({ connection: "LOCKED" }),
      }),
    );
    ipc.setHandler("login", () => {
      throw new IpcError("AUTH_INVALID", "Kata sandi perangkat salah", false);
    });

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));
    setInput(inputByLabel(root, "Username perangkat")!, "device");
    setInput(inputByLabel(root, "Kata sandi perangkat")!, "wrong");
    click(findButton(root, "Masuk")!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain("Kata sandi perangkat salah"),
    );
    expect(store.state.screen()).toBe("HARD_LOCK");
    expect(store.state.errorCode()).toBe("AUTH_INVALID");
  });

  it("renders a support-only blocked state without PIN or activation controls", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      testBootstrap({
        deviceName: "POS-01",
        deviceStatus: "ACTIVE",
        auth: testAuth({ unlocked: true, userId: "device-1" }),
        state: {
          connection: "LOCKED",
          posState: "BLOCKED",
          reason: "unlock attempts exhausted",
        },
        sync: testSyncStatus({ connection: "LOCKED" }),
        supportPhone: "+62 812 0000 0000",
        supportQr: "https://support.example.test/qr",
      }),
    );

    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("HARD_LOCK"));

    expect(root.textContent).toContain("unlock attempts exhausted");
    expect(root.textContent).toContain("+62 812 0000 0000");
    expect(root.textContent).toContain("https://support.example.test/qr");
    expect(inputByLabel(root, "Username perangkat")).toBeNull();
    expect(root.querySelector("[data-pin-digit]")).toBeNull();
    expect(root.textContent).not.toContain("Lanjutkan ke PIN");
    expect(root.innerHTML).not.toContain("mailto:");
  });
});

describe("PIN change", () => {
  async function settingsStore(changePin?: FakeIpcHandler) {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    ipc.setHandler("local_settings", () => testSettings());
    if (changePin) ipc.setHandler("change_pin", changePin);
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));
    return { ipc, root, store };
  }

  it("validates PIN length and confirmation before calling change_pin", async () => {
    const { ipc, root } = await settingsStore();
    setInput(inputByLabel(root, "PIN saat ini")!, "123");
    setInput(inputByLabel(root, "PIN baru")!, "1234");
    setInput(inputByLabel(root, "Konfirmasi PIN baru")!, "1234");
    click(findButton(root, "Ubah PIN")!);
    expect(root.textContent).toContain("4–6 digit");

    setInput(inputByLabel(root, "PIN saat ini")!, "1234");
    setInput(inputByLabel(root, "PIN baru")!, "1234");
    setInput(inputByLabel(root, "Konfirmasi PIN baru")!, "5678");
    click(findButton(root, "Ubah PIN")!);
    expect(root.textContent).toContain("tidak cocok");
    expect(ipc.calls.some((call) => call.command === "change_pin")).toBe(false);
  });

  it("calls change_pin and reports success", async () => {
    const { ipc, root, store } = await settingsStore();
    setInput(inputByLabel(root, "PIN saat ini")!, "1234");
    setInput(inputByLabel(root, "PIN baru")!, "123456");
    setInput(inputByLabel(root, "Konfirmasi PIN baru")!, "123456");
    click(findButton(root, "Ubah PIN")!);

    await vi.waitFor(() =>
      expect(
        ipc.calls.find((call) => call.command === "change_pin")?.args,
      ).toEqual({ oldPin: "1234", newPin: "123456" }),
    );
    await vi.waitFor(() =>
      expect(root.textContent).toContain("PIN berhasil diubah"),
    );
    expect(store.state.error()).toBeNull();
  });

  it("shows the typed change_pin error", async () => {
    const { root, store } = await settingsStore(() => {
      throw new IpcError("PIN_INVALID", "PIN lama salah", false);
    });
    setInput(inputByLabel(root, "PIN saat ini")!, "9999");
    setInput(inputByLabel(root, "PIN baru")!, "1234");
    setInput(inputByLabel(root, "Konfirmasi PIN baru")!, "1234");
    click(findButton(root, "Ubah PIN")!);

    await vi.waitFor(() =>
      expect(root.textContent).toContain("PIN lama salah"),
    );
    expect(store.state.errorCode()).toBe("PIN_INVALID");
  });

  it("shows device, support, and SQLCipher information without demo or keychain copy", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () =>
      unlockedBootstrap({
        supportPhone: "+62 812 0000 0000",
        supportQr: "https://support.example.test/qr",
      }),
    );
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const { root, store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));
    store.actions.go("SETTINGS");
    await vi.waitFor(() => expect(root.textContent).toContain("Pengaturan"));

    expect(root.textContent).toContain("SQLCipher");
    expect(root.textContent).toContain("+62 812 0000 0000");
    expect(root.textContent).toContain("https://support.example.test/qr");
    expect(root.textContent).not.toContain("keychain");
    expect(root.textContent).not.toContain("mailto:");
    expect(root.innerHTML).not.toContain("mailto:");
    expect(root.textContent).not.toContain("Hanya untuk demo");
    expect(root.textContent).not.toContain("4321");
  });
});

describe("store secrets", () => {
  it("does not expose token, password, or PIN values in state", async () => {
    const ipc = createFakeIpc();
    ipc.setHandler("bootstrap", () => unlockedBootstrap());
    ipc.setHandler("products", () => [testProduct()]);
    ipc.setHandler("customers", () => []);
    const { store } = mount(ipc);
    await vi.waitFor(() => expect(store.state.screen()).toBe("SELL"));

    const keys = Object.keys(store.state);
    for (const forbidden of [
      "accessToken",
      "refreshToken",
      "offlineToken",
      "password",
      "pin",
    ]) {
      expect(keys).not.toContain(forbidden);
    }
  });
});
