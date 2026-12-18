import { describe, expect, it } from "vitest";

import type { Product } from "../../data/types";
import { validateProductInput } from "./productValidation";

const existing = (overrides: Partial<Product> = {}): Product => ({
  id: "PRD-001",
  sku: "SMB-BRS-001",
  barcode: "8992761110012",
  name: "Beras",
  category: "Sembako",
  brand: "TokoJojo",
  unit: "Kilogram",
  cost: 12840,
  price: 15500,
  warehouseStock: 10,
  storeStock: 2,
  minStock: 3,
  minStoreStock: 1,
  color: "#000000",
  active: true,
  units: [
    {
      id: "PU-001",
      name: "Kilogram",
      conversionQty: 1,
      sellingPrice: 15500,
      barcode: "8992761110012",
    },
    {
      id: "PU-002",
      name: "Karung",
      conversionQty: 5,
      sellingPrice: 73500,
      barcode: "777000000001",
    },
  ],
  ...overrides,
});

const draft = (overrides: Partial<Product> = {}): Product => ({
  ...existing(),
  id: "",
  ...overrides,
});

describe("validateProductInput", () => {
  it("accepts a valid product and a null cost", () => {
    expect(
      validateProductInput(
        { ...existing({ cost: null }) },
        [existing()],
        "PRD-001",
      ),
    ).toEqual({});
  });

  it("rejects a blank category", () => {
    expect(
      validateProductInput(draft({ category: "   " }), [existing()]),
    ).toMatchObject({
      category: "Kategori produk wajib dipilih.",
    });
  });

  it("rejects duplicate SKU and barcode case-insensitively", () => {
    expect(
      validateProductInput(draft({ sku: "smb-brs-001" }), [existing()]).sku,
    ).toContain("sudah digunakan");
    expect(
      validateProductInput(draft({ barcode: "8992761110012" }), [existing()])
        .barcode,
    ).toContain("sudah digunakan");
  });

  it("requires exactly one base unit with unique barcodes", () => {
    const noBase = draft({
      units: [
        {
          id: "PU-001",
          name: "Karung",
          conversionQty: 5,
          sellingPrice: 73500,
          barcode: "777000000001",
        },
      ],
    });
    expect(validateProductInput(noBase, [existing()]).units).toContain(
      "tepat satu",
    );

    const duplicateBarcode = draft({
      units: [
        {
          id: "PU-001",
          name: "Kilogram",
          conversionQty: 1,
          sellingPrice: 15500,
          barcode: "888000000001",
        },
        {
          id: "PU-002",
          name: "Karung",
          conversionQty: 5,
          sellingPrice: 73500,
          barcode: "888000000001",
        },
      ],
    });
    expect(
      validateProductInput(duplicateBarcode, [existing()]).units,
    ).toContain("duplikat");
  });

  it("rejects duplicate unit ids and a barcode used by another unit", () => {
    const duplicateId = draft({
      barcode: "999000000001",
      units: [
        {
          id: "PU-DUP",
          name: "Kilogram",
          conversionQty: 1,
          sellingPrice: 15500,
          barcode: "999000000002",
        },
        {
          id: "PU-DUP",
          name: "Karung",
          conversionQty: 5,
          sellingPrice: 73500,
          barcode: "999000000003",
        },
      ],
    });
    expect(validateProductInput(duplicateId, [existing()]).units).toContain(
      "ID satuan",
    );

    const crossBarcode = draft({ barcode: "777000000001" });
    expect(validateProductInput(crossBarcode, [existing()]).barcode).toContain(
      "Barcode",
    );

    const crossId = draft({
      barcode: "999000000004",
      units: [
        {
          id: "PU-001",
          name: "Kilogram",
          conversionQty: 1,
          sellingPrice: 15500,
          barcode: "999000000004",
        },
      ],
    });
    expect(validateProductInput(crossId, [existing()]).units).toContain(
      "ID satuan",
    );
  });

  it("rejects invalid money, conversion, and thresholds", () => {
    const result = validateProductInput(
      draft({
        price: Number.NaN,
        cost: -1,
        minStock: -2,
        units: [
          {
            id: "PU-001",
            name: "Pcs",
            conversionQty: Number.NaN,
            sellingPrice: -1,
            barcode: "777000000001",
          },
        ],
      }),
      [existing()],
    );

    expect(result.price).toBeDefined();
    expect(result.cost).toBeDefined();
    expect(result.minStock).toBeDefined();
    expect(result.units).toBeDefined();
  });
});
