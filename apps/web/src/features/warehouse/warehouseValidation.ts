import type { LocationCode, Product } from "../../data/types";
import { productUnits } from "../../lib/calc";
import {
  quantityCompare,
  quantityMultiply,
  quantitySubtract,
} from "../../lib/decimal";

export function validateTransferDraft(draft: {
  from: LocationCode;
  to: LocationCode;
  productId: string;
  unitId: string;
  quantity: number;
  products: Product[];
}): string | null {
  if (!draft.productId) {
    return "Pilih produk terlebih dahulu.";
  }

  if (draft.from === draft.to) {
    return "Lokasi asal dan tujuan harus berbeda.";
  }

  if (!draft.unitId) {
    return "Pilih satuan terlebih dahulu.";
  }

  if (
    !Number.isInteger(draft.quantity) ||
    quantityCompare(draft.quantity, 0) <= 0
  ) {
    return "Jumlah harus berupa angka bulat lebih dari nol.";
  }

  const product = draft.products.find((item) => item.id === draft.productId);

  if (!product) {
    return "Produk tidak ditemukan.";
  }

  const unit = productUnits(product).find((item) => item.id === draft.unitId);
  if (!unit) {
    return "Satuan tidak ditemukan.";
  }

  const available =
    draft.from === "WH-BACK" ? product.warehouseStock : product.storeStock;

  if (
    quantityCompare(
      quantityMultiply(draft.quantity, unit.conversionQty),
      available,
    ) > 0
  ) {
    return draft.from === "WH-BACK"
      ? "Stok gudang tidak cukup."
      : "Stok toko tidak cukup.";
  }

  return null;
}

export function validateOpnameDraft(draft: {
  location: LocationCode;
  items: Array<{ productId: string; physicalQty: number }>;
}): string | null {
  if (draft.items.length === 0) {
    return "Tambahkan minimal satu produk.";
  }

  if (draft.items.some((item) => !item.productId)) {
    return "Pilih produk untuk setiap baris.";
  }

  if (
    new Set(draft.items.map((item) => item.productId)).size !==
    draft.items.length
  ) {
    return "Produk tidak boleh duplikat.";
  }

  if (
    draft.items.some(
      (item) =>
        !Number.isInteger(item.physicalQty) ||
        quantityCompare(item.physicalQty, 0) < 0,
    )
  ) {
    return "Jumlah fisik harus angka bulat nol atau lebih.";
  }

  return null;
}

export function opnameDifference(
  physicalQty: number,
  systemQty: number,
): number {
  return quantitySubtract(physicalQty, systemQty);
}

export function opnameDifferenceSign(
  physicalQty: number,
  systemQty: number,
): -1 | 0 | 1 {
  return quantityCompare(physicalQty, systemQty);
}
