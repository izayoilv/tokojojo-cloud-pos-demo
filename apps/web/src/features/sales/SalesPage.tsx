import { createQuery, useQueryClient } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Modal,
  PageHeader,
  Panel,
  PanelBody,
  PanelHeader,
  SearchInput,
  Select,
  Table,
  TableSkeleton,
  TableWrap,
  Td,
  Textarea,
  Th,
  useToast,
} from "@tokojojo/ui";
import { Printer, RefreshCcw, ShieldAlert } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import { canReverseSales } from "../../app/rbac";
import { AppError, errorMessage } from "../../data/graphql/errors";
import {
  clearReturnIntents,
  deleteReturnIntent,
  invalidateMutation,
  isUnknownOutcome,
  loadReturnIntents,
  onKeyedIntentsReset,
  parseReturnQuantity,
  preselectRefundMethod,
  saveReturnIntent,
} from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { PaymentMethod, Sale } from "../../data/types";
import { saleTotals } from "../../lib/calc";
import {
  moneyCompare,
  moneyToNumber,
  quantityCompare,
  quantitySubtract,
} from "../../lib/decimal";
import { formatDateTime, formatRupiah } from "../../lib/format";
import { buildReceiptHtml, printReceipt } from "./receiptPrint";

const statusLabel: Record<Sale["status"], string> = {
  COMPLETED: "Selesai",
  PARTIAL_RETURN: "Retur sebagian",
  RETURNED: "Dikembalikan",
  VOIDED: "Void",
};

const statusTone = (status: Sale["status"]) =>
  status === "COMPLETED"
    ? "success"
    : status === "PARTIAL_RETURN"
      ? "warning"
      : status === "VOIDED"
        ? "danger"
        : "neutral";

const methodTone = (method: string) =>
  method === "TUNAI"
    ? "success"
    : method === "QRIS"
      ? "info"
      : method === "HUTANG"
        ? "warning"
        : "violet";

function returnIntentFingerprint(input: {
  saleId: string;
  items: Array<{ saleItemId: string; qty: string }>;
  reason: string;
  refundMethod: PaymentMethod | null;
}): string {
  return JSON.stringify({
    saleId: input.saleId,
    items: [...input.items].sort((left, right) =>
      left.saleItemId.localeCompare(right.saleItemId),
    ),
    reason: input.reason.trim(),
    refundMethod: input.refundMethod ?? null,
  });
}

function parseShiftCash(
  raw: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    return {
      ok: false,
      error: "Masukkan nominal rupiah bulat non-negatif.",
    };
  }
  const value = moneyToNumber(text);
  if (!Number.isSafeInteger(value)) {
    return {
      ok: false,
      error: "Nominal rupiah terlalu besar.",
    };
  }
  return { ok: true, value };
}

