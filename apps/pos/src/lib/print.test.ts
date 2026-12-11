// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

import { printReceiptHtml } from "./print";

describe("printReceiptHtml", () => {
  it("prints the self-contained document through the iframe window and cleans up", async () => {
    const print = vi.fn();
    const focus = vi.fn();
    const remove = vi.fn();
    let onLoad: (() => void) | undefined;
    const frame = {
      style: {},
      srcdoc: "",
      setAttribute: vi.fn(),
      addEventListener: (event: string, listener: () => void) => {
        if (event === "load") onLoad = listener;
      },
      contentWindow: { print, focus },
      remove,
    } as unknown as HTMLIFrameElement;
    const append = vi
      .spyOn(document.body, "append")
      .mockImplementation(() => undefined);

    try {
      const printed = printReceiptHtml(
        "<html><body>POS-1</body></html>",
        () => frame,
      );
      expect(frame.srcdoc).toBe("<html><body>POS-1</body></html>");
      onLoad?.();
      await printed;

      expect(focus).toHaveBeenCalled();
      expect(print).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      append.mockRestore();
    }
  });

  it("does not reject when the print dialog is unavailable", async () => {
    let onLoad: (() => void) | undefined;
    const frame = {
      style: {},
      srcdoc: "",
      setAttribute: vi.fn(),
      addEventListener: (event: string, listener: () => void) => {
        if (event === "load") onLoad = listener;
      },
      contentWindow: null,
      remove: vi.fn(),
    } as unknown as HTMLIFrameElement;
    const append = vi
      .spyOn(document.body, "append")
      .mockImplementation(() => undefined);

    try {
      const printed = printReceiptHtml("<html></html>", () => frame);
      onLoad?.();
      await expect(printed).resolves.toBeUndefined();
    } finally {
      append.mockRestore();
    }
  });
});
