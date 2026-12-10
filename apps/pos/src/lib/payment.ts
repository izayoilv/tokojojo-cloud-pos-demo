import type { PaymentMode } from "../data/types";

export const paymentMethodLabels: Record<PaymentMode, string> = {
  CASH: "Tunai",
  QRIS: "QRIS",
  DEBIT: "Debit",
  TRANSFER: "Transfer",
  CAMPURAN: "Campuran",
  HUTANG: "Hutang",
};

export const paymentMethodHints: Record<PaymentMode, string> = {
  CASH: "Uang fisik",
  QRIS: "Pindai",
  DEBIT: "Kartu EDC",
  TRANSFER: "Transfer bank",
  CAMPURAN: "Tunai + non-tunai",
  HUTANG: "Pelanggan",
};

export const paymentReferenceLabels: Record<PaymentMode, string> = {
  CASH: "Uang diterima",
  QRIS: "ID transaksi QRIS",
  DEBIT: "Nomor referensi EDC",
  TRANSFER: "ID transfer bank",
  CAMPURAN: "Referensi pembayaran campuran",
  HUTANG: "Nama pelanggan",
};

export function paymentMethodLabel(method: PaymentMode | null): string {
  return method ? paymentMethodLabels[method] : "—";
}