export function SalesPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [search, setSearch] = createSignal("");
  const [method, setMethod] = createSignal("SEMUA");
  const [status, setStatus] = createSignal("SEMUA");
  const [selected, setSelected] = createSignal<Sale | null>(null);
  const [returnOpen, setReturnOpen] = createSignal(false);
  const [returnQuantities, setReturnQuantities] = createSignal<
    Record<string, string>
  >({});
  const [returnErrors, setReturnErrors] = createSignal<Record<string, string>>(
    {},
  );
  const [returnRefundMethod, setReturnRefundMethod] =
    createSignal<PaymentMethod | null>(null);
  const [returnReason, setReturnReason] = createSignal("");
  const [returnError, setReturnError] = createSignal("");
  const [voidOpen, setVoidOpen] = createSignal(false);
  const [voidReason, setVoidReason] = createSignal("");
  const [voidError, setVoidError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [shiftSaving, setShiftSaving] = createSignal(false);
  const [openShiftCash, setOpenShiftCash] = createSignal("");
  const [openShiftError, setOpenShiftError] = createSignal("");
  const [closeShiftOpen, setCloseShiftOpen] = createSignal(false);
  const [closeShiftActual, setCloseShiftActual] = createSignal("");
  const [closeShiftError, setCloseShiftError] = createSignal("");

  const intentUserId = () => auth.user()?.id ?? null;
  const returnIntents = loadReturnIntents(intentUserId());
  onCleanup(onKeyedIntentsReset(() => returnIntents.clear()));
  createEffect(
    on(
      intentUserId,
      (next, previous) => {
        if (previous !== undefined) clearReturnIntents(previous);
        returnIntents.clear();
        for (const [saleId, intent] of loadReturnIntents(next)) {
          returnIntents.set(saleId, intent);
        }
      },
      { defer: true },
    ),
  );

  const salesQuery = createQuery(() => ({
    queryKey: queryKeys.sales(auth.user()?.id),
    queryFn: () => repository.listSales(),
    enabled: can(auth.user()?.role, "sales:read"),
  }));
  const settingsQuery = createQuery(() => ({
    queryKey: queryKeys.settings(auth.user()?.id),
    queryFn: () => repository.getSettings(),
    enabled: can(auth.user()?.role, "settings:read"),
  }));
  const canReadShifts = () => can(auth.user()?.role, "shifts:read");
  const canWriteShifts = () => can(auth.user()?.role, "shifts:write");
  const currentShiftQuery = createQuery(() => ({
    queryKey: queryKeys.currentShift(auth.user()?.id),
    queryFn: () => repository.currentShift(),
    enabled: canReadShifts(),
  }));
  const shiftsQuery = createQuery(() => ({
    queryKey: queryKeys.shifts(auth.user()?.id),
    queryFn: () => repository.listShifts(),
    enabled: canReadShifts(),
  }));
  createEffect(() => {
    if (currentShiftQuery.data) setOpenShiftError("");
  });
  createEffect(() => {
    if (!currentShiftQuery.isPending && !currentShiftQuery.data) {
      setCloseShiftOpen(false);
      setCloseShiftActual("");
      setCloseShiftError("");
    }
  });

  const sales = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (salesQuery.data ?? []).filter((sale) => {
      const matchesSearch =
        !needle ||
        sale.number.toLowerCase().includes(needle) ||
        sale.cashier.toLowerCase().includes(needle);
      const matchesMethod = method() === "SEMUA" || sale.method === method();
      const matchesStatus = status() === "SEMUA" || sale.status === status();
      return matchesSearch && matchesMethod && matchesStatus;
    });
  });

  const canVoid = () =>
    auth.user() ? canReverseSales(auth.user()!.role) : false;

  const invalidateSales = async () => {
    await invalidateMutation(queryClient, auth.user()?.id, "voidSale");
  };

  const invalidateShifts = async (mutation: "openShift" | "closeShift") => {
    await invalidateMutation(queryClient, auth.user()?.id, mutation);
  };

  const openShift = async () => {
    if (shiftSaving()) return;
    const parsed = parseShiftCash(openShiftCash());
    if (!parsed.ok) {
      setOpenShiftError(parsed.error);
      return;
    }
    setShiftSaving(true);
    setOpenShiftError("");
    try {
      await repository.openShift(parsed.value);
      await invalidateShifts("openShift");
      setOpenShiftCash("");
      toast.notify("Shift kasir dibuka.", "success");
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateShifts("openShift");
        setOpenShiftError(
          `${errorMessage(caught, "Shift gagal dibuka.")} Status shift dimuat ulang.`,
        );
      } else if (caught instanceof AppError && caught.code === "CONFLICT") {
        await invalidateShifts("openShift");
        const message =
          "Anda sudah memiliki shift terbuka. Status shift dimuat ulang.";
        setOpenShiftError(message);
        toast.notify(message, "warning");
      } else {
        setOpenShiftError(errorMessage(caught, "Shift gagal dibuka."));
      }
    } finally {
      setShiftSaving(false);
    }
  };

  const openCloseShift = () => {
    setOpenShiftError("");
    setCloseShiftActual("");
    setCloseShiftError("");
    setCloseShiftOpen(true);
  };

  const submitCloseShift = async () => {
    const shift = currentShiftQuery.data;
    if (!shift || shiftSaving()) return;
    const parsed = parseShiftCash(closeShiftActual());
    if (!parsed.ok) {
      setCloseShiftError(parsed.error);
      return;
    }
    setShiftSaving(true);
    setCloseShiftError("");
    try {
      const closed = await repository.closeShift(shift.id, parsed.value);
      setCloseShiftOpen(false);
      setCloseShiftActual("");
      setCloseShiftError("");
      await invalidateShifts("closeShift");
      const expected =
        closed.expectedCash === null
          ? ""
          : ` · kas seharusnya ${formatRupiah(closed.expectedCash)}`;
      toast.notify(
        `Shift ditutup · kas aktual ${formatRupiah(
          closed.actualCash ?? parsed.value,
        )}${expected}`,
        "success",
      );
    } catch (caught) {
      if (
        isUnknownOutcome(caught) ||
        (caught instanceof AppError &&
          (caught.code === "SHIFT_CLOSED" ||
            caught.code === "SHIFT_NOT_FOUND" ||
            caught.code === "INVALID_SHIFT"))
      ) {
        await invalidateShifts("closeShift");
        setCloseShiftOpen(false);
        setCloseShiftActual("");
        setCloseShiftError("");
        toast.notify(
          `${errorMessage(caught, "Shift gagal ditutup.")} Status shift dimuat ulang.`,
          "warning",
        );
      } else {
        setCloseShiftError(errorMessage(caught, "Shift gagal ditutup."));
      }
    } finally {
      setShiftSaving(false);
    }
  };

  const reprint = (sale: Sale) => {
    printReceipt(
      buildReceiptHtml(sale, settingsQuery.data?.name ?? "TOKO JOJO"),
    );
  };

  const openReturn = (sale: Sale) => {
    setReturnQuantities(
      Object.fromEntries(
        sale.items
          .filter((item) => quantityCompare(item.remainingQuantity ?? 0, 0) > 0)
          .map((item) => [item.id, ""]),
      ),
    );
    setReturnErrors({});
    setReturnRefundMethod(preselectRefundMethod(sale.payments));
    setReturnReason("");
    setReturnError("");
    setReturnOpen(true);
  };

  const closeReturn = () => {
    setReturnOpen(false);
    setReturnError("");
  };

  const remainingFor = (item: Sale["items"][number]) =>
    item.remainingQuantity ?? quantitySubtract(item.quantity, item.returned);

  const setReturnQuantity = (item: Sale["items"][number], quantity: string) => {
    setReturnQuantities((current) => ({
      ...current,
      [item.id]: quantity,
    }));
    if (!quantity.trim()) {
      setReturnErrors((current) => ({ ...current, [item.id]: "" }));
      return;
    }
    const parsed = parseReturnQuantity(quantity, remainingFor(item));
    setReturnErrors((current) => ({
      ...current,
      [item.id]: parsed.ok ? "" : parsed.error,
    }));
  };

  const submitReturn = async () => {
    const sale = selected();
    if (!sale || saving()) return;

    const nextErrors: Record<string, string> = {};
    const items: Array<{ saleItemId: string; qty: string }> = [];

    for (const item of sale.items) {
      const raw = returnQuantities()[item.id] ?? "";
      if (!raw.trim() || /^0+(\.0{1,3})?$/.test(raw.trim())) continue;

      const parsed = parseReturnQuantity(raw, remainingFor(item));
      if (!parsed.ok) {
        nextErrors[item.id] = parsed.error;
        continue;
      }
      items.push({ saleItemId: item.id, qty: parsed.qty });
    }

    setReturnErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    if (items.length === 0) {
      setReturnError("Pilih minimal satu barang untuk diretur.");
      return;
    }

    const refundMethod =
      (sale.payments?.length ?? 0) > 0 ? returnRefundMethod() : null;
    const reason = returnReason().trim();
    const fingerprint = returnIntentFingerprint({
      saleId: sale.id,
      items,
      reason,
      refundMethod,
    });
    const previousIntent = returnIntents.get(sale.id);
    const clientReturnId =
      previousIntent?.fingerprint === fingerprint
        ? previousIntent.id
        : crypto.randomUUID();
    const nextIntent = { id: clientReturnId, fingerprint };
    returnIntents.set(sale.id, nextIntent);
    saveReturnIntent(intentUserId(), sale.id, nextIntent);

    setSaving(true);
    setReturnError("");
    try {
      const result = await repository.createSaleReturn({
        clientReturnId,
        saleId: sale.id,
        items,
        reason,
        refundMethod,
      });
      returnIntents.delete(sale.id);
      deleteReturnIntent(intentUserId(), sale.id);
      await invalidateSales();
      let netTotal: number | undefined;
      try {
        const refreshed = await salesQuery.refetch();
        netTotal = refreshed.data?.find(
          (entry) => entry.id === sale.id,
        )?.netTotal;
      } catch {
        netTotal = undefined;
      }
      setReturnOpen(false);
      setSelected(null);
      toast.notify(
        netTotal === undefined
          ? `Retur ${result.returnNo}: refund ${formatRupiah(result.totalRefund)}.`
          : `Retur ${result.returnNo}: refund ${formatRupiah(
              result.totalRefund,
            )} · total bersih ${formatRupiah(netTotal)}.`,
        "warning",
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateSales();
        setReturnError(
          `${caught.message} Data penjualan dimuat ulang; periksa retur sebelum mengirim ulang.`,
        );
      } else {
        if (caught instanceof Error && "code" in caught) {
          await invalidateSales();
        }
        if (caught instanceof AppError && caught.code === "SHIFT_NOT_FOUND") {
          await invalidateShifts("openShift");
          setReturnError(
            "Shift kasir belum dibuka untuk retur tunai. Buka shift di panel Shift kasir, atau pilih metode refund non-tunai.",
          );
        } else {
          setReturnError(errorMessage(caught, "Retur gagal disimpan."));
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const openVoid = () => {
    setVoidReason("");
    setVoidError("");
    setVoidOpen(true);
  };

  const submitVoid = async () => {
    const sale = selected();
    if (!sale || saving()) return;

    setSaving(true);
    try {
      await repository.voidSale(sale.id, voidReason());
      await invalidateSales();
      setVoidOpen(false);
      setSelected(null);
      toast.notify("Transaksi di-void dan stok dikembalikan.", "danger");
    } catch (caught) {
      if (isUnknownOutcome(caught)) await invalidateSales();
      setVoidError(
        caught instanceof Error ? caught.message : "Void gagal disimpan.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Transaksi dari POS"
        title="Penjualan"
        subtitle="Riwayat transaksi, pembayaran, retur, dan void."
      />

      <Show when={canReadShifts()}>
        <Panel class="mb-4">
          <PanelHeader
            title="Shift kasir"
            description="Buka shift sebelum menerima retur tunai, lalu tutup dengan menghitung kas aktual."
          />
          <PanelBody class="space-y-4">
            <Show
              when={!currentShiftQuery.isError}
              fallback={
                <ErrorState
                  message="Status shift tidak dapat dimuat."
                  onRetry={() => void currentShiftQuery.refetch()}
                />
              }
            >
              <Show
                when={!currentShiftQuery.isPending}
                fallback={
                  <p class="text-sm text-ink-muted">Memuat status shift…</p>
                }
              >
                <Show
                  when={currentShiftQuery.data}
                  fallback={
                    <div class="space-y-3">
                      <p class="text-sm text-ink-secondary">
                        Belum ada shift terbuka untuk{" "}
                        {auth.user()?.name ?? "pengguna ini"}.
                      </p>
                      <Show when={canWriteShifts()}>
                        <div class="flex flex-wrap items-end gap-3">
                          <div class="w-full max-w-56">
                            <Field label="Kas awal">
                              <Input
                                type="number"
                                min="0"
                                step="1"
                                inputmode="numeric"
                                placeholder="0"
                                aria-label="Kas awal shift"
                                value={openShiftCash()}
                                onInput={(event) => {
                                  setOpenShiftCash(event.currentTarget.value);
                                  setOpenShiftError("");
                                }}
                              />
                            </Field>
                          </div>
                          <Button
                            variant="primary"
                            loading={shiftSaving()}
                            onClick={() => void openShift()}
                          >
                            Buka shift
                          </Button>
                        </div>
                        <Show when={openShiftError()}>
                          <p
                            role="alert"
                            class="text-xs font-semibold text-danger"
                          >
                            {openShiftError()}
                          </p>
                        </Show>
                      </Show>
                    </div>
                  }
                >
                  {(shift) => (
                    <div class="flex flex-wrap items-start justify-between gap-3">
                      <div class="space-y-1 text-sm">
                        <div class="flex flex-wrap items-center gap-2">
                          <Badge tone="success">Buka</Badge>
                          <b class="text-ink">{shift().userName}</b>
                        </div>
                        <div class="text-xs text-ink-muted">
                          Dibuka {formatDateTime(shift().openedAt)} · kas awal{" "}
                          {formatRupiah(shift().openingCash)}
                          <Show when={shift().source === "OFFLINE"}>
                            {" "}
                            · shift offline
                          </Show>
                        </div>
                      </div>
                      <Show when={canWriteShifts()}>
                        <Show
                          when={shift().source === "ONLINE"}
                          fallback={
                            <p class="max-w-64 text-xs text-ink-muted">
                              Shift offline harus ditutup dari perangkat POS.
                            </p>
                          }
                        >
                          <Button
                            size="sm"
                            variant="soft-danger"
                            onClick={openCloseShift}
                          >
                            Tutup shift
                          </Button>
                        </Show>
                      </Show>
                    </div>
                  )}
                </Show>
              </Show>
            </Show>

            <Show when={!shiftsQuery.isError}>
              <Show when={(shiftsQuery.data?.length ?? 0) > 0}>
                <div class="border-t border-line pt-4">
                  <div class="mb-2 text-xs font-semibold text-ink-muted">
                    Riwayat shift terbaru
                  </div>
                  <ul class="divide-y divide-line rounded-[8px] border border-line">
                    <For each={(shiftsQuery.data ?? []).slice(0, 5)}>
                      {(shift) => (
                        <li class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                          <div class="min-w-0">
                            <b class="text-ink">{shift.userName}</b>
                            <div class="text-xs text-ink-muted">
                              {formatDateTime(shift.openedAt)} · kas awal{" "}
                              {formatRupiah(shift.openingCash)}
                            </div>
                          </div>
                          <div class="text-right text-xs text-ink-muted">
                            <Badge
                              tone={
                                shift.status === "OPEN" ? "success" : "neutral"
                              }
                            >
                              {shift.status === "OPEN" ? "Buka" : "Tutup"}
                            </Badge>
                            <Show when={shift.expectedCash !== null}>
                              <div>
                                Seharusnya {formatRupiah(shift.expectedCash!)}
                              </div>
                            </Show>
                            <Show when={shift.actualCash !== null}>
                              <div>
                                Aktual {formatRupiah(shift.actualCash!)}
                              </div>
                            </Show>
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
            </Show>
          </PanelBody>
        </Panel>
      </Show>

      <Panel>
        <div class="border-b border-line p-4">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_180px_180px]">
            <SearchInput
              aria-label="Cari penjualan"
              placeholder="Cari invoice atau kasir..."
              value={search()}
              onInput={(event) => setSearch(event.currentTarget.value)}
            />
            <Select
              value={method()}
              onChange={(event) => setMethod(event.currentTarget.value)}
              aria-label="Filter metode"
            >
              <option value="SEMUA">Semua metode</option>
              <option value="TUNAI">Tunai</option>
              <option value="QRIS">QRIS</option>
              <option value="DEBIT">Debit</option>
              <option value="HUTANG">Hutang</option>
            </Select>
            <Select
              value={status()}
              onChange={(event) => setStatus(event.currentTarget.value)}
              aria-label="Filter status"
            >
              <option value="SEMUA">Semua status</option>
              <option value="COMPLETED">Selesai</option>
              <option value="PARTIAL_RETURN">Retur sebagian</option>
              <option value="RETURNED">Dikembalikan</option>
              <option value="VOIDED">Void</option>
            </Select>
          </div>
        </div>

        <Show
          when={!salesQuery.isError}
          fallback={
            <ErrorState
              message="Penjualan tidak dapat dimuat."
              onRetry={() => void salesQuery.refetch()}
            />
          }
        >
          <Show
            when={!salesQuery.isPending}
            fallback={<TableSkeleton rows={8} cols={6} />}
          >
            <Show
              when={sales().length > 0}
              fallback={
                <EmptyState
                  title="Belum ada transaksi"
                  description="Transaksi POS yang tersinkron akan muncul di sini."
                />
              }
            >
              <TableWrap>
                <Table class="min-w-[960px]">
                  <thead>
                    <tr>
                      <Th>Invoice</Th>
                      <Th>Waktu</Th>
                      <Th>Kasir</Th>
                      <Th>Metode</Th>
                      <Th align="right">Total</Th>
                      <Th>Status</Th>
                      <Th align="center">Aksi</Th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={sales()}>
                      {(sale) => (
                        <tr class="hover:bg-hover">
                          <Td class="font-mono text-xs">{sale.number}</Td>
                          <Td>{formatDateTime(sale.time)}</Td>
                          <Td>{sale.cashier}</Td>
                          <Td>
                            <Badge tone={methodTone(sale.method)}>
                              {sale.method}
                            </Badge>
                          </Td>
                          <Td align="right">
                            <b>{formatRupiah(saleTotals(sale).grandTotal)}</b>
                          </Td>
                          <Td>
                            <Badge tone={statusTone(sale.status)}>
                              {statusLabel[sale.status]}
                            </Badge>
                          </Td>
                          <Td align="center">
                            <Button size="sm" onClick={() => setSelected(sale)}>
                              Detail
                            </Button>
                          </Td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </Table>
              </TableWrap>
            </Show>
          </Show>
        </Show>
      </Panel>

      <Drawer
        open={selected() !== null && !returnOpen() && !voidOpen()}
        onOpenChange={(open) => !open && setSelected(null)}
        title={`Invoice ${selected()?.number ?? ""}`}
        description={`${selected()?.cashier ?? ""} · ${selected() ? formatDateTime(selected()!.time) : ""}`}
        footer={
          <>
            <Button
              size="sm"
              onClick={() => {
                const sale = selected();
                if (sale) reprint(sale);
              }}
            >
              <Printer size={14} /> Cetak ulang
            </Button>
            <Show
              when={
                canVoid() &&
                (selected()?.status === "COMPLETED" ||
                  selected()?.status === "PARTIAL_RETURN")
              }
            >
              <Button
                size="sm"
                onClick={() => {
                  const sale = selected();
                  if (sale) openReturn(sale);
                }}
              >
                <RefreshCcw size={14} /> Retur
              </Button>
            </Show>
            <Show
              when={
                canVoid() &&
                selected()?.status === "COMPLETED" &&
                selected() !== null &&
                selected()!.paid !== null &&
                moneyCompare(selected()!.paid!, 0) === 0
              }
            >
              <Button size="sm" variant="soft-danger" onClick={openVoid}>
                <ShieldAlert size={14} /> Void
              </Button>
            </Show>
          </>
        }
      >
        <Show when={selected()}>
          {(sale) => (
            <div class="space-y-4">
              <div class="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <div class="text-xs text-ink-muted">Metode</div>
                  <b>{sale().method}</b>
                </div>
                <div>
                  <div class="text-xs text-ink-muted">Terminal</div>
                  <b>{sale().terminal}</b>
                </div>
                <div>
                  <div class="text-xs text-ink-muted">Status</div>
                  <b>{sale().status}</b>
                </div>
                <div>
                  <div class="text-xs text-ink-muted">Dibayar</div>
                  <b>{formatRupiah(sale().received)}</b>
                </div>
              </div>

              <div class="overflow-hidden rounded-[8px] border border-line">
                <TableWrap>
                  <Table class="min-w-[420px]">
                    <thead>
                      <tr>
                        <Th>Item</Th>
                        <Th align="right">Qty</Th>
                        <Th align="right">Harga</Th>
                        <Th align="right">Total</Th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={sale().items}>
                        {(item) => (
                          <tr>
                            <Td>
                              <b class="text-ink">{item.name}</b>
                              <div class="text-xs text-ink-muted">
                                per {item.unit}
                              </div>
                            </Td>
                            <Td align="right">
                              {item.quantity}
                              <Show
                                when={quantityCompare(item.returned, 0) > 0}
                              >
                                <div class="text-xs text-ink-muted">
                                  Diretur {item.returned}
                                </div>
                              </Show>
                            </Td>
                            <Td align="right">{formatRupiah(item.price)}</Td>
                            <Td align="right">
                              {item.subtotal === undefined
                                ? "—"
                                : formatRupiah(item.subtotal)}
                            </Td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </Table>
                </TableWrap>
              </div>

              <div class="ml-auto max-w-xs space-y-1.5 text-sm">
                <div class="flex justify-between">
                  <span class="text-ink-muted">Subtotal</span>
                  <span>{formatRupiah(saleTotals(sale()).subtotal)}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-ink-muted">Diskon</span>
                  <span>-{formatRupiah(saleTotals(sale()).discount)}</span>
                </div>
                <div class="flex justify-between border-t border-line pt-1.5 font-bold">
                  <span>Total</span>
                  <span>{formatRupiah(saleTotals(sale()).grandTotal)}</span>
                </div>
                <Show
                  when={
                    sale().totalRefund !== undefined &&
                    moneyCompare(sale().totalRefund!, 0) > 0
                  }
                >
                  <div class="flex justify-between">
                    <span class="text-ink-muted">Retur</span>
                    <span>-{formatRupiah(sale().totalRefund!)}</span>
                  </div>
                  <Show when={sale().netTotal !== undefined}>
                    <div class="flex justify-between font-bold">
                      <span>Total bersih</span>
                      <span>{formatRupiah(sale().netTotal!)}</span>
                    </div>
                  </Show>
                </Show>
              </div>
            </div>
          )}
        </Show>
      </Drawer>

      <Show when={returnOpen() && selected()}>
        {(sale) => (
          <Modal
            open
            onOpenChange={(open) => {
              if (!open) closeReturn();
            }}
            title="Retur penjualan"
            description={`${sale().number} · ${sale().cashier}`}
            footer={
              <>
                <Button onClick={closeReturn}>Batal</Button>
                <Button
                  variant="primary"
                  loading={saving()}
                  onClick={() => void submitReturn()}
                >
                  Simpan retur
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <div class="space-y-2">
                <For each={sale().items}>
                  {(item) => {
                    const remaining = () =>
                      item.remainingQuantity ??
                      quantitySubtract(item.quantity, item.returned);
                    return (
                      <Show when={quantityCompare(remaining(), 0) > 0}>
                        <div class="rounded-[6px] border border-line p-2">
                          <div class="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_90px]">
                            <div>
                              <b class="text-sm text-ink">{item.name}</b>
                              <div class="text-xs text-ink-muted">
                                Sisa {remaining()} {item.unit} · harga{" "}
                                {formatRupiah(item.price)} · diskon{" "}
                                {formatRupiah(item.discount)}/unit
                              </div>
                            </div>
                            <Input
                              aria-label={`Jumlah retur ${item.name}`}
                              type="number"
                              step="0.001"
                              min="0"
                              value={returnQuantities()[item.id] ?? ""}
                              onInput={(event) =>
                                setReturnQuantity(
                                  item,
                                  event.currentTarget.value,
                                )
                              }
                            />
                          </div>
                          <Show when={returnErrors()[item.id]}>
                            <p
                              role="alert"
                              class="mt-1 text-xs font-semibold text-danger"
                            >
                              {returnErrors()[item.id]}
                            </p>
                          </Show>
                        </div>
                      </Show>
                    );
                  }}
                </For>
              </div>
              <Show when={(sale().payments?.length ?? 0) > 0}>
                <Field label="Metode refund">
                  <Select
                    aria-label="Metode refund"
                    value={returnRefundMethod() ?? "TUNAI"}
                    onChange={(event) =>
                      setReturnRefundMethod(
                        event.currentTarget.value as PaymentMethod,
                      )
                    }
                  >
                    <option value="TUNAI">Tunai</option>
                    <option value="QRIS">QRIS</option>
                    <option value="TRANSFER">Transfer</option>
                    <option value="DEBIT">Debit</option>
                  </Select>
                </Field>
              </Show>
              <Field label="Alasan retur" required>
                <Textarea
                  value={returnReason()}
                  onInput={(event) =>
                    setReturnReason(event.currentTarget.value)
                  }
                  placeholder="Contoh: barang rusak atau salah kirim."
                />
              </Field>
              <p class="border-t border-line pt-2 text-xs text-ink-muted">
                Nilai retur dihitung server saat retur disimpan.
              </p>
              <Show when={returnError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {returnError()}
                </p>
              </Show>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={voidOpen() && selected()}>
        {(sale) => (
          <Modal
            open
            onOpenChange={(open) => {
              setVoidOpen(open);
              if (!open) setVoidError("");
            }}
            title="Void transaksi?"
            description={`${sale().number} · ${formatRupiah(saleTotals(sale()).grandTotal)}`}
            footer={
              <>
                <Button onClick={() => setVoidOpen(false)}>Batal</Button>
                <Button
                  variant="soft-danger"
                  loading={saving()}
                  onClick={() => void submitVoid()}
                >
                  Void transaksi
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <p class="text-sm text-ink-secondary">
                Void membatalkan transaksi, mengembalikan stok, dan mencatat
                pengeluaran. Tindakan ini tidak dapat dibatalkan.
              </p>
              <Field label="Alasan void" required>
                <Textarea
                  value={voidReason()}
                  onInput={(event) => setVoidReason(event.currentTarget.value)}
                  placeholder="Contoh: salah input metode pembayaran."
                />
              </Field>
              <Show when={voidError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {voidError()}
                </p>
              </Show>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={closeShiftOpen() && currentShiftQuery.data}>
        {(shift) => (
          <Modal
            open
            onOpenChange={(open) => {
              setCloseShiftOpen(open);
              if (!open) setCloseShiftError("");
            }}
            title="Tutup shift"
            description={`${shift().userName} · dibuka ${formatDateTime(shift().openedAt)}`}
            footer={
              <>
                <Button onClick={() => setCloseShiftOpen(false)}>Batal</Button>
                <Button
                  variant="primary"
                  loading={shiftSaving()}
                  onClick={() => void submitCloseShift()}
                >
                  Tutup shift
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <p class="text-sm text-ink-secondary">
                Kas seharusnya dihitung server dari kas awal, penjualan tunai,
                retur tunai, dan arus kas manual shift ini. Masukkan jumlah uang
                tunai aktual di laci kasir.
              </p>
              <Field label="Kas aktual" required>
                <Input
                  type="number"
                  min="0"
                  step="1"
                  inputmode="numeric"
                  aria-label="Kas aktual shift"
                  value={closeShiftActual()}
                  onInput={(event) => {
                    setCloseShiftActual(event.currentTarget.value);
                    setCloseShiftError("");
                  }}
                />
              </Field>
              <Show when={closeShiftError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {closeShiftError()}
                </p>
              </Show>
            </div>
          </Modal>
        )}
      </Show>

      <div id="print-area" />
    </>
  );
}
