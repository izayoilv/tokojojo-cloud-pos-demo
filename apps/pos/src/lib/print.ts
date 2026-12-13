export type ReceiptPrintWindow = {
  focus?: () => void;
  print?: () => void;
};

type ReceiptPrintFrame = HTMLIFrameElement;

/**
 * Prints a self-contained Rust receipt document through the system dialog.
 *
 * The iframe is same-origin and `srcdoc` carries every style/resource, so the
 * print output never depends on the app shell or a network connection.
 */
export function printReceiptHtml(
  html: string,
  createFrame: () => ReceiptPrintFrame = () => document.createElement("iframe"),
): Promise<void> {
  return new Promise((resolve) => {
    const frame = createFrame();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      frame.remove();
      resolve();
    };

    frame.setAttribute("aria-hidden", "true");
    frame.style.position = "fixed";
    frame.style.width = "0";
    frame.style.height = "0";
    frame.style.border = "0";
    frame.style.opacity = "0";
    frame.style.pointerEvents = "none";
    frame.addEventListener("load", () => {
      try {
        const printWindow = frame.contentWindow as ReceiptPrintWindow | null;
        printWindow?.focus?.();
        printWindow?.print?.();
      } catch {
        // A missing printer or blocked dialog must not fail the sale.
      } finally {
        finish();
      }
    });
    frame.srcdoc = html;
    document.body.append(frame);
  });
}
