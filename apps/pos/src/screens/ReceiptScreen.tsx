import { Button } from "@tokojojo/ui";
import { CheckCircle2, Plus, Printer } from "lucide-solid";
import { createSignal, onMount, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { ReceiptPreview } from "../components/ReceiptPreview";
import type { PaperSize } from "../data/types";
import { printReceiptHtml } from "../lib/print";

export function ReceiptScreen() {
  const pos = usePos();
  const [printNotice, setPrintNotice] = createSignal<string | null>(null);
  const [printing, setPrinting] = createSignal(false);

  const paperSize = (): PaperSize =>
    pos.state.receiptPrint()?.receipt.receiptSettings.paperSize ??
    pos.state.settings().paperSize;

  const loadReceipt = async (autoPrint: boolean) => {
    const sale = pos.state.receipt();
    if (!sale) return null;
    const view =
      pos.state.receiptPrint() ??
      (await pos.actions.loadReceipt(sale.clientOrderId));
    if (!view) {
      setPrintNotice("Struk belum dapat dimuat.");
      return null;
    }
    if (
      autoPrint &&
      (view.document.autoPrint || pos.state.settings().autoPrint)
    ) {
      setPrinting(true);
      await printReceiptHtml(view.document.html);
      setPrinting(false);
      setPrintNotice("Struk dikirim ke dialog cetak sistem.");
    }
    return view;
  };

  const printReceipt = async () => {
    if (printing()) return;
    setPrintNotice(null);
    const view = await loadReceipt(false);
    if (!view) return;
    setPrinting(true);
    await printReceiptHtml(view.document.html);
    setPrinting(false);
    setPrintNotice("Struk dikirim ke dialog cetak sistem.");
  };

  const setPaperSize = (paperSize: PaperSize) => {
    void pos.actions.updateSettings({ paperSize });
  };

  onMount(() => {
    void loadReceipt(true);
  });

  return (
    <div class="flex h-full min-h-0 flex-col bg-canvas">
      <div class="flex shrink-0 items-center justify-center gap-2 px-4 py-2.5 text-success">
        <CheckCircle2 size={20} />
        <div>
          <h1 class="text-sm font-extrabold text-ink">Pembayaran berhasil</h1>
          <p class="text-sm font-semibold text-ink-muted">
            Struk siap dicetak untuk pelanggan.
          </p>
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-2">
        <div class="mx-auto flex w-full max-w-[420px] justify-center">
          <Show when={pos.state.receipt()}>
            {(sale) => (
              <ReceiptPreview
                sale={sale()}
                receipt={pos.state.receiptPrint()?.receipt}
                paperSize={paperSize()}
              />
            )}
          </Show>
        </div>
      </div>

      <div class="shrink-0 border-t border-line bg-surface px-4 py-2">
        <div class="mx-auto flex w-full max-w-[520px] flex-col items-center gap-1.5">
          <div class="flex flex-wrap items-center justify-center gap-2">
            <Button
              variant="primary"
              size="lg"
              disabled={printing()}
              onClick={() => void printReceipt()}
            >
              <Printer size={16} /> {printing() ? "Mencetak…" : "Cetak Struk"}
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={() => pos.actions.newTransaction()}
            >
              <Plus size={16} /> Transaksi Baru
            </Button>
          </div>

          <div class="flex flex-wrap items-center justify-center gap-2">
            <div class="flex items-center gap-2 rounded-full border border-line bg-surface px-2.5 py-1">
              <span class="text-sm font-bold text-ink-secondary">
                Ukuran kertas
              </span>
              {(["MM58", "MM80"] as const).map((size) => (
                <button
                  type="button"
                  aria-pressed={pos.state.settings().paperSize === size}
                  onClick={() => setPaperSize(size)}
                  class={`h-11 cursor-pointer rounded-full px-2.5 text-sm font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                    pos.state.settings().paperSize === size
                      ? "bg-primary text-on-primary"
                      : "text-ink-muted hover:bg-subtle hover:text-ink"
                  }`}
                >
                  {size === "MM58" ? "58mm" : "80mm"}
                </button>
              ))}
            </div>

            <p role="status" class="text-sm font-bold text-success">
              {printNotice() ?? "Struk siap."}
            </p>
          </div>

          <p class="text-center text-sm font-semibold text-ink-muted">
            Pratinjau {paperSize()}. Auto-print{" "}
            {pos.state.settings().autoPrint ? "aktif" : "mati"}. Cetak melalui
            dialog sistem perangkat.
          </p>
        </div>
      </div>
    </div>
  );
}
