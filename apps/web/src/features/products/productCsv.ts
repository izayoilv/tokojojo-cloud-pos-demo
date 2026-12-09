import type { Product } from "../../data/types";
import { baseUnit, baseUnitCost, baseUnitPrice } from "../../lib/calc";
import { escapeCsvCell } from "../../lib/csv";

const baseHeaders = ["Nama", "SKU", "Barcode", "Kategori", "Merek", "Satuan"];

const priceHeaders = ["Harga Jual", "Stok Gudang", "Stok Toko", "Stok Minimum"];

export function productsToCsv(
  products: Product[],
  options: { includeCost?: boolean } = {},
): string {
  const includeCost = options.includeCost ?? true;
  const headers = includeCost
    ? [...baseHeaders, "HPP", ...priceHeaders]
    : [...baseHeaders, ...priceHeaders];

  const rows = products.map((product) => {
    const identity = [
      product.name,
      product.sku,
      baseUnit(product).barcode,
      product.category,
      product.brand,
      baseUnit(product).name,
    ];
    const cost = includeCost ? [baseUnitCost(product) ?? ""] : [];
    const pricing = [
      baseUnitPrice(product),
      product.warehouseStock,
      product.storeStock,
      product.minStock ?? "",
    ];

    return [...identity, ...cost, ...pricing].map(escapeCsvCell).join(",");
  });

  return [headers.join(","), ...rows].join("\r\n");
}

export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([`\uFEFF${content}`], {
    type: "text/csv;charset=utf-8;",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
