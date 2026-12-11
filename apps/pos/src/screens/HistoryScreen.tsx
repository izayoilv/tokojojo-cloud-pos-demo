import { Badge, Button, EmptyState, Modal, SearchInput } from "@tokojojo/ui";
import {
  Ban,
  CloudOff,
  Printer,
  ReceiptText,
  RotateCcw,
  X,
} from "lucide-solid";
import { createEffect, createSignal, For, onMount, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { ReceiptPreview } from "../components/ReceiptPreview";
import type { PaymentRail, PosSale, SyncState } from "../data/types";
import type { PendingReturnView } from "../lib/bindings/PendingReturnView";
import type { ReceiptPrintView } from "../lib/bindings/ReceiptPrintView";
import { formatDate, formatDateTime, formatTime } from "../lib/format";
import {
  saleStatusText,
  saleStatusTone,
  settlementLabel,
  sourceLabel,
  syncStateLabel,
} from "../lib/history";
import { paymentMethodLabels } from "../lib/payment";
import { formatRupiah } from "../lib/posCalc";
import { printReceiptHtml } from "../lib/print";

const PAGE_SIZE = 20;

const syncTone: Record<SyncState, "success" | "warning" | "danger"> = {
  PENDING: "warning",
  SYNCED: "success",
  QUARANTINED: "danger",
};

const headerGrid =
  "grid grid-cols-[1.5fr_1fr_0.9fr_0.8fr_0.8fr_auto] items-center gap-2";

export function HistoryScreen() {
  const pos = usePos();
  const [query, setQuery] = createSignal("");
  const [fromDate, setFromDate] = createSignal("");
  const [toDate, setToDate] = createSignal("");
  const [offset, setOffset] = createSignal(0);
  const [loading, setLoading] = createSignal(false);
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [reprintOpen, setReprintOpen] = createSignal(false);
  const [reprintReceipt, setReprintReceipt] =
    createSignal<ReceiptPrintView | null>(null);
  const [reprintFor, setReprintFor] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [returnOpen, setReturnOpen] = createSignal(false);
  const [voidOpen, setVoidOpen] = createSignal(false);
  const [returnQty, setReturnQty] = createSignal<Record<string, string>>({});
  const [returnReason, setReturnReason] = createSignal("");
  const [returnMethod, setReturnMethod] = createSignal<PaymentRail>("CASH");
  const [pendingReturnView, setPendingReturnView] =
    createSignal<PendingReturnView | null>(null);
  const [detailPending, setDetailPending] =
    createSignal<PendingReturnView | null>(null);
  const [pendingLoading, setPendingLoading] = createSignal(false);
  const [abandonOpen, setAbandonOpen] = createSignal(false);
  const [voidReason, setVoidReason] = createSignal("");
  const [actionNotice, setActionNotice] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);

  const sales = () => pos.state.sales();
  const total = () => pos.state.salesTotal();
  const page = () => Math.floor(offset() / PAGE_SIZE) + 1;
  const pageCount = () => Math.max(1, Math.ceil(total() / PAGE_SIZE));

  const selected = () =>
    sales().find((sale) => sale.id === selectedId()) ?? null;

  createEffect(() => {
    const list = sales();
    setSelectedId((current) =>
      list.some((sale) => sale.id === current)
        ? current
        : (list[0]?.id ?? null),
    );
  });

  const runQuery = async (nextOffset: number) => {
    setLoading(true);
    const result = await pos.actions.loadSales({
      search: query().trim() || null,
      from: fromDate() || null,
      to: toDate() || null,
      limit: PAGE_SIZE,
      offset: nextOffset,
    });
    setLoading(false);
    if (result) setOffset(nextOffset);
  };

  const applyFilters = () => {
    void runQuery(0);
  };

  const resetFilters = () => {
    setQuery("");
    setFromDate("");
    setToDate("");
    void runQuery(0);
  };

  const currentReprintReceipt = () =>
    reprintFor() === selected()?.clientOrderId ? reprintReceipt() : null;

  const openReprint = async () => {
    const sale = selected();
    if (!sale) return;
    const clientOrderId = sale.clientOrderId;
    setReprintFor(clientOrderId);
    setReprintReceipt(null);
    setReprintOpen(true);
    const view = await pos.actions.loadReceipt(clientOrderId);
    if (
      view &&
      reprintOpen() &&
      reprintFor() === clientOrderId &&
      selected()?.clientOrderId === clientOrderId
    ) {
      setReprintReceipt(view);
    }
  };

  const printSelected = async () => {
    const sale = selected();
    if (!sale) return;
    const cached =
      reprintFor() === sale.clientOrderId ? reprintReceipt() : null;
    setReprintOpen(false);
    const view = cached ?? (await pos.actions.loadReceipt(sale.clientOrderId));
    if (!view) return;
    await printReceiptHtml(view.document.html);
    setNotice("Struk dikirim ke dialog cetak sistem.");
  };

  const managerRole = () =>
    pos.state.selectedUser()?.role ?? pos.state.session()?.role;

  const isManager = () =>
    managerRole() === "OWNER" || managerRole() === "ADMIN";

  const canAct = (sale: PosSale) =>
    pos.state.connection() === "ONLINE" &&
    isManager() &&
    sale.status === "COMPLETED" &&
    sale.syncState === "SYNCED" &&
    Boolean(sale.serverId);

  const canVoid = (sale: PosSale) =>
    canAct(sale) &&
    sale.payments.length === 0 &&
    sale.returns.length === 0 &&
    sale.refundedAmount === 0;

  const hasOpenShift = () => pos.state.shift()?.status === "OPEN";

  const returnedQty = (sale: PosSale, itemId: string) =>
    sale.returns
      .flatMap((saleReturn) => saleReturn.items)
      .filter((item) => item.saleItemId === itemId)
      .reduce((sum, item) => sum + Number(item.qty), 0);

  const remainingQty = (sale: PosSale, item: PosSale["items"][number]) =>
    Math.max(
      0,
      item.quantity -
        (item.serverItemId ? returnedQty(sale, item.serverItemId) : 0),
    );

  createEffect(() => {
    const sale = selected();
    const manager = isManager();
    const saleId = sale?.clientOrderId ?? null;
    setDetailPending(null);
    if (!saleId || !manager) return;
    void (async () => {
      const pending = await pos.actions.pendingReturn(saleId);
      if (selected()?.clientOrderId === saleId) {
        setDetailPending(pending);
      }
    })();
  });

  const typedActionError = () => {
    const message = actionError() ?? pos.state.error();
    if (!message) return null;
    return pos.state.errorCode()
      ? `${pos.state.errorCode()}: ${message}`
      : message;
  };

  const applyPendingReturn = (sale: PosSale, pending: PendingReturnView) => {
    const qty: Record<string, string> = {};
    for (const item of sale.items) qty[item.id] = "0";
    for (const item of pending.items) qty[item.saleItemId] = item.qty;
    setReturnQty(qty);
    setReturnReason(pending.reason);
    setReturnMethod(pending.refundMethod ?? "QRIS");
    setPendingReturnView(pending);
    setDetailPending(pending);
  };

  const openReturn = async () => {
    const sale = selected();
    if (!sale) return;
    setPendingLoading(true);
    setActionError(null);
    setActionNotice(null);
    pos.actions.clearError();
    const pending = await pos.actions.pendingReturn(sale.clientOrderId);
    if (selected()?.clientOrderId !== sale.clientOrderId) {
      setPendingLoading(false);
      return;
    }
    if (pending) {
      applyPendingReturn(sale, pending);
    } else if (canAct(sale)) {
      const defaults: Record<string, string> = {};
      for (const item of sale.items) defaults[item.id] = "0";
      setReturnQty(defaults);
      setReturnReason("");
      setReturnMethod(hasOpenShift() ? "CASH" : "QRIS");
      setPendingReturnView(null);
      setDetailPending(null);
    } else {
      setPendingLoading(false);
      return;
    }
    setPendingLoading(false);
    setReturnOpen(true);
  };

  const submitReturn = async (event: SubmitEvent) => {
    event.preventDefault();
    const sale = selected();
    if (!sale) return;
    const pending = pendingReturnView();
    const items = pending
      ? pending.items.map((item) => ({
          saleItemId: item.saleItemId,
          qty: item.qty,
        }))
      : sale.items
          .map((item) => ({
            item,
            qty: Number(returnQty()[item.id] ?? 0),
          }))
          .filter(({ item, qty }) => qty > 0 && remainingQty(sale, item) > 0)
          .map(({ item, qty }) => ({
            saleItemId: item.id,
            qty: String(qty),
          }));
    if (items.length === 0) {
      setActionError("Isi jumlah retur minimal satu item.");
      return;
    }
    const reason = (pending?.reason ?? returnReason()).trim();
    const refundMethod = pending?.refundMethod ?? returnMethod();
    if (!reason) {
      setActionError("Alasan retur wajib diisi.");
      return;
    }
    if (!hasOpenShift()) {
      setActionError(
        "Retur membutuhkan shift OWNER/ADMIN yang terbuka di perangkat ini.",
      );
      return;
    }
    setActionError(null);
    const outcome = await pos.actions.createSaleReturn({
      clientOrderId: sale.clientOrderId,
      items,
      reason,
      refundMethod,
    });
    if (!outcome) {
      setActionError(pos.state.error() ?? "Retur gagal disimpan.");
      const current = await pos.actions.pendingReturn(sale.clientOrderId);
      if (current && selected()?.clientOrderId === sale.clientOrderId) {
        applyPendingReturn(sale, current);
      } else {
        setPendingReturnView(null);
        setDetailPending(null);
      }
      return;
    }
    setPendingReturnView(null);
    setDetailPending(null);
    setReturnOpen(false);
    setActionNotice(outcome.warning ?? "Retur berhasil disimpan.");
  };

  const refreshPendingReturn = async () => {
    const sale = selected();
    if (!sale) return;
    const view = await pos.actions.refreshSale(sale.clientOrderId);
    if (!view) {
      setActionError(pos.state.error() ?? "Muat ulang penjualan gagal.");
      return;
    }
    const pending = await pos.actions.pendingReturn(sale.clientOrderId);
    if (pending) {
      applyPendingReturn(sale, pending);
      setActionNotice(
        "Retur belum ditemukan di server. Tunggu koneksi stabil lalu coba lagi.",
      );
      return;
    }
    setPendingReturnView(null);
    setDetailPending(null);
    setReturnOpen(false);
    setActionNotice("Retur sudah ada di server. Riwayat dan stok diperbarui.");
  };

  const openAbandon = () => {
    if (!detailPending() && !pendingReturnView()) return;
    setActionError(null);
    setActionNotice(null);
    pos.actions.clearError();
    setAbandonOpen(true);
  };

  const confirmAbandon = async () => {
    const sale = selected();
    if (!sale) return;
    const outcome = await pos.actions.discardPendingReturn(sale.clientOrderId);
    if (!outcome) {
      setActionError(pos.state.error() ?? "Abandon retur gagal.");
      const current = await pos.actions.pendingReturn(sale.clientOrderId);
      if (!current) {
        setPendingReturnView(null);
        setDetailPending(null);
      }
      return;
    }
    setAbandonOpen(false);
    setReturnOpen(false);
    setPendingReturnView(null);
    setDetailPending(null);
    setActionNotice(
      outcome.applied
        ? "Retur sudah ada di server. Riwayat dan stok diperbarui."
        : "Retur tertunda dibuang. Upaya sebelumnya mungkin masih diproses server.",
    );
  };

  const openVoid = () => {
    const sale = selected();
    if (!sale || !canVoid(sale)) return;
    setVoidReason("");
    setActionError(null);
    setActionNotice(null);
    pos.actions.clearError();
    setVoidOpen(true);
  };

  const submitVoid = async (event: SubmitEvent) => {
    event.preventDefault();
    const sale = selected();
    if (!sale) return;
    if (!voidReason().trim()) {
      setActionError("Alasan void wajib diisi.");
      return;
    }
    if (!hasOpenShift()) {
      setActionError(
        "Void membutuhkan shift OWNER/ADMIN yang terbuka di perangkat ini.",
      );
      return;
    }
    setActionError(null);
    const outcome = await pos.actions.voidSale(
      sale.clientOrderId,
      voidReason().trim(),
    );
    if (!outcome) {
      setActionError(pos.state.error() ?? "Void gagal disimpan.");
      return;
    }
    setVoidOpen(false);
    setActionNotice(outcome.warning ?? "Transaksi berhasil di-void.");
  };

  onMount(() => {
    void runQuery(0);
  });

  return (
    <div class="flex h-full min-h-0">
      <section class="flex min-w-0 flex-1 flex-col bg-canvas">
        <div class="shrink-0 border-b border-line bg-surface px-3 py-2">
          <div class="flex items-center gap-2">
            <h1 class="text-sm font-extrabold text-ink">Riwayat Transaksi</h1>
            <span class="text-sm font-semibold text-ink-muted">
              {sales().length} dari {total()}
            </span>
            <div class="ml-auto flex items-center gap-1">
              <Show when={pos.state.connection() === "LOCKED"}>
                <button
                  type="button"
                  onClick={() => pos.actions.go("HARD_LOCK")}
                  class="h-11 cursor-pointer rounded-[4px] px-2 text-sm font-bold text-danger hover:bg-danger-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  Kembali ke layar terkunci
                </button>
              </Show>
              <button
                type="button"
                onClick={resetFilters}
                class="h-11 cursor-pointer rounded-[4px] px-2 text-sm font-bold text-ink-secondary hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
              >
                Reset filter
              </button>
            </div>
          </div>

          <div class="mt-1.5 flex items-center gap-1.5">
            <SearchInput
              class="min-w-0 flex-1 [&_input]:h-11"
              aria-label="Cari transaksi"
              placeholder="Cari invoice, kasir, pelanggan…"
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") applyFilters();
              }}
            />
            <label
              for="history-from"
              class="text-sm font-semibold text-ink-muted"
            >
              Dari
            </label>
            <input
              id="history-from"
              type="date"
              aria-label="Dari tanggal"
              value={fromDate()}
              onInput={(event) => setFromDate(event.currentTarget.value)}
              class="h-11 rounded-[6px] border border-line-control bg-surface px-2 text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
            <label
              for="history-to"
              class="text-sm font-semibold text-ink-muted"
            >
              Sampai
            </label>
            <input
              id="history-to"
              type="date"
              aria-label="Sampai tanggal"
              value={toDate()}
              onInput={(event) => setToDate(event.currentTarget.value)}
              class="h-11 rounded-[6px] border border-line-control bg-surface px-2 text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
            <Button size="lg" disabled={loading()} onClick={applyFilters}>
              Terapkan filter
            </Button>
          </div>

          <Show when={pos.state.connection() !== "ONLINE"}>
            <div class="mt-2 flex items-start gap-2 rounded-[6px] bg-warning-soft px-3 py-1.5 text-sm text-warning">
              <CloudOff size={14} class="mt-0.5 shrink-0" />
              <p>
                <span class="font-bold">Riwayat lokal</span> ·{" "}
                {pos.state.queue().pending} transaksi menunggu sinkron.
              </p>
            </div>
          </Show>

          <Show when={pos.state.error()}>
            <p
              role="alert"
              class="mt-2 rounded-[6px] bg-danger-soft px-3 py-1.5 text-sm font-bold text-danger"
            >
              {pos.state.error()}
            </p>
          </Show>
        </div>

        <div
          class={`${headerGrid} shrink-0 border-b border-line bg-subtle px-3 py-1.5 text-xs font-extrabold tracking-[0.08em] text-ink-muted uppercase`}
        >
          <span>Nomor</span>
          <span>Waktu</span>
          <span>Kasir</span>
          <span>Sumber</span>
          <span class="text-right">Total</span>
          <span>Status</span>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto">
          <Show
            when={sales().length > 0}
            fallback={
              <EmptyState
                icon={<ReceiptText size={34} stroke-width={1.6} />}
                title="Belum ada transaksi."
                description="Ubah filter atau selesaikan transaksi baru untuk melihat riwayat."
                action={
                  <Button size="lg" onClick={resetFilters}>
                    Reset filter
                  </Button>
                }
              />
            }
          >
            <For each={sales()}>
              {(sale) => (
                <button
                  type="button"
                  data-sale-id={sale.id}
                  aria-pressed={selectedId() === sale.id}
                  onClick={() => setSelectedId(sale.id)}
                  class={`${headerGrid} w-full cursor-pointer border-b border-line px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                    selectedId() === sale.id
                      ? "bg-primary-soft/60"
                      : "bg-surface"
                  }`}
                >
                  <span class="min-w-0">
                    <span class="block truncate font-mono text-sm font-semibold text-ink">
                      {sale.invoiceNo ?? sale.localNo}
                    </span>
                    <span class="block truncate font-mono text-xs text-ink-muted">
                      {sale.invoiceNo ? sale.localNo : "Lokal"}
                    </span>
                  </span>
                  <span class="min-w-0">
                    <span class="block truncate text-sm font-semibold text-ink-secondary">
                      {formatDate(sale.time)}
                    </span>
                    <span class="block text-sm text-ink-muted">
                      {formatTime(sale.time)} WIB
                    </span>
                  </span>
                  <span class="truncate text-sm font-semibold text-ink-secondary">
                    {sale.cashier}
                  </span>
                  <span class="truncate text-sm text-ink-secondary">
                    {sale.source}
                  </span>
                  <span class="text-right font-mono text-sm font-bold text-ink tabular-nums">
                    {formatRupiah(sale.total)}
                  </span>
                  <span class="flex flex-col items-end gap-1">
                    <Badge tone={syncTone[sale.syncState]}>
                      {syncStateLabel(sale.syncState)}
                    </Badge>
                    <Show when={sale.outstanding !== undefined}>
                      <span class="text-xs font-bold text-danger">
                        {formatRupiah(sale.outstanding ?? 0)}
                      </span>
                    </Show>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </div>

        <div class="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface px-3 py-2 text-sm">
          <span class="font-semibold text-ink-muted">
            Halaman {page()} dari {pageCount()}
          </span>
          <div class="flex gap-1">
            <Button
              size="lg"
              disabled={offset() === 0 || loading()}
              onClick={() => void runQuery(Math.max(0, offset() - PAGE_SIZE))}
            >
              Sebelumnya
            </Button>
            <Button
              size="lg"
              disabled={offset() + PAGE_SIZE >= total() || loading()}
              onClick={() => void runQuery(offset() + PAGE_SIZE)}
            >
              Berikutnya
            </Button>
          </div>
        </div>
      </section>

      <aside class="flex w-[400px] shrink-0 flex-col border-l border-line bg-surface">
        <Show
          when={selected()}
          fallback={
            <EmptyState
              class="my-auto"
              icon={<ReceiptText size={34} stroke-width={1.6} />}
              title="Pilih transaksi"
              description="Klik salah satu transaksi untuk melihat item, pembayaran, dan status."
            />
          }
        >
          {(sale) => (
            <>
              <div class="shrink-0 border-b border-line px-3 py-2.5">
                <div class="flex items-start gap-2">
                  <div class="min-w-0">
                    <div class="truncate font-mono text-sm font-bold text-ink">
                      {sale().invoiceNo ?? sale().localNo}
                    </div>
                    <div class="truncate font-mono text-sm text-ink-muted">
                      No. Lokal: {sale().localNo}
                    </div>
                    <div class="text-sm font-semibold text-ink-muted">
                      {formatDateTime(sale().time)}
                    </div>
                  </div>
                  <Badge
                    tone={saleStatusTone(sale().status)}
                    class="ml-auto shrink-0"
                  >
                    {saleStatusText(sale())}
                  </Badge>
                  <button
                    type="button"
                    aria-label="Tutup detail"
                    onClick={() => setSelectedId(null)}
                    class="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-ink-muted hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  >
                    <X size={14} />
                  </button>
                </div>

                <dl class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">Kasir</dt>
                    <dd class="truncate font-semibold text-ink">
                      {sale().cashier}
                    </dd>
                  </div>
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">Shift</dt>
                    <dd class="font-semibold text-ink">
                      {sale().shiftId.replace("SHIFT-", "Shift ")}
                    </dd>
                  </div>
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">
                      Pelanggan
                    </dt>
                    <dd class="truncate font-semibold text-ink">
                      {sale().customer ?? "Umum"}
                    </dd>
                  </div>
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">Sumber</dt>
                    <dd class="truncate font-semibold text-ink">
                      {sourceLabel(sale().source)}
                    </dd>
                  </div>
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">
                      Settlement
                    </dt>
                    <dd class="truncate font-semibold text-ink">
                      {settlementLabel(sale().settlement)}
                    </dd>
                  </div>
                  <div>
                    <dt class="font-bold text-ink-muted uppercase">Sinkron</dt>
                    <dd class="truncate font-semibold text-ink">
                      {syncStateLabel(sale().syncState)}
                    </dd>
                  </div>
                </dl>
              </div>

              <div class="min-h-0 flex-1 overflow-y-auto p-3">
                <Show when={detailPending()}>
                  {(pending) => (
                    <div class="mb-3 rounded-[6px] border border-warning/30 bg-warning-soft px-2.5 py-2">
                      <p class="text-sm font-bold text-warning">
                        Retur tertunda tersimpan
                      </p>
                      <p class="text-sm text-warning">
                        {pending().reason} · {pending().items.length} item. Form
                        akan dibekukan agar retry memakai payload yang sama.
                      </p>
                      <div class="mt-2 flex flex-wrap gap-1.5">
                        <Button size="lg" onClick={() => void openReturn()}>
                          Retry pending
                        </Button>
                        <Button
                          size="lg"
                          onClick={() => void refreshPendingReturn()}
                          disabled={pos.state.busy()}
                        >
                          Refresh sale
                        </Button>
                        <Button
                          size="lg"
                          variant="soft-danger"
                          onClick={openAbandon}
                          disabled={pos.state.busy()}
                        >
                          Abandon pending
                        </Button>
                      </div>
                    </div>
                  )}
                </Show>
                <div class="text-sm font-extrabold tracking-[0.1em] text-ink-muted uppercase">
                  Item
                </div>
                <div class="mt-1">
                  <For each={sale().items}>
                    {(item) => (
                      <div class="flex justify-between gap-2 border-b border-line py-1.5 last:border-0">
                        <div class="min-w-0">
                          <div class="truncate text-sm font-bold text-ink">
                            {item.name}
                          </div>
                          <div class="text-sm text-ink-muted">
                            {item.unitName} × {item.quantity} ·{" "}
                            {formatRupiah(item.unitPrice)}
                          </div>
                        </div>
                        <div class="shrink-0 font-mono text-sm font-semibold text-ink tabular-nums">
                          {formatRupiah(
                            item.quantity * item.unitPrice - item.discount,
                          )}
                        </div>
                      </div>
                    )}
                  </For>
                </div>

                <div class="mt-3 text-sm font-extrabold tracking-[0.1em] text-ink-muted uppercase">
                  Pembayaran
                </div>
                <div class="mt-1">
                  <For each={sale().payments}>
                    {(payment) => (
                      <div>
                        <div class="flex justify-between gap-2 text-sm">
                          <span class="font-semibold text-ink-secondary">
                            {paymentMethodLabels[payment.method]}
                          </span>
                          <span class="font-mono font-semibold text-ink tabular-nums">
                            {formatRupiah(payment.amount)}
                          </span>
                        </div>
                        <Show when={payment.reference}>
                          <div class="truncate text-sm text-ink-muted">
                            Ref: {payment.reference}
                          </div>
                        </Show>
                      </div>
                    )}
                  </For>
                  <Show when={(sale().outstanding ?? 0) > 0}>
                    <div class="mt-1 flex justify-between gap-2 border-t border-line pt-1 text-sm text-danger">
                      <span class="font-semibold">Sisa hutang</span>
                      <span class="font-mono font-semibold tabular-nums">
                        {formatRupiah(sale().outstanding ?? 0)}
                      </span>
                    </div>
                  </Show>
                  <Show when={sale().change > 0}>
                    <div class="mt-1 flex justify-between gap-2 border-t border-line pt-1 text-sm">
                      <span class="font-semibold text-ink-secondary">
                        Kembalian
                      </span>
                      <span class="font-mono font-semibold text-ink tabular-nums">
                        {formatRupiah(sale().change)}
                      </span>
                    </div>
                  </Show>
                </div>

                <div class="mt-2 flex items-baseline justify-between gap-2 border-t border-line-strong pt-2">
                  <span class="text-sm font-extrabold text-ink">Total</span>
                  <span class="font-mono text-lg font-extrabold text-ink tabular-nums">
                    {formatRupiah(sale().total)}
                  </span>
                </div>

                <Show when={sale().refundedAmount > 0}>
                  <div class="mt-1 flex justify-between gap-2 text-sm">
                    <span class="font-semibold text-ink-secondary">
                      Total retur
                    </span>
                    <span class="font-mono font-semibold text-warning tabular-nums">
                      {formatRupiah(sale().refundedAmount)}
                    </span>
                  </div>
                  <div class="mt-1 space-y-1">
                    <For each={sale().returns}>
                      {(saleReturn) => (
                        <div class="rounded-[6px] bg-subtle px-2 py-1 text-sm">
                          <div class="flex justify-between gap-2">
                            <span class="font-mono font-semibold text-ink">
                              {saleReturn.returnNo}
                            </span>
                            <span class="font-mono font-semibold text-ink tabular-nums">
                              {formatRupiah(Number(saleReturn.totalRefund))}
                            </span>
                          </div>
                          <div class="text-ink-muted">
                            {saleReturn.reason}
                            {saleReturn.refundMethod
                              ? ` · ${paymentMethodLabels[saleReturn.refundMethod]}`
                              : ""}
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={sale().status === "VOIDED"}>
                  <p class="mt-2 rounded-[6px] bg-danger-soft px-2.5 py-1.5 text-sm font-semibold text-danger">
                    Transaksi void
                    {sale().voidReason ? `: ${sale().voidReason}` : "."} Audit
                    void tersimpan pada log.
                  </p>
                </Show>
                <Show when={sale().mirrorRefreshPending}>
                  <p class="mt-2 rounded-[6px] bg-warning-soft px-2.5 py-1.5 text-sm font-semibold text-warning">
                    Data retur/void server belum dimuat ulang. Riwayat akan
                    mencoba lagi saat halaman ini dibuka.
                  </p>
                </Show>
                <Show when={sale().flaggedForReview}>
                  <p class="mt-2 rounded-[6px] bg-info-soft px-2.5 py-1.5 text-sm font-semibold text-info">
                    Masa tenggang: transaksi ditandai untuk ditinjau.
                  </p>
                </Show>
              </div>

              <div class="shrink-0 border-t border-line bg-subtle p-3">
                <div class="grid grid-cols-2 gap-1.5">
                  <Show when={canAct(sale())}>
                    <Button
                      size="lg"
                      title="Retur barang dari penjualan ini"
                      onClick={() => void openReturn()}
                    >
                      <RotateCcw size={14} /> Retur
                    </Button>
                  </Show>
                  <Show when={canVoid(sale())}>
                    <Button
                      size="lg"
                      variant="soft-danger"
                      title="Void penjualan tanpa pembayaran/retur"
                      onClick={openVoid}
                    >
                      <Ban size={14} /> Void
                    </Button>
                  </Show>
                  <Button
                    size="lg"
                    title="Cetak ulang struk"
                    onClick={() => void openReprint()}
                  >
                    <Printer size={14} /> Cetak
                  </Button>
                  <Button size="lg" onClick={() => pos.actions.go("SELL")}>
                    Kembali ke Jual
                  </Button>
                </div>

                <Show when={notice()}>
                  <p
                    role="status"
                    class="mt-2 text-center text-sm font-bold text-success"
                  >
                    {notice()}
                  </p>
                </Show>
                <Show when={actionNotice()}>
                  <p
                    role="status"
                    class="mt-2 text-center text-sm font-bold text-success"
                  >
                    {actionNotice()}
                  </p>
                </Show>
              </div>
            </>
          )}
        </Show>
      </aside>

      <Modal
        open={reprintOpen()}
        onOpenChange={(open) => {
          setReprintOpen(open);
          if (!open) {
            setReprintReceipt(null);
            setReprintFor(null);
          }
        }}
        title="Cetak ulang struk"
        description={selected()?.invoiceNo ?? selected()?.localNo}
        size="sm"
      >
        <div class="flex justify-center">
          <Show when={selected()}>
            {(sale) => (
              <ReceiptPreview
                sale={sale()}
                receipt={currentReprintReceipt()?.receipt}
                paperSize={
                  currentReprintReceipt()?.receipt.receiptSettings.paperSize ??
                  pos.state.settings().paperSize
                }
              />
            )}
          </Show>
        </div>
        <div class="mt-3 flex flex-col items-center gap-1.5">
          <Button
            variant="primary"
            size="lg"
            onClick={() => void printSelected()}
          >
            <Printer size={15} /> Siapkan struk
          </Button>
        </div>
      </Modal>

      <Modal
        open={returnOpen()}
        onOpenChange={(open) => {
          setReturnOpen(open);
          if (!open) {
            setActionError(null);
            pos.actions.clearError();
          }
        }}
        title="Retur penjualan"
        description={selected()?.invoiceNo ?? selected()?.localNo}
        size="md"
      >
        <Show when={selected()}>
          {(sale) => (
            <form onSubmit={(event) => void submitReturn(event)}>
              <Show when={pendingReturnView()}>
                <div class="mb-3 rounded-[6px] bg-warning-soft px-2.5 py-1.5 text-sm font-semibold text-warning">
                  Retur tertunda tersimpan di perangkat. Form dibekukan agar
                  retry memakai payload yang sama; muat ulang penjualan untuk
                  memeriksa server.
                </div>
              </Show>
              <div class="text-sm font-extrabold tracking-[0.1em] text-ink-muted uppercase">
                Item
              </div>
              <div class="mt-1">
                <For each={sale().items}>
                  {(item) => (
                    <Show when={remainingQty(sale(), item) > 0}>
                      <div class="flex items-center justify-between gap-2 border-b border-line py-2 last:border-0">
                        <div class="min-w-0">
                          <div class="truncate text-sm font-bold text-ink">
                            {item.name}
                          </div>
                          <div class="text-sm text-ink-muted">
                            {item.unitName} · sisa {remainingQty(sale(), item)}
                          </div>
                        </div>
                        <input
                          type="number"
                          inputmode="decimal"
                          min="0"
                          max={remainingQty(sale(), item)}
                          step="0.001"
                          aria-label={`Jumlah retur ${item.name}`}
                          value={returnQty()[item.id] ?? "0"}
                          disabled={
                            Boolean(pendingReturnView()) || pendingLoading()
                          }
                          onInput={(event) =>
                            setReturnQty((current) => ({
                              ...current,
                              [item.id]: event.currentTarget.value,
                            }))
                          }
                          class="h-11 w-28 rounded-[6px] border border-line-control bg-surface px-2 text-right font-mono text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-55"
                        />
                      </div>
                    </Show>
                  )}
                </For>
              </div>

              <label
                for="return-reason"
                class="mt-3 block text-sm font-bold text-ink-secondary"
              >
                Alasan retur
              </label>
              <textarea
                id="return-reason"
                aria-label="Alasan retur"
                rows={2}
                value={returnReason()}
                disabled={Boolean(pendingReturnView()) || pendingLoading()}
                onInput={(event) => setReturnReason(event.currentTarget.value)}
                class="mt-1 w-full rounded-[6px] border border-line-control bg-surface px-2 py-1.5 text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-55"
              />

              <label
                for="return-method"
                class="mt-3 block text-sm font-bold text-ink-secondary"
              >
                Metode refund
              </label>
              <select
                id="return-method"
                aria-label="Metode refund"
                value={returnMethod()}
                disabled={Boolean(pendingReturnView()) || pendingLoading()}
                onChange={(event) =>
                  setReturnMethod(event.currentTarget.value as PaymentRail)
                }
                class="mt-1 h-11 w-full rounded-[6px] border border-line-control bg-surface px-2 text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20 disabled:opacity-55"
              >
                <option value="CASH" disabled={!hasOpenShift()}>
                  Tunai (butuh shift terbuka)
                </option>
                <option value="QRIS">QRIS</option>
                <option value="DEBIT">Debit</option>
                <option value="TRANSFER">Transfer</option>
              </select>

              <Show when={!hasOpenShift()}>
                <p class="mt-2 rounded-[6px] bg-warning-soft px-2.5 py-1.5 text-sm font-semibold text-warning">
                  Retur membutuhkan shift OWNER/ADMIN yang terbuka di perangkat
                  ini. Buka shift terlebih dahulu.
                </p>
              </Show>

              <Show when={typedActionError()}>
                <p
                  role="alert"
                  class="mt-2 rounded-[6px] bg-danger-soft px-2.5 py-1.5 text-sm font-bold text-danger"
                >
                  {typedActionError()}
                </p>
              </Show>

              <div class="mt-4 flex flex-wrap justify-end gap-1.5">
                <Button
                  size="lg"
                  onClick={() => setReturnOpen(false)}
                  disabled={pos.state.busy()}
                >
                  Batal
                </Button>
                <Show when={pendingReturnView()}>
                  <Button
                    size="lg"
                    onClick={() => void refreshPendingReturn()}
                    disabled={pos.state.busy()}
                  >
                    Refresh sale
                  </Button>
                  <Button
                    size="lg"
                    variant="soft-danger"
                    onClick={openAbandon}
                    disabled={pos.state.busy()}
                  >
                    Abandon pending
                  </Button>
                </Show>
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={
                    pos.state.busy() || pendingLoading() || !hasOpenShift()
                  }
                >
                  {pendingReturnView()
                    ? "Retry pending return"
                    : "Simpan retur"}
                </Button>
              </div>
            </form>
          )}
        </Show>
      </Modal>

      <Modal
        open={abandonOpen()}
        onOpenChange={(open) => {
          setAbandonOpen(open);
          if (!open) {
            setActionError(null);
            pos.actions.clearError();
          }
        }}
        title="Abandon pending return"
        description={selected()?.invoiceNo ?? selected()?.localNo}
        size="sm"
      >
        <p class="rounded-[6px] bg-danger-soft px-2.5 py-2 text-sm font-semibold text-danger">
          Peringatan: upaya retur sebelumnya mungkin masih diproses server.
          Abandon hanya membuang retur tertunda di perangkat ini dan dapat
          membuat refund ganda jika upaya sebelumnya tetap berhasil.
        </p>
        <Show when={typedActionError()}>
          <p
            role="alert"
            class="mt-2 rounded-[6px] bg-danger-soft px-2.5 py-1.5 text-sm font-bold text-danger"
          >
            {typedActionError()}
          </p>
        </Show>
        <div class="mt-4 flex justify-end gap-1.5">
          <Button
            size="lg"
            onClick={() => setAbandonOpen(false)}
            disabled={pos.state.busy()}
          >
            Batal
          </Button>
          <Button
            variant="danger"
            size="lg"
            onClick={() => void confirmAbandon()}
            disabled={pos.state.busy()}
          >
            Abandon pending
          </Button>
        </div>
      </Modal>

      <Modal
        open={voidOpen()}
        onOpenChange={(open) => {
          setVoidOpen(open);
          if (!open) {
            setActionError(null);
            pos.actions.clearError();
          }
        }}
        title="Void penjualan"
        description={selected()?.invoiceNo ?? selected()?.localNo}
        size="sm"
      >
        <Show when={selected()}>
          {(sale) => (
            <form onSubmit={(event) => void submitVoid(event)}>
              <p class="text-sm font-semibold text-ink-secondary">
                Void hanya berlaku untuk penjualan tanpa pembayaran dan tanpa
                retur. Transaksi ini akan ditandai VOID dan stok dikembalikan
                oleh server.
              </p>
              <label
                for="void-reason"
                class="mt-3 block text-sm font-bold text-ink-secondary"
              >
                Alasan void
              </label>
              <textarea
                id="void-reason"
                aria-label="Alasan void"
                rows={2}
                value={voidReason()}
                onInput={(event) => setVoidReason(event.currentTarget.value)}
                class="mt-1 w-full rounded-[6px] border border-line-control bg-surface px-2 py-1.5 text-sm font-semibold text-ink outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
              />
              <p class="mt-2 text-sm text-ink-muted">
                {sale().invoiceNo ?? sale().localNo}
              </p>

              <Show when={!hasOpenShift()}>
                <p class="mt-2 rounded-[6px] bg-warning-soft px-2.5 py-1.5 text-sm font-semibold text-warning">
                  Void membutuhkan shift OWNER/ADMIN yang terbuka di perangkat
                  ini. Buka shift terlebih dahulu.
                </p>
              </Show>

              <Show when={typedActionError()}>
                <p
                  role="alert"
                  class="mt-2 rounded-[6px] bg-danger-soft px-2.5 py-1.5 text-sm font-bold text-danger"
                >
                  {typedActionError()}
                </p>
              </Show>

              <div class="mt-4 flex justify-end gap-1.5">
                <Button
                  size="lg"
                  onClick={() => setVoidOpen(false)}
                  disabled={pos.state.busy()}
                >
                  Batal
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  size="lg"
                  disabled={pos.state.busy() || !hasOpenShift()}
                >
                  Void transaksi
                </Button>
              </div>
            </form>
          )}
        </Show>
      </Modal>
    </div>
  );
}
