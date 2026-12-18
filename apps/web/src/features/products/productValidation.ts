import type { Product } from "../../data/types";
import { isBaseUnit } from "../../lib/calc";
import {
  moneyCompare,
  moneyToScaled,
  quantityCompare,
  quantityToScaled,
} from "../../lib/decimal";

export type ProductInput = Omit<Product, "id"> & { id?: string };

const normalized = (value: string) => value.trim().toLowerCase();

export function validateProductInput(
  input: ProductInput,
  existing: Product[],
  currentId?: string,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const others = existing.filter((product) => product.id !== currentId);
  const sku = normalized(input.sku);
  const barcode = normalized(input.barcode);

  if (!input.name.trim()) errors.name = "Nama produk wajib diisi.";
  if (!sku) {
    errors.sku = "SKU wajib diisi.";
  } else if (others.some((product) => normalized(product.sku) === sku)) {
    errors.sku = "SKU sudah digunakan produk lain.";
  }

  if (!barcode) {
    errors.barcode = "Barcode wajib diisi.";
  } else if (
    others.some(
      (product) =>
        normalized(product.barcode) === barcode ||
        (product.units ?? []).some(
          (unit) => normalized(unit.barcode) === barcode,
        ),
    )
  ) {
    errors.barcode = "Barcode sudah digunakan produk atau satuan lain.";
  }

  if (
    !Number.isInteger(input.price) ||
    moneyToScaled(String(input.price)) % 100n !== 0n ||
    moneyCompare(input.price, 0) <= 0
  ) {
    errors.price = "Harga jual harus bilangan bulat lebih dari nol.";
  }

  if (
    input.cost !== null &&
    (!Number.isInteger(input.cost) ||
      moneyToScaled(String(input.cost)) % 100n !== 0n ||
      moneyCompare(input.cost, 0) < 0)
  ) {
    errors.cost = "HPP harus bilangan bulat nol atau lebih.";
  }

  const minStock = input.minStock;
  if (
    minStock === null ||
    !Number.isInteger(minStock) ||
    quantityToScaled(String(minStock)) % 1000n !== 0n ||
    quantityCompare(minStock, 0) < 0
  ) {
    errors.minStock = "Stok minimum gudang harus nol atau lebih.";
  }

  const minStoreStock = input.minStoreStock;
  if (
    minStoreStock === null ||
    !Number.isInteger(minStoreStock) ||
    quantityToScaled(String(minStoreStock)) % 1000n !== 0n ||
    quantityCompare(minStoreStock, 0) < 0
  ) {
    errors.minStoreStock = "Stok minimum toko harus nol atau lebih.";
  }

  const units = input.units ?? [];
  if (!input.category.trim()) {
    errors.category = "Kategori produk wajib dipilih.";
  }
  if (units.length === 0) {
    errors.units = "Tambahkan minimal satu satuan.";
  } else {
    const baseUnits = units.filter(isBaseUnit);
    if (baseUnits.length !== 1) {
      errors.units = "Harus ada tepat satu satuan dengan konversi 1.";
    }

    if (!errors.units) {
      const names = new Set<string>();
      const unitIds = new Set<string>();
      const unitBarcodes = new Set<string>();
      const otherUnitIds = new Set(
        others.flatMap((product) =>
          (product.units ?? []).map((unit) => unit.id),
        ),
      );

      for (const unit of units) {
        const name = normalized(unit.name);
        const unitBarcode = normalized(unit.barcode);

        if (!unit.id.trim()) {
          errors.units = "ID satuan wajib diisi.";
          break;
        }
        if (unitIds.has(unit.id) || otherUnitIds.has(unit.id)) {
          errors.units = "ID satuan tidak boleh duplikat.";
          break;
        }
        unitIds.add(unit.id);

        if (!name) {
          errors.units = "Nama satuan wajib diisi.";
          break;
        }
        if (names.has(name)) {
          errors.units = "Nama satuan tidak boleh duplikat.";
          break;
        }
        names.add(name);

        if (
          !Number.isInteger(unit.conversionQty) ||
          quantityToScaled(String(unit.conversionQty)) % 1000n !== 0n ||
          quantityCompare(unit.conversionQty, 1) < 0
        ) {
          errors.units = "Konversi satuan harus bilangan bulat minimal 1.";
          break;
        }

        if (
          !Number.isInteger(unit.sellingPrice) ||
          moneyToScaled(String(unit.sellingPrice)) % 100n !== 0n ||
          moneyCompare(unit.sellingPrice, 0) < 0
        ) {
          errors.units = "Harga satuan harus bilangan bulat nol atau lebih.";
          break;
        }

        if (!unitBarcode) {
          errors.units = "Barcode satuan wajib diisi.";
          break;
        }
        if (unitBarcodes.has(unitBarcode)) {
          errors.units = "Barcode satuan tidak boleh duplikat.";
          break;
        }
        unitBarcodes.add(unitBarcode);

        const usedElsewhere = others.some(
          (product) =>
            normalized(product.barcode) === unitBarcode ||
            (product.units ?? []).some(
              (candidate) => normalized(candidate.barcode) === unitBarcode,
            ),
        );
        if (usedElsewhere) {
          errors.units = `Barcode satuan ${unit.barcode} sudah digunakan.`;
          break;
        }
      }
    }
  }

  return errors;
}
