// @vitest-environment happy-dom
import { ToastProvider } from "@tokojojo/ui";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PartialSaveError } from "../../data/mutations";
import type { Product } from "../../data/types";

const mocks = vi.hoisted(() => ({
  listProducts: vi.fn(async () => []),
  saveProduct: vi.fn(),
}));

vi.mock("../../data/repository", () => ({
  repository: {
    listProducts: mocks.listProducts,
    saveProduct: mocks.saveProduct,
  },
}));

import { ProductFormModal } from "./ProductFormModal";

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

describe("product create retry", () => {
  it("retains the created product id when set-active fails", async () => {
    mocks.saveProduct
      .mockRejectedValueOnce(
        new PartialSaveError("prd-new", new Error("active failed")),
      )
      .mockResolvedValueOnce({
        id: "prd-new",
        name: "Beras Baru",
      } as Product);

    const root = document.createElement("div");
    document.body.append(root);
    const onSaved = vi.fn();
    const onClose = vi.fn();
    dispose = render(
      () => (
        <ToastProvider>
          <ProductFormModal
            product={null}
            categories={["Sembako"]}
            canEdit
            canViewCost
            onClose={onClose}
            onSaved={onSaved}
          />
        </ToastProvider>
      ),
      root,
    );
    await wait(20);

    setField("Nama produk", "Beras Baru");
    setField("SKU", "SKU-BARU");
    setField("Barcode utama", "8999000001");
    setField("Harga jual dasar", "15000");

    const saveButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Simpan perubahan",
    );
    expect(saveButton).toBeDefined();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveProduct).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    click(saveButton!);
    await wait(60);
    expect(mocks.saveProduct).toHaveBeenCalledTimes(2);
    expect(mocks.saveProduct.mock.calls[1]?.[0]).toMatchObject({
      id: "prd-new",
    });
  });
});
