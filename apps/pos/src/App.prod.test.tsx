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
    const { root, store } = mount();

    expect(findButton(root, "Aktifkan perangkat")).toBeUndefined();
    expect(findButton(root, "Setujui perangkat")).toBeUndefined();
    expect(root.textContent).not.toContain("Kontrol demo");

    store.actions.approveDevice();
    expect(store.state.screen()).toBe("LOCK");
    expect(root.textContent).not.toContain("Ganti pengguna");
    expect(root.textContent).not.toContain("Hanya untuk demo");

    store.actions.unlockPin("4321");
    store.actions.openShift(500000);
    store.actions.go("SETTINGS");

    expect(root.textContent).not.toContain("Hanya untuk demo");
    expect(root.textContent).not.toContain("sesi demo");
  });
});
