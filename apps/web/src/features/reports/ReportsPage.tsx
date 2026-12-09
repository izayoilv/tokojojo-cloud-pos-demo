import { createQuery } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  PanelBody,
  PanelHeader,
  SegmentedControl,
  Table,
  TableSkeleton,
  TableWrap,
  Td,
  Th,
  useToast,
} from "@tokojojo/ui";
import { Download, FileText, Printer } from "lucide-solid";
import { createMemo, createSignal, For, Show } from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import { AppError } from "../../data/graphql/errors";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { SalesReportGroup } from "../../data/types";
import type { DateRange } from "../../lib/calc";
import { moneyAdd, moneySubtract, quantityAdd } from "../../lib/decimal";
import {
  formatDate,
  formatOptionalText,
  formatPercent,
  formatRupiah,
} from "../../lib/format";
import { reportRangeBounds } from "../../lib/reportRange";
import { ForbiddenPage } from "../errors/ErrorPages";
import { downloadCsv } from "../products/productCsv";
import {
  buildPrintHtml,
  buildReportCsv,
  escapeHtml,
  printReport,
  type ReportMeta,
} from "./reportCsv";
import {
  type ReportCategory,
  type ReportDefinition,
  reportDefinitions,
} from "./reportDefinitions";

type PreviewTable = {
  header: string[];
  rows: Array<Array<string | number>>;
};

const reportGroup = (definition: ReportDefinition): SalesReportGroup =>
  definition.kind === "PRODUCTS"
    ? "PRODUCT"
    : definition.kind === "CASHIER"
      ? "CASHIER"
      : "DAY";

const usesSalesReport = (definition: ReportDefinition) =>
  ["SALES", "PRODUCTS", "CASHIER", "PROFIT"].includes(definition.kind);

const isForbidden = (error: unknown) =>
  error instanceof AppError && error.code === "FORBIDDEN";

