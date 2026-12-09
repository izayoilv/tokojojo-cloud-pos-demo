import { describe, expect, it } from "vitest";

import type { Product } from "../../data/types";
import { matchesLocationFilter } from "./productFilters";

const product = (overrides: Partial<Product> = {}): Product => ({
  id: "PRD-001",
  sku: "SKU-001",
  barcode: "899000000001",
  name: "Beras",
  category: "Sembako",
  brand: "TokoJojo",
  unit: "Pcs",
  cost: 1000,
  price: 1500,
  warehouseStock: 10,
  storeStock: 5,
  minStock: 2,
  minStoreStock: 1,
  color: "#000000",
  active: true,
  ...overrides,
});

describe("matchesLocationFilter", () => {
  it("keeps every product for SEMUA", () => {
    expect(
      matchesLocationFilter(
        product({ warehouseStock: 0, storeStock: 0 }),
        "SEMUA",
      ),
    ).toBe(true);
  });

  it("only matches positive stock at the selected location", () => {
    expect(
      matchesLocationFilter(product({ warehouseStock: 0.001 }), "GUDANG"),
    ).toBe(true);
    expect(
      matchesLocationFilter(product({ warehouseStock: 0 }), "GUDANG"),
    ).toBe(false);
    expect(matchesLocationFilter(product({ storeStock: 0.001 }), "TOKO")).toBe(
      true,
    );
    expect(matchesLocationFilter(product({ storeStock: 0 }), "TOKO")).toBe(
      false,
    );
  });
});
