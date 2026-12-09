import type { PurchaseItem } from "../../data/types";
import { moneyCompare, quantityCompare } from "../../lib/decimal";

export type PurchaseDraft = {
  supplierName: string;
  invoice: string;
  due: string;
  items: PurchaseItem[];
};

export function validatePurchaseDraft(draft: PurchaseDraft): string | null {
  if (!draft.supplierName.trim()) {
    return "Supplier wajib dipilih.";
  }

  if (!draft.invoice.trim()) {
    return "Faktur supplier wajib diisi.";
  }

  if (!draft.due) {
    return "Jatuh tempo wajib diisi.";
  }

  if (draft.items.length === 0) {
    return "Tambahkan minimal satu barang.";
  }

  if (
    draft.items.every((item) => item.productId) &&
    new Set(draft.items.map((item) => item.productId)).size !==
      draft.items.length
  ) {
    return "Produk tidak boleh duplikat dalam satu pembelian.";
  }

  for (const item of draft.items) {
    if (item.unitCostText === undefined) continue;

    const text = item.unitCostText.trim();
    if (!text) {
      return "Harga satuan wajib diisi.";
    }
    if (!/^\d+$/.test(text)) {
      return "Harga satuan harus rupiah bulat tanpa desimal.";
    }
  }

  if (
    draft.items.some(
      (item) =>
        !item.productId ||
        !item.productUnitId ||
        !Number.isInteger(item.quantity) ||
        quantityCompare(item.quantity, 0) <= 0 ||
        !Number.isInteger(item.unitCost) ||
        moneyCompare(item.unitCost, 0) <= 0,
    )
  ) {
    return "Lengkapi produk, satuan, jumlah, dan harga.";
  }

  return null;
}
