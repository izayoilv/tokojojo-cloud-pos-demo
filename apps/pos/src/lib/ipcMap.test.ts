import { describe, expect, it } from "vitest";

import { testSaleView, testSyncStatus } from "../app/testIpc";
import {
  isServerFirst,
  mapSale,
  mapSyncStatus,
  paymentPlanToWire,
} from "./ipcMap";

const plan = (overrides: Parameters<typeof paymentPlanToWire>[0]) =>
  paymentPlanToWire(overrides);

describe("paymentPlanToWire", () => {
  it("maps CASH to a CASH payment whose amount is the total", () => {
    expect(
      plan({
        mode: "CASH",
        total: 166500,
        cashReceived: 200000,
        splitCash: 0,
        splitMethod: "QRIS",
        reference: "",
        debtCash: 0,
      }),
    ).toEqual([
      {
        method: "CASH",
        amount: "166500",
        cashReceived: "200000",
        paymentRef: null,
      },
    ]);
  });

  it("maps full HUTANG to no payments", () => {
    expect(
      plan({
        mode: "HUTANG",
        total: 166500,
        cashReceived: 0,
        splitCash: 0,
        splitMethod: "QRIS",
        reference: "Warung Bu Sari",
        debtCash: 0,
      }),
    ).toEqual([]);
  });

  it("maps partial HUTANG to one CASH payment below the total", () => {
    const payments = plan({
      mode: "HUTANG",
      total: 166500,
      cashReceived: 50000,
      splitCash: 0,
      splitMethod: "QRIS",
      reference: "Warung Bu Sari",
      debtCash: 50000,
    });

    expect(payments).toEqual([
      {
        method: "CASH",
        amount: "50000",
        cashReceived: "50000",
        paymentRef: null,
      },
    ]);
    expect(
      (payments as Array<{ method: string }>).some(
        (payment) => payment.method === "DEBT",
      ),
    ).toBe(false);
  });

  it("maps CAMPURAN to rail payments only", () => {
    expect(
      plan({
        mode: "CAMPURAN",
        total: 166500,
        cashReceived: 0,
        splitCash: 100000,
        splitMethod: "DEBIT",
        reference: "EDC-7781",
        debtCash: 0,
      }),
    ).toEqual([
      {
        method: "CASH",
        amount: "100000",
        cashReceived: "100000",
        paymentRef: null,
      },
      {
        method: "DEBIT",
        amount: "66500",
        cashReceived: null,
        paymentRef: "EDC-7781",
      },
    ]);
  });

  it("maps a rail payment", () => {
    expect(
      plan({
        mode: "QRIS",
        total: 166500,
        cashReceived: 0,
        splitCash: 0,
        splitMethod: "QRIS",
        reference: "QRIS-1",
        debtCash: 0,
      }),
    ).toEqual([
      {
        method: "QRIS",
        amount: "166500",
        cashReceived: null,
        paymentRef: "QRIS-1",
      },
    ]);
  });
});

describe("isServerFirst", () => {
  it("uses the server for electronic rails and discounts", () => {
    expect(
      isServerFirst(
        [
          {
            method: "CASH",
            amount: "1000",
            cashReceived: "1000",
            paymentRef: null,
          },
        ],
        0,
      ),
    ).toBe(false);
    expect(
      isServerFirst(
        [
          {
            method: "QRIS",
            amount: "1000",
            cashReceived: null,
            paymentRef: "Q",
          },
        ],
        0,
      ),
    ).toBe(true);
    expect(
      isServerFirst(
        [
          {
            method: "CASH",
            amount: "1000",
            cashReceived: "1000",
            paymentRef: null,
          },
        ],
        100,
      ),
    ).toBe(true);
  });
});

describe("mapSale", () => {
  it("maps decimal strings and optional fields explicitly", () => {
    const sale = mapSale(
      testSaleView({
        clientOrderId: "sale-1",
        subtotal: "10000.50",
        discount: "500.25",
        totalAmount: "9500.25",
        change: "499.75",
        outstanding: "0",
        syncState: "PENDING",
        source: "GRACE",
        customerId: "customer-1",
        customerName: "Warung Bu Sari",
      }),
    );

    expect(sale.subtotal).toBe(10000.5);
    expect(sale.discount).toBe(500.25);
    expect(sale.total).toBe(9500.25);
    expect(sale.change).toBe(499.75);
    expect(sale.outstanding).toBe(0);
    expect(sale.pending).toBe(true);
    expect(sale.flaggedForReview).toBe(true);
    expect(sale.customerId).toBe("customer-1");
    expect(sale.customer).toBe("Warung Bu Sari");
  });

  it("uses the client order id until the server issues an invoice", () => {
    const sale = mapSale(
      testSaleView({
        clientOrderId: "018f5a2e-0000-7000-8000-000000000001",
        localNo: "POS-7",
        invoiceNo: null,
      }),
    );
    expect(sale.invoice).toBe("POS-7");
    expect(sale.invoiceNo).toBeNull();
  });
});

describe("mapSyncStatus", () => {
  it("maps quarantine and rejected items without secrets", () => {
    const queue = mapSyncStatus(
      testSyncStatus({
        pending: 2,
        accepted: 5,
        quarantine: [{ itemType: "SALE", itemId: "sale-q", reason: "stok" }],
        rejectedItems: [
          { itemId: "sale-r", code: "REJECTED", message: "ditolak" },
        ],
        queueWarning: true,
        queueBlocked: false,
      }),
    );

    expect(queue.pending).toBe(2);
    expect(queue.accepted).toBe(5);
    expect(queue.quarantine).toEqual([
      { id: "sale-q", itemType: "SALE", reason: "stok" },
    ]);
    expect(queue.rejectedItems).toEqual([
      { id: "sale-r", code: "REJECTED", message: "ditolak" },
    ]);
    expect(queue.queueWarning).toBe(true);
  });
});
