import { A } from "@solidjs/router";
import { createQuery } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  PageSkeleton,
  Panel,
  PanelBody,
  PanelHeader,
  SegmentedControl,
  Table,
  TableWrap,
  Td,
  Th,
} from "@tokojojo/ui";
import {
  ArrowRight,
  FileBarChart,
  PackagePlus,
  RefreshCw,
  ShoppingCart,
} from "lucide-solid";
import {
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import { dashboardRefetchInterval } from "../../app/polling";
import { dashboardQueryPermissions } from "../../app/screenQueries";
import { SalesChart } from "../../components/charts/SalesChart";
import { StockDonut } from "../../components/charts/StockDonut";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { LocationCode, Sale } from "../../data/types";
import { type DateRange, saleTotals } from "../../lib/calc";
import { moneySubtract, moneySum, percentCompare } from "../../lib/decimal";
import {
  formatCompactRupiah,
  formatDate,
  formatDateTime,
  formatOptionalText,
  formatPercent,
  formatRupiah,
} from "../../lib/format";

const ranges: Array<{ value: DateRange; label: string }> = [
  { value: "TODAY", label: "Hari Ini" },
  { value: "7DAYS", label: "7 Hari" },
  { value: "MONTH", label: "Bulan Ini" },
  { value: "ALL", label: "Semua" },
];

const methodTone = (method: Sale["method"]) =>
  method === "TUNAI"
    ? "success"
    : method === "QRIS"
      ? "info"
      : method === "HUTANG"
        ? "warning"
        : "violet";

const lowStockLocationLabel = (location: LocationCode) =>
  location === "WH-BACK" ? "Gudang belakang" : "Area toko";

function LinkButton(props: {
  href: string;
  children: JSX.Element;
  variant?: "secondary" | "ghost";
}) {
  const style = () =>
    props.variant === "ghost"
      ? "text-ink-secondary hover:bg-subtle hover:text-ink"
      : "border border-line-control bg-surface text-ink hover:bg-hover";

  return (
    <A
      href={props.href}
      class={`inline-flex h-11 cursor-pointer items-center justify-center gap-2 rounded-[6px] px-3 text-xs font-semibold whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${style()}`}
    >
      {props.children}
    </A>
  );
}

function KpiCard(props: {
  label: string;
  value: string;
  foot: string;
  tone?: "default" | "success" | "warning";
}) {
  return (
    <Panel class="p-4">
      <div class="text-xs font-bold tracking-[0.06em] text-ink-muted uppercase">
        {props.label}
      </div>
      <div
        class={`mt-2 text-2xl font-extrabold tracking-tight tabular-nums ${
          props.tone === "success"
            ? "text-success"
            : props.tone === "warning"
              ? "text-warning"
              : "text-ink"
        }`}
      >
        {props.value}
      </div>
      <div class="mt-2 border-t border-line pt-2 text-xs text-ink-muted">
        {props.foot}
      </div>
    </Panel>
  );
}

export function DashboardPage() {
  const auth = useAuth();
  const [range, setRange] = createSignal<DateRange>("7DAYS");
  const [visible, setVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState === "visible",
  );

  onMount(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    onCleanup(() => document.removeEventListener("visibilitychange", update));
  });

  const user = () => auth.user();
  const role = () => user()?.role;
  const permissions = () => dashboardQueryPermissions(role());

  const summaryQuery = createQuery(() => ({
    queryKey: queryKeys.dashboard(user()?.id, range()),
    queryFn: () => repository.getDashboardSummary(range()),
    enabled: permissions().summary,
    refetchInterval: (query) =>
      dashboardRefetchInterval(visible(), query.state.status),
  }));
  const transfersQuery = createQuery(() => ({
    queryKey: queryKeys.transfers(user()?.id),
    queryFn: () => repository.listTransfers(),
    enabled: permissions().stockDocuments,
  }));
  const payablesQuery = createQuery(() => ({
    queryKey: queryKeys.payables(user()?.id),
    queryFn: () => repository.listPayables(),
    enabled: permissions().payables,
  }));
  const opnamesQuery = createQuery(() => ({
    queryKey: queryKeys.opnames(user()?.id),
    queryFn: () => repository.listOpnames(),
    enabled: permissions().stockDocuments,
  }));

  const data = () => summaryQuery.data;
  const rangeSales = () => data()?.recentSales ?? [];
  const lowStock = createMemo(() => data()?.lowStock ?? []);
  const statusCounts = createMemo(() => ({
    aman: data()?.stockStatus.aman ?? 0,
    menipis: data()?.stockStatus.menipis ?? 0,
    habis: data()?.stockStatus.habis ?? 0,
  }));
  const chart = createMemo(() =>
    (data()?.salesSeries ?? []).map((point) => ({
      date: point.date,
      label: `${point.date.slice(8, 10)}/${point.date.slice(5, 7)}`,
      revenue: point.total,
      cogs: 0,
      grossProfit: 0,
    })),
  );
  const salesCount = createMemo(() =>
    (data()?.salesSeries ?? []).reduce(
      (total, point) => total + point.saleCount,
      0,
    ),
  );
  const payables = createMemo(() => payablesQuery.data ?? []);
  const pendingTransfers = createMemo(() =>
    (transfersQuery.data ?? []).filter(
      (transfer) => transfer.status === "PENDING",
    ),
  );
  const pendingOpnames = createMemo(() =>
    (opnamesQuery.data ?? []).filter(
      (opname) => opname.status === "PENDING_REVIEW",
    ),
  );
  const pending = createMemo(
    () => pendingTransfers().length + pendingOpnames().length,
  );

  const canPurchasing = () => can(role(), "purchases:read");
  const canWarehouse = () => can(role(), "stock:documents:read");
  const canReports = () => can(role(), "reports:read");
  const canSales = () => can(role(), "sales:read");
  const canSeeProfit = () => can(role(), "finance:read");
  const canEditProducts = () => role() === "OWNER" || role() === "ADMIN";
  const isCashier = () => role() === "CASHIER";

  const refresh = () => {
    void summaryQuery.refetch();
    if (canWarehouse()) {
      void transfersQuery.refetch();
      void opnamesQuery.refetch();
    }
    if (canPurchasing()) void payablesQuery.refetch();
  };

  return (
    <>
      <PageHeader
        eyebrow="Toko Jojo · Batam Centre"
        title="Ringkasan"
        subtitle={`Terakhir diperbarui ${
          data() ? formatDateTime(data()!.asOf) : "Belum ada data"
        }`}
        actions={
          <>
            <Show when={canSales()}>
              <SegmentedControl
                value={range()}
                onChange={setRange}
                items={ranges}
                label="Rentang tanggal"
              />
            </Show>
            <Button size="sm" onClick={refresh}>
              <RefreshCw size={14} /> Muat ulang
            </Button>
          </>
        }
      />

      <Show
        when={!summaryQuery.isError}
        fallback={
          <Panel>
            <ErrorState
              message="Ringkasan tidak dapat dimuat."
              onRetry={refresh}
            />
          </Panel>
        }
      >
        <Show when={!summaryQuery.isPending} fallback={<PageSkeleton />}>
          <div class="space-y-3">
            <Show
              when={canSales()}
              fallback={
                <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
                  <KpiCard
                    label="Saldo stok"
                    value={String(
                      statusCounts().aman +
                        statusCounts().menipis +
                        statusCounts().habis,
                    )}
                    foot="Per produk dan lokasi"
                  />
                  <KpiCard
                    label="Stok menipis"
                    value={String(statusCounts().menipis)}
                    foot="Perlu restock"
                    tone="warning"
                  />
                  <KpiCard
                    label="Stok habis"
                    value={String(statusCounts().habis)}
                    foot="Segera restock"
                    tone="warning"
                  />
                  <KpiCard
                    label="Hutang jatuh tempo"
                    value={
                      canPurchasing()
                        ? formatCompactRupiah(
                            moneySum(
                              payables().map(
                                (payable) =>
                                  payable.outstanding ??
                                  moneySubtract(payable.total, payable.paid),
                              ),
                            ),
                          )
                        : "—"
                    }
                    foot={
                      canPurchasing() ? `${payables().length} supplier` : "—"
                    }
                  />
                </div>
              }
            >
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
                <KpiCard
                  label={isCashier() ? "Penjualan shift saya" : "Penjualan"}
                  value={formatCompactRupiah(data()?.salesTotal ?? 0)}
                  foot={`${salesCount()} transaksi`}
                />
                <Show when={canSeeProfit()}>
                  <KpiCard
                    label="HPP"
                    value={
                      data()?.cogsTotal === null ||
                      data()?.cogsTotal === undefined
                        ? "—"
                        : formatCompactRupiah(data()!.cogsTotal!)
                    }
                    foot={
                      data()?.cogsTotal === null ||
                      data()?.cogsTotal === undefined
                        ? "Tidak tersedia"
                        : data()?.hppPercent === null ||
                            data()?.hppPercent === undefined
                          ? "Belum ada penjualan neto"
                          : `${formatPercent(data()!.hppPercent!)} dari penjualan neto`
                    }
                  />
                  <KpiCard
                    label="Laba kotor"
                    value={
                      data()?.grossProfit === null ||
                      data()?.grossProfit === undefined
                        ? "—"
                        : formatCompactRupiah(data()!.grossProfit!)
                    }
                    foot="Penjualan − Retur − HPP"
                    tone="success"
                  />
                  <KpiCard
                    label="Margin"
                    value={
                      data()?.marginPercent === null ||
                      data()?.marginPercent === undefined
                        ? "—"
                        : formatPercent(data()!.marginPercent!)
                    }
                    foot="Target 30%"
                  />
                </Show>
              </div>
            </Show>

            <div class="flex flex-wrap gap-2">
              <Show when={canEditProducts()}>
                <LinkButton href="/produk">
                  <PackagePlus size={14} /> Tambah Produk
                </LinkButton>
              </Show>
              <Show when={canPurchasing()}>
                <LinkButton href="/pembelian">
                  <ShoppingCart size={14} /> Buat Pembelian
                </LinkButton>
              </Show>
              <Show when={canReports()}>
                <LinkButton href="/laporan">
                  <FileBarChart size={14} /> Lihat Laporan
                </LinkButton>
              </Show>
            </div>

            <div
              class={`grid grid-cols-1 gap-3 ${
                canSales() ? "xl:grid-cols-[1.7fr_1fr]" : ""
              }`}
            >
              <Show when={canSales()}>
                <Panel>
                  <PanelHeader
                    title={
                      isCashier()
                        ? "Tren penjualan shift saya"
                        : "Tren penjualan"
                    }
                    description={ranges.find((r) => r.value === range())?.label}
                    actions={
                      <Show when={canSeeProfit()}>
                        <Badge
                          tone={
                            data()?.marginPercent == null
                              ? "neutral"
                              : percentCompare(data()!.marginPercent!, 30) >= 0
                                ? "success"
                                : "warning"
                          }
                        >
                          <Show
                            when={data()?.marginPercent != null}
                            fallback="Margin —"
                          >
                            Margin {formatPercent(data()!.marginPercent!)}
                          </Show>
                        </Badge>
                      </Show>
                    }
                  />
                  <PanelBody>
                    <SalesChart points={chart()} />
                  </PanelBody>
                </Panel>
              </Show>

              <Panel>
                <PanelHeader
                  title="Status stok"
                  actions={
                    <Badge tone="warning">
                      {statusCounts().menipis} menipis
                    </Badge>
                  }
                />
                <PanelBody>
                  <StockDonut
                    slices={[
                      {
                        label: "Aman",
                        value: statusCounts().aman,
                        color: "var(--tj-chart-1)",
                      },
                      {
                        label: "Menipis",
                        value: statusCounts().menipis,
                        color: "var(--tj-chart-2)",
                      },
                      {
                        label: "Habis",
                        value: statusCounts().habis,
                        color: "var(--tj-chart-4)",
                      },
                    ]}
                  />
                </PanelBody>
              </Panel>
            </div>

            <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
              <Panel>
                <PanelHeader
                  title="Stok menipis"
                  actions={
                    <LinkButton href="/persediaan" variant="ghost">
                      Lihat semua <ArrowRight size={14} />
                    </LinkButton>
                  }
                />
                <Show
                  when={lowStock().length > 0}
                  fallback={
                    <EmptyState
                      title="Stok aman"
                      description="Tidak ada produk di bawah threshold."
                    />
                  }
                >
                  <TableWrap>
                    <Table class="min-w-[600px]">
                      <thead>
                        <tr>
                          <Th>Produk</Th>
                          <Th>Lokasi</Th>
                          <Th align="right">Stok</Th>
                          <Th align="right">Min</Th>
                          <Th>Status</Th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={lowStock().slice(0, 5)}>
                          {(balance) => (
                            <tr class="hover:bg-hover">
                              <Td>
                                <b class="text-ink">{balance.productName}</b>
                                <div class="font-mono text-xs text-ink-muted">
                                  {balance.sku}
                                </div>
                              </Td>
                              <Td>
                                <Badge tone="neutral">
                                  {lowStockLocationLabel(balance.location)}
                                </Badge>
                              </Td>
                              <Td align="right">{balance.qty}</Td>
                              <Td align="right">
                                {formatOptionalText(balance.minQty)}
                              </Td>
                              <Td>
                                <Badge
                                  tone={
                                    balance.status === "HABIS"
                                      ? "danger"
                                      : "warning"
                                  }
                                >
                                  {balance.status === "HABIS"
                                    ? "Habis"
                                    : "Menipis"}
                                </Badge>
                              </Td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </Table>
                  </TableWrap>
                </Show>
              </Panel>

              <Show when={canPurchasing()}>
                <Panel>
                  <PanelHeader
                    title="Hutang jatuh tempo"
                    actions={
                      <LinkButton href="/pembelian" variant="ghost">
                        Lihat semua <ArrowRight size={14} />
                      </LinkButton>
                    }
                  />
                  <Show
                    when={!payablesQuery.isError}
                    fallback={
                      <PanelBody>
                        <ErrorState
                          message="Hutang supplier tidak dapat dimuat."
                          onRetry={() => void payablesQuery.refetch()}
                        />
                      </PanelBody>
                    }
                  >
                    <PanelBody class="space-y-3">
                      <For each={payables()}>
                        {(payable) => (
                          <div class="flex items-center justify-between gap-3 border-b border-line pb-3 last:border-0 last:pb-0">
                            <div class="min-w-0">
                              <div class="truncate text-sm font-semibold text-ink">
                                {payable.supplierName}
                              </div>
                              <div class="text-xs text-ink-muted">
                                {payable.invoice} · jatuh tempo{" "}
                                <b class="text-danger">
                                  {formatDate(payable.due)}
                                </b>
                              </div>
                            </div>
                            <div class="shrink-0 text-right">
                              <div class="text-sm font-bold tabular-nums text-ink">
                                {formatRupiah(
                                  payable.outstanding ??
                                    moneySubtract(payable.total, payable.paid),
                                )}
                              </div>
                              <Badge tone="danger">
                                {payable.status === "PARTIAL"
                                  ? "Cicilan"
                                  : "Belum bayar"}
                              </Badge>
                            </div>
                          </div>
                        )}
                      </For>
                      <Show when={payables().length === 0}>
                        <EmptyState
                          title="Tidak ada hutang"
                          description="Semua hutang supplier sudah dibayar."
                        />
                      </Show>
                    </PanelBody>
                  </Show>
                </Panel>
              </Show>
            </div>

            <div
              class={`grid grid-cols-1 gap-3 ${
                canSales() && canWarehouse() ? "xl:grid-cols-2" : ""
              }`}
            >
              <Show when={canSales()}>
                <Panel>
                  <PanelHeader
                    title="Penjualan terbaru"
                    actions={
                      <LinkButton href="/penjualan" variant="ghost">
                        Lihat semua <ArrowRight size={14} />
                      </LinkButton>
                    }
                  />
                  <TableWrap>
                    <Table class="min-w-[560px]">
                      <thead>
                        <tr>
                          <Th>Invoice</Th>
                          <Th>Kasir</Th>
                          <Th>Metode</Th>
                          <Th align="right">Total</Th>
                          <Th>Status</Th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={rangeSales()}>
                          {(sale) => (
                            <tr class="hover:bg-hover">
                              <Td class="font-mono text-xs">{sale.number}</Td>
                              <Td>{sale.cashier.split(" ")[0]}</Td>
                              <Td>
                                <Badge tone={methodTone(sale.method)}>
                                  {sale.method}
                                </Badge>
                              </Td>
                              <Td align="right">
                                {formatRupiah(saleTotals(sale).grandTotal)}
                              </Td>
                              <Td>
                                <Badge
                                  tone={
                                    sale.status === "COMPLETED"
                                      ? "success"
                                      : sale.status === "VOIDED"
                                        ? "danger"
                                        : sale.status === "RETURNED"
                                          ? "neutral"
                                          : "warning"
                                  }
                                >
                                  {sale.status === "COMPLETED"
                                    ? "Selesai"
                                    : sale.status === "PARTIAL_RETURN"
                                      ? "Retur sebagian"
                                      : sale.status === "RETURNED"
                                        ? "Dikembalikan"
                                        : "Void"}
                                </Badge>
                              </Td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </Table>
                  </TableWrap>
                  <Show when={rangeSales().length === 0}>
                    <EmptyState
                      title="Belum ada penjualan"
                      description="Transaksi POS yang tersinkron akan muncul di sini."
                    />
                  </Show>
                </Panel>
              </Show>

              <Show when={canWarehouse()}>
                <Panel>
                  <PanelHeader
                    title="Menunggu persetujuan"
                    actions={<Badge tone="info">{pending()}</Badge>}
                  />
                  <Show
                    when={!transfersQuery.isError && !opnamesQuery.isError}
                    fallback={
                      <PanelBody>
                        <ErrorState
                          message="Dokumen stok tidak dapat dimuat."
                          onRetry={() => {
                            void transfersQuery.refetch();
                            void opnamesQuery.refetch();
                          }}
                        />
                      </PanelBody>
                    }
                  >
                    <PanelBody class="space-y-3">
                      <For each={pendingTransfers()}>
                        {(transfer) => (
                          <div class="flex items-center justify-between gap-3 border-b border-line pb-3 last:border-0">
                            <div>
                              <div class="text-sm font-semibold text-ink">
                                Mutasi {transfer.number}
                              </div>
                              <div class="text-xs text-ink-muted">
                                {transfer.from} → {transfer.to} ·{" "}
                                {transfer.itemCount} item
                              </div>
                            </div>
                            <LinkButton href="/gudang">Tinjau</LinkButton>
                          </div>
                        )}
                      </For>
                      <For each={pendingOpnames()}>
                        {(opname) => (
                          <div class="flex items-center justify-between gap-3 border-b border-line pb-3 last:border-0">
                            <div>
                              <div class="text-sm font-semibold text-ink">
                                Opname {opname.number}
                              </div>
                              <div class="text-xs text-ink-muted">
                                {opname.location} · {opname.items.length} item
                              </div>
                            </div>
                            <LinkButton href="/gudang">Tinjau</LinkButton>
                          </div>
                        )}
                      </For>
                      <Show when={pending() === 0}>
                        <EmptyState
                          title="Tidak ada persetujuan tertunda"
                          description="Mutasi dan opname sudah ditinjau."
                        />
                      </Show>
                    </PanelBody>
                  </Show>
                </Panel>
              </Show>
            </div>

            <div class="text-right text-xs text-ink-muted">
              Data terakhir:{" "}
              {data() ? formatDateTime(data()!.asOf) : "Belum ada data"}
            </div>
          </div>
        </Show>
      </Show>
    </>
  );
}
