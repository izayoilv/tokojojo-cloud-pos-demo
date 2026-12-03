import type { PaymentMethod, PosSale, SaleStatus } from "../data/types";

export type SaleMethodFilter = PaymentMethod | "ALL";
export type SaleStatusFilter = SaleStatus | "ALL";
export type SaleDateRange = { from?: string; to?: string };

const timeValue = (sale: PosSale) => new Date(sale.time).getTime();

export const saleDate = (sale: PosSale) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(sale.time));

export function saleMethod(sale: PosSale): PaymentMethod {
  if (sale.payments.length === 0) return "HUTANG";

  const methods = new Set(sale.payments.map((payment) => payment.method));
  return methods.size > 1 ? "CAMPURAN" : (sale.payments[0]?.method ?? "TUNAI");
}

export function filterSales(
  sales: PosSale[],
  query: string,
  method: SaleMethodFilter,
  status: SaleStatusFilter,
  range: SaleDateRange = {},
): PosSale[] {
  const needle = query.trim().toLowerCase();

  return sales
    .filter((sale) => {
      const matchesQuery =
        !needle ||
        sale.invoice.toLowerCase().includes(needle) ||
        sale.cashier.toLowerCase().includes(needle) ||
        (sale.customer?.toLowerCase().includes(needle) ?? false) ||
        sale.payments.some((payment) =>
          payment.reference?.toLowerCase().includes(needle),
        );
      const matchesMethod = method === "ALL" || saleMethod(sale) === method;
      const matchesStatus = status === "ALL" || sale.status === status;
      const date = saleDate(sale);
      const matchesDate =
        (!range.from || date >= range.from) && (!range.to || date <= range.to);

      return matchesQuery && matchesMethod && matchesStatus && matchesDate;
    })
    .slice()
    .sort((a, b) => timeValue(b) - timeValue(a));
}

export function saleStatusLabel(status: SaleStatus): string {
  switch (status) {
    case "COMPLETED":
      return "Selesai";
    case "PARTIAL_RETURN":
      return "Retur sebagian";
    case "VOIDED":
      return "Void";
  }
}

export const isFullReturn = (sale: PosSale) =>
  sale.status === "PARTIAL_RETURN" && (sale.refundedAmount ?? 0) >= sale.total;

export function saleStatusText(sale: PosSale): string {
  if (isFullReturn(sale)) return "Retur penuh";

  return saleStatusLabel(sale.status);
}

export function saleStatusTone(
  status: SaleStatus,
): "success" | "warning" | "danger" {
  switch (status) {
    case "COMPLETED":
      return "success";
    case "PARTIAL_RETURN":
      return "warning";
    case "VOIDED":
      return "danger";
  }
}
