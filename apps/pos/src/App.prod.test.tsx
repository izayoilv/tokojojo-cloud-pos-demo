// @vitest-environment happy-dom
import { PreferencesProvider, ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import App from "./App";
import { demo } from "./app/demo";
import { PosProvider } from "./app/PosProvider";
import { createPosStore } from "./app/store";

const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(label),
  );

let dispose: (() => void) | undefined;
let originalDemoBuild = demo.build;

function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  const store = createPosStore();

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

beforeEach(() => {
  originalDemoBuild = demo.build;
  demo.build = false;
});

afterEach(() => {
  demo.build = originalDemoBuild;
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  window.localStorage.clear();
});

describe("production demo boundary", () => {
  it("hides demo controls and credentials", () => {
    const { root } = mount();

    expect(findButton(root, "Aktifkan perangkat")).toBeUndefined();
    expect(findButton(root, "Setujui perangkat")).toBeUndefined();
    expect(root.textContent).not.toContain("Kontrol demo");
    expect(root.textContent).not.toContain("Ganti pengguna");
    expect(root.textContent).not.toContain("Hanya untuk demo");
  });

  it("does not accept the demo PIN or password in production", () => {
    const { root, store } = mount();

    expect(store.state.screen()).toBe("LOCK");
    expect(root.textContent).toContain("Build produksi belum memiliki login");
    expect(root.textContent).not.toContain("4321");
    expect(root.textContent).not.toContain("tokojojo");
    expect(findButton(root, "Masuk dengan kata sandi")).toBeUndefined();
    expect(
      root.querySelector<HTMLButtonElement>('[data-pin-digit="4"]')?.disabled,
    ).toBe(true);

    store.actions.unlockPin("4321");
    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.session()).toBeNull();
    expect(store.state.pinError()).toContain("#8");

    store.actions.unlockWithPassword("tokojojo");
    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.session()).toBeNull();
    expect(store.state.pinError()).toContain("#8");

    store.actions.go("SETTINGS");
    expect(store.state.screen()).toBe("SETTINGS");
    expect(findButton(root, "Ubah PIN")).toBeUndefined();
  });
});