export function ReportsPage() {
  const auth = useAuth();
  const toast = useToast();
  const [category, setCategory] = createSignal<ReportCategory>("PENJUALAN");
  const [range, setRange] = createSignal<DateRange>("MONTH");
  const [selectedTitle, setSelectedTitle] = createSignal(
    reportDefinitions[0]!.title,
  );

  const reports = createMemo(() =>
    reportDefinitions.filter((report) => report.category === category()),
  );
  const selected = createMemo<ReportDefinition>(
    () =>
      reports().find((report) => report.title === selectedTitle()) ??
      reports()[0]!,
  );
  const reportRange = () => (selected().usesRange ? range() : "ALL");
  const groupBy = () => reportGroup(selected());
  const canReports = () => can(auth.user()?.role, "reports:read");

  const settingsQuery = createQuery(() => ({
    queryKey: queryKeys.settings(auth.user()?.id),
    queryFn: () => repository.getSettings(),
    enabled: canReports() && can(auth.user()?.role, "settings:read"),
  }));
  const salesReportQuery = createQuery(() => ({
    queryKey: queryKeys.salesReport(auth.user()?.id, groupBy(), reportRange()),
    queryFn: () => repository.getSalesReport(groupBy(), reportRange()),
    enabled: canReports() && usesSalesReport(selected()),
  }));
  const inventoryReportQuery = createQuery(() => ({
    queryKey: queryKeys.inventoryReport(auth.user()?.id, reportRange()),
    queryFn: () => repository.getInventoryReport(reportRange()),
    enabled: canReports() && selected().kind === "STOCK",
  }));
  const financeReportQuery = createQuery(() => ({
    queryKey: queryKeys.financeReport(auth.user()?.id, reportRange()),
    queryFn: () => repository.getFinanceReport(reportRange()),
    enabled: canReports() && selected().kind === "CASHFLOW",
  }));
  const payablesQuery = createQuery(() => ({
    queryKey: queryKeys.payables(auth.user()?.id),
    queryFn: () => repository.listPayables(),
    enabled: canReports() && selected().kind === "PAYABLES",
  }));
  const movementsQuery = createQuery(() => ({
    queryKey: queryKeys.movements(auth.user()?.id),
    queryFn: () => repository.listMovements(),
    enabled: canReports() && selected().kind === "MOVEMENT",
  }));

  const activeError = () => {
    switch (selected().kind) {
      case "SALES":
      case "PRODUCTS":
      case "CASHIER":
      case "PROFIT":
        return salesReportQuery.error;
      case "STOCK":
        return inventoryReportQuery.error;
      case "CASHFLOW":
        return financeReportQuery.error;
      case "PAYABLES":
        return payablesQuery.error;
      case "MOVEMENT":
        return movementsQuery.error;
    }
  };

  const loading = () => {
    if (settingsQuery.isPending) return true;
    switch (selected().kind) {
      case "SALES":
      case "PRODUCTS":
      case "CASHIER":
      case "PROFIT":
        return salesReportQuery.isPending;
      case "STOCK":
        return inventoryReportQuery.isPending;
      case "CASHFLOW":
        return financeReportQuery.isPending;
      case "PAYABLES":
        return payablesQuery.isPending;
      case "MOVEMENT":
        return movementsQuery.isPending;
    }
  };

  const failed = () => {
    if (settingsQuery.isError) return true;
    switch (selected().kind) {
      case "SALES":
      case "PRODUCTS":
      case "CASHIER":
      case "PROFIT":
        return salesReportQuery.isError;
      case "STOCK":
        return inventoryReportQuery.isError;
      case "CASHFLOW":
        return financeReportQuery.isError;
      case "PAYABLES":
        return payablesQuery.isError;
      case "MOVEMENT":
        return movementsQuery.isError;
    }
  };

  const movementInRange = createMemo(() => {
    const movements = movementsQuery.data ?? [];
    const bounds = reportRangeBounds(reportRange());

    if (!bounds) return movements;

    const from = Date.parse(bounds.from);
    const to = Date.parse(bounds.to);
    return movements.filter((movement) => {
      const time = Date.parse(movement.time);
      return Number.isFinite(time) && time >= from && time <= to;
    });
  });

  const stockRows = createMemo(() => {
    const groups = new Map<
      string,
      {
        name: string;
        sku: string;
        warehouse: number;
        store: number;
        value: number;
      }
    >();

    for (const row of inventoryReportQuery.data?.rows ?? []) {
      const group = groups.get(row.productId) ?? {
        name: row.productName,
        sku: row.sku,
        warehouse: 0,
        store: 0,
        value: 0,
      };
      if (row.location === "WH-BACK") {
        group.warehouse = quantityAdd(group.warehouse, row.closingQty);
      } else {
        group.store = quantityAdd(group.store, row.closingQty);
      }
      group.value = moneyAdd(group.value, row.value);
      groups.set(row.productId, group);
    }

    return [...groups.values()];
  });

  const preview = createMemo<PreviewTable>(() => {
    const report = selected();

    if (report.kind === "SALES") {
      return {
        header: ["Tanggal", "Transaksi", "Omzet", "HPP", "Laba"],
        rows: (salesReportQuery.data?.rows ?? []).map((row) => [
          row.groupLabel,
          row.saleCount,
          formatRupiah(row.sales),
          formatRupiah(row.cogs),
          formatRupiah(row.grossProfit),
        ]),
      };
    }

    if (report.kind === "PRODUCTS") {
      return {
        header: ["Produk", "Terjual", "Omzet", "Laba"],
        rows: (salesReportQuery.data?.rows ?? []).map((row) => [
          row.groupLabel,
          row.qtyBase,
          formatRupiah(row.sales),
          formatRupiah(row.grossProfit),
        ]),
      };
    }

    if (report.kind === "CASHIER") {
      return {
        header: ["Kasir", "Transaksi", "Omzet", "Laba"],
        rows: (salesReportQuery.data?.rows ?? []).map((row) => [
          row.groupLabel,
          row.saleCount,
          formatRupiah(row.sales),
          formatRupiah(row.grossProfit),
        ]),
      };
    }

    if (report.kind === "STOCK") {
      const rows: Array<Array<string | number>> = stockRows().map((row) => [
        row.name,
        row.sku,
        row.warehouse,
        row.store,
        quantityAdd(row.warehouse, row.store),
        formatRupiah(row.value),
      ]);
      const totalValue = inventoryReportQuery.data?.totalValue;
      if (totalValue !== undefined) {
        rows.push(["Total", "", "", "", "", formatRupiah(totalValue)]);
      }
      return {
        header: ["Produk", "SKU", "Gudang", "Toko", "Total", "Nilai HPP"],
        rows,
      };
    }

    if (report.kind === "PAYABLES") {
      return {
        header: ["Supplier", "Faktur", "Jatuh tempo", "Total", "Sisa"],
        rows: (payablesQuery.data ?? []).map((payable) => [
          payable.supplierName,
          payable.invoice,
          formatDate(payable.due),
          formatRupiah(payable.total),
          formatRupiah(
            payable.outstanding ?? moneySubtract(payable.total, payable.paid),
          ),
        ]),
      };
    }

    if (report.kind === "MOVEMENT") {
      return {
        header: ["Tanggal", "Produk", "Lokasi", "Tipe", "Qty", "Referensi"],
        rows: movementInRange().map((movement) => [
          formatDate(movement.time),
          movement.productName,
          movement.location,
          movement.type,
          movement.quantity,
          formatOptionalText(movement.reference),
        ]),
      };
    }

    if (report.kind === "CASHFLOW") {
      return {
        header: ["Kategori", "Tipe", "Jumlah", "Nominal"],
        rows: (financeReportQuery.data?.byCategory ?? []).map((row) => [
          row.category,
          row.type,
          row.count,
          formatRupiah(row.amount),
        ]),
      };
    }

    if (report.kind === "PROFIT") {
      const reportData = salesReportQuery.data;
      if (!reportData) return { header: ["Komponen", "Nilai"], rows: [] };
      return {
        header: ["Komponen", "Nilai"],
        rows: [
          ["Penjualan Bersih", formatRupiah(reportData.salesTotal)],
          ["HPP", formatRupiah(reportData.cogsTotal)],
          ["Laba Kotor", formatRupiah(reportData.grossProfitTotal)],
          [
            "Margin",
            reportData.marginPercent === null
              ? "—"
              : formatPercent(reportData.marginPercent),
          ],
        ],
      };
    }

    return { header: ["Keterangan"], rows: [] };
  });

  const meta = (): ReportMeta => ({
    storeName: settingsQuery.data?.name ?? "TOKO JOJO",
    userName: auth.user()?.name ?? "Pengguna",
    generatedAt: new Date(),
  });

  const exportCsv = () => {
    const table = preview();
    const csv = buildReportCsv(selected().title, meta(), [
      table.header,
      ...table.rows,
    ]);
    downloadCsv(
      `${selected()
        .title.toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, "-")}.csv`,
      csv,
    );
    toast.notify(`Ekspor CSV: ${selected().title}`);
  };

  const print = () => {
    const table = preview();
    const body = `<table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr>${table.header
        .map(
          (heading) =>
            `<th style="text-align:left;padding:6px;border-bottom:1px solid #e4e4e7">${escapeHtml(heading)}</th>`,
        )
        .join("")}</tr></thead>
      <tbody>${table.rows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell) =>
                  `<td style="padding:6px;border-bottom:1px solid #f1f2f4">${escapeHtml(String(cell))}</td>`,
              )
              .join("")}</tr>`,
        )
        .join("")}</tbody>
    </table>`;
    printReport(
      buildPrintHtml({
        ...meta(),
        title: selected().title,
        bodyHtml: body,
      }),
    );
  };

  const retry = () => {
    void settingsQuery.refetch();
    void salesReportQuery.refetch();
    void inventoryReportQuery.refetch();
    void financeReportQuery.refetch();
    void payablesQuery.refetch();
    void movementsQuery.refetch();
  };

  return (
    <>
      <PageHeader
        eyebrow="Laporan penjualan, persediaan, dan keuangan"
        title="Laporan"
        subtitle="Pratinjau, ekspor CSV, dan cetak laporan."
        actions={
          <>
            <Button size="sm" onClick={exportCsv}>
              <Download size={14} /> CSV
            </Button>
            <Button size="sm" variant="primary" onClick={print}>
              <Printer size={14} /> Cetak
            </Button>
          </>
        }
      />

      <Show when={canReports()} fallback={<ForbiddenPage />}>
        <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            value={category()}
            onChange={setCategory}
            items={[
              { value: "PENJUALAN", label: "Penjualan" },
              { value: "PERSEDIAAN", label: "Persediaan" },
              { value: "KEUANGAN", label: "Keuangan" },
            ]}
            label="Kategori laporan"
          />
          <Show
            when={selected().usesRange}
            fallback={
              <span class="text-xs text-ink-muted">
                Rentang tidak berlaku untuk laporan ini.
              </span>
            }
          >
            <SegmentedControl
              value={range()}
              onChange={setRange}
              items={[
                { value: "TODAY", label: "Hari Ini" },
                { value: "7DAYS", label: "7 Hari" },
                { value: "MONTH", label: "Bulan Ini" },
                { value: "ALL", label: "Semua" },
              ]}
              label="Rentang laporan"
            />
          </Show>
        </div>

        <Show
          when={!failed()}
          fallback={
            <Show
              when={isForbidden(activeError())}
              fallback={
                <Panel>
                  <ErrorState
                    message="Laporan tidak dapat dimuat."
                    onRetry={retry}
                  />
                </Panel>
              }
            >
              <ForbiddenPage />
            </Show>
          }
        >
          <div class="grid grid-cols-1 gap-3 xl:grid-cols-[320px_1fr]">
            <div class="space-y-2">
              <For each={reports()}>
                {(report) => (
                  <button
                    type="button"
                    onClick={() => setSelectedTitle(report.title)}
                    class={`w-full cursor-pointer rounded-[8px] border p-3 text-left transition-colors ${
                      selected().title === report.title
                        ? "border-primary bg-primary-soft"
                        : "border-line bg-surface hover:bg-hover"
                    }`}
                  >
                    <div class="flex items-start gap-2">
                      <FileText size={16} class="mt-0.5 text-primary" />
                      <div>
                        <div class="text-sm font-bold text-ink">
                          {report.title}
                        </div>
                        <div class="mt-0.5 text-xs text-ink-muted">
                          {report.description}
                        </div>
                      </div>
                    </div>
                  </button>
                )}
              </For>
            </div>

            <Panel>
              <PanelHeader
                title={selected().title}
                description={selected().description}
                actions={
                  <Badge tone="info">{preview().rows.length} baris</Badge>
                }
              />
              <PanelBody>
                <Show
                  when={!loading()}
                  fallback={<TableSkeleton rows={8} cols={5} />}
                >
                  <Show
                    when={preview().rows.length > 0}
                    fallback={
                      <EmptyState
                        title="Tidak ada data pada periode ini"
                        description="Ubah rentang atau pilih laporan lain."
                      />
                    }
                  >
                    <TableWrap>
                      <Table>
                        <thead>
                          <tr>
                            <For each={preview().header}>
                              {(heading) => <Th>{heading}</Th>}
                            </For>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={preview().rows}>
                            {(row) => (
                              <tr class="hover:bg-hover">
                                <For each={row}>
                                  {(cell) => <Td>{cell}</Td>}
                                </For>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </Table>
                    </TableWrap>
                  </Show>
                </Show>
              </PanelBody>
            </Panel>
          </div>
        </Show>
      </Show>

      <div id="print-area" />
    </>
  );
}
