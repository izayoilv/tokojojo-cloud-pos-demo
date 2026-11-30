import { describe, expect, it } from "vitest";

import type { Product } from "../../data/types";
import { productsToCsv } from "./productCsv";

const product = (overrides: Partial<Product> = {}): Product => ({
  id: "PRD-001",
  sku: "SMB-BRS-001",
  barcode: "8992761110012",
  name: "Beras Setra Ramos Cap Topi Koki 5kg",
  category: "Sembako Utama",
  brand: "Topi Koki",
  unit: "Karung",
  cost: 64200,
  price: 73500,
  warehouseStock: 45,
  storeStock: 12,
  minStock: 25,
  minStoreStock: 10,
  color: "#2563eb",
  ...overrides,
});

describe("productsToCsv", () => {
  it("writes a header row and one row per product", () => {
    const csv = productsToCsv([product()]);
    const [header, row] = csv.split("\r\n");

    expect(header).toBe(
      "Nama,SKU,Barcode,Kategori,Merek,Satuan,HPP,Harga Jual,Stok Gudang,Stok Toko,Stok Minimum",
    );
    expect(row).toBe(
      "Beras Setra Ramos Cap Topi Koki 5kg,SMB-BRS-001,8992761110012,Sembako Utama,Topi Koki,Karung,64200,73500,45,12,25",
    );
  });

  it("omits the HPP column for roles without cost access", () => {
    const csv = productsToCsv([product()], { includeCost: false });
    const [header, row] = csv.split("\r\n");

    expect(header).toBe(
      "Nama,SKU,Barcode,Kategori,Merek,Satuan,Harga Jual,Stok Gudang,Stok Toko,Stok Minimum",
    );
    expect(row).not.toContain("64200");
    expect(row).toContain(",73500,");
  });

  it("exports base-unit price and cost for multi-unit products", () => {
    const csv = productsToCsv([
      product({
        unit: "Karung",
        units: [
          {
            id: "PU-KG",
            name: "Kilogram",
            conversionQty: 1,
            sellingPrice: 15500,
            barcode: "8992761110012",
          },
          {
            id: "PU-KARUNG",
            name: "Karung",
            conversionQty: 5,
            sellingPrice: 73500,
            barcode: "8992761110020",
          },
        ],
      }),
    ]);
    const row = csv.split("\r\n")[1]!;

    expect(row).toContain(",Kilogram,12840,15500,");
  });

  it("renders an empty cost cell when cost is unavailable", () => {
    const csv = productsToCsv([product({ cost: null })]);
    const row = csv.split("\r\n")[1]!;

    expect(row).toContain(",Karung,,73500,");
  });

  it("escapes commas and quotes in text fields", () => {
    const csv = productsToCsv([
      product({ name: 'Beras "Premium", 5kg', category: "Sembako, Utama" }),
    ]);
    const row = csv.split("\r\n")[1];

    expect(row).toContain('"Beras ""Premium"", 5kg"');
    expect(row).toContain('"Sembako, Utama"');
  });

  it("exports the base unit for multi-unit products", () => {
    const csv = productsToCsv([
      product({
        unit: "Karung",
        units: [
          {
            id: "PU-001",
            name: "Karung",
            conversionQty: 5,
            sellingPrice: 73500,
            barcode: "8992761110012",
          },
          {
            id: "PU-002",
            name: "Kilogram",
            conversionQty: 1,
            sellingPrice: 15500,
            barcode: "2001000000112",
          },
        ],
      }),
    ]);
    const row = csv.split("\r\n")[1]!;

    expect(row).toContain(",Kilogram,");
  });

  it("returns just the header for an empty catalogue", () => {
    expect(productsToCsv([]).split("\r\n")).toHaveLength(1);
  });
});
