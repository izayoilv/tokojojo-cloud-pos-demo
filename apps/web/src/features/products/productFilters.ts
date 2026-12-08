import type { Product } from "../../data/types";
import { quantityCompare } from "../../lib/decimal";

export type ProductLocationFilter = "SEMUA" | "GUDANG" | "TOKO";

export function matchesLocationFilter(
  product: Product,
  filter: ProductLocationFilter,
): boolean {
  if (filter === "GUDANG") {
    return quantityCompare(product.warehouseStock, 0) > 0;
  }
  if (filter === "TOKO") {
    return quantityCompare(product.storeStock, 0) > 0;
  }
  return true;
}
