import { For, Show } from "solid-js";

import type { PaperSize, PosSale } from "../data/types";
import type { Receipt } from "../lib/bindings/Receipt";
import { formatDate, formatTime } from "../lib/format";
import { paymentMethodLabels } from "../lib/payment";
import { formatRupiah } from "../lib/posCalc";

export function ReceiptPreview(props: {
  sale: PosSale;
  paperSize: PaperSize;
  receipt?: Receipt | null;
}) {
  const lineTotal = (quantity: number, unitPrice: number, discount: number) =>
    quantity * unitPrice - discount;

  const localNo = () =>
    props.receipt?.localNo ?? props.sale.localNo ?? props.sale.invoice;
  const invoiceNo = () =>
    props.receipt?.invoiceNo ?? props.sale.invoiceNo ?? null;
  const subtotal = () =>
    props.receipt ? Number(props.receipt.subtotal) : props.sale.subtotal;
  const discount = () =>
    props.receipt ? Number(props.receipt.discount) : props.sale.discount;
  const total = () =>
    props.receipt ? Number(props.receipt.totalAmount) : props.sale.total;
  const refunded = () =>
    props.receipt
      ? Number(props.receipt.refundedAmount)
      : props.sale.refundedAmount;
  const change = () =>
    props.receipt ? Number(props.receipt.change) : props.sale.change;
  const outstanding = () =>
    props.receipt
      ? Number(props.receipt.outstanding ?? 0)
      : (props.sale.outstanding ?? 0);
  const customer = () =>
    props.receipt?.customerName ?? props.sale.customer ?? "—";
  const payments = () =>
    props.receipt
      ? props.receipt.payments.map((payment) => ({
          method: payment.method,
          amount: Number(payment.amount),
          reference: payment.reference ?? undefined,
        }))
      : props.sale.payments;

  return (
    <div
      class={`border border-dashed border-line-strong bg-surface px-3 py-3 font-mono text-xs leading-relaxed text-ink shadow-dropdown ${
        props.paperSize === "MM58" ? "w-[224px]" : "w-[300px]"
      }`}
      aria-label={`Pratinjau struk ${props.paperSize}`}
    >
      <div class="flex flex-col items-center gap-0.5 border-b border-dashed border-line pb-2 text-center">
        <strong class="font-sans text-sm font-extrabold tracking-[0.04em]">
          TOKO JOJO
        </strong>
        <span class="text-xs text-ink-muted">
          Komp. Ruko Niaga Mas Blok A No. 12
        </span>
        <span class="text-xs text-ink-muted">Batam Centre · 0778-468899</span>
      </div>

      <Show when={props.sale.status === "VOIDED"}>
        <div class="my-1.5 border-2 border-danger py-1 text-center text-xs font-extrabold tracking-[0.08em] text-danger uppercase">
          VOID · STRUK TIDAK SAH
        </div>
      </Show>

      <div class="flex flex-col gap-0.5 border-b border-dashed border-line py-2 text-xs text-ink-muted">
        <span>No. Lokal: {localNo()}</span>
        <Show when={invoiceNo()}>
          {(invoice) => <span>Invoice: {invoice()}</span>}
        </Show>
        <span>
          {formatDate(props.sale.time)} {formatTime(props.sale.time)} WIB
        </span>
        <span>
          Kasir: {props.sale.cashier} ·{" "}
          {props.sale.shiftId.replace("SHIFT-", "Shift ")}
        </span>
      </div>

      <div class="py-1.5">
        <For each={props.sale.items}>
          {(item) => (
            <div class="flex justify-between gap-2 pt-1">
              <span class="min-w-0 break-words">
                {item.name}{" "}
                <span class="text-ink-muted">
                  ({item.unitName} × {item.quantity})
                </span>
              </span>
              <span class="shrink-0 tabular-nums">
                {formatRupiah(
                  lineTotal(item.quantity, item.unitPrice, item.discount),
                )}
              </span>
            </div>
          )}
        </For>
      </div>

      <div class="flex justify-between gap-2 border-t border-dashed border-line pt-1.5">
        <span>Subtotal</span>
        <span class="tabular-nums">{formatRupiah(subtotal())}</span>
      </div>

      <Show when={discount() > 0}>
        <div class="flex justify-between gap-2">
          <span>Diskon</span>
          <span class="tabular-nums">-{formatRupiah(discount())}</span>
        </div>
      </Show>

      <div class="mt-1 flex justify-between gap-2 border-t border-dashed border-line pt-2 font-bold">
        <span>TOTAL</span>
        <span class="tabular-nums">{formatRupiah(total())}</span>
      </div>
      <Show when={refunded() > 0}>
        <div class="flex justify-between gap-2 text-warning">
          <span>Retur</span>
          <span class="tabular-nums">-{formatRupiah(refunded())}</span>
        </div>
      </Show>

      <div class="mt-1.5 border-t border-dashed border-line pt-1.5">
        <For each={payments()}>
          {(payment) => (
            <div>
              <div class="flex justify-between gap-2">
                <span>{paymentMethodLabels[payment.method]}</span>
                <span class="tabular-nums">{formatRupiah(payment.amount)}</span>
              </div>
              <Show when={payment.reference}>
                <div class="break-words text-xs text-ink-muted">
                  Ref: {payment.reference}
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={outstanding() > 0}>
          <div class="flex justify-between gap-2 text-danger">
            <span>Sisa hutang</span>
            <span class="tabular-nums">{formatRupiah(outstanding())}</span>
          </div>
          <div class="break-words text-xs text-ink-muted">
            Pelanggan: {customer()}
          </div>
        </Show>
        <Show when={change() > 0}>
          <div class="flex justify-between gap-2">
            <span>Kembalian</span>
            <span class="tabular-nums">{formatRupiah(change())}</span>
          </div>
        </Show>
      </div>

      <div class="mt-2 border-t border-dashed border-line pt-2 text-center text-xs text-ink-muted">
        Terima kasih · Barang yang sudah dibeli tidak dapat ditukar.
      </div>
    </div>
  );
}
