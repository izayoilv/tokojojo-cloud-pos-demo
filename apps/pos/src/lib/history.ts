import type { PaymentMode, PosSale, SaleStatus } from "../data/types";

export type SaleMethodFilter = PaymentMode | "ALL";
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

export function saleMethod(sale: PosSale): PaymentMode {
  if (sale.settlement === "DEBT") return "HUTANG";
  if (sale.payments.length === 0) return "HUTANG";

  const methods = new Set(sale.payments.map((payment) => payment.method));
  if (methods.size > 1 || sale.settlement === "MIXED") return "CAMPURAN";
  return sale.payments[0]?.method ?? "CASH";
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

const statusLabels: Record<SaleStatus, string> = {
  COMPLETED: "Selesai",
  VOIDED: "Void",
};

const statusTones: Record<SaleStatus, "success" | "warning" | "danger"> = {
  COMPLETED: "success",
  VOIDED: "danger",
};

export function saleStatusLabel(status: SaleStatus): string {
  return statusLabels[status];
}

export function saleStatusText(sale: PosSale): string {
  return saleStatusLabel(sale.status);
}

export function saleStatusTone(
  status: SaleStatus,
): "success" | "warning" | "danger" {
  return statusTones[status];
}

import type { SaleSettlement, SaleSource, SyncState } from "../data/types";

const syncStateLabels: Record<SyncState, string> = {
  PENDING: "Menunggu",
  SYNCED: "Sinkron",
  QUARANTINED: "Karantina",
};

const sourceLabels: Record<SaleSource, string> = {
  ONLINE: "Online",
  OFFLINE: "Offline",
  GRACE: "Grace",
};

const settlementLabels: Record<SaleSettlement, string> = {
  CASH: "Tunai",
  QRIS: "QRIS",
  DEBIT: "Debit",
  TRANSFER: "Transfer",
  DEBT: "Hutang",
  MIXED: "Campuran",
};

export const syncStateLabel = (state: SyncState): string =>
  syncStateLabels[state];

export const sourceLabel = (source: SaleSource): string => sourceLabels[source];

export const settlementLabel = (settlement: SaleSettlement): string =>
  settlementLabels[settlement];
