import { describe, expect, it } from "vitest";

import { testSaleView } from "../app/testIpc";
import type { PosSale } from "../data/types";
import {
  filterSales,
  saleMethod,
  saleStatusText,
  saleStatusTone,
} from "./history";
import { mapSale } from "./ipcMap";

const sale = (
  id: string,
  createdAt: string,
  overrides: Parameters<typeof testSaleView>[0] = {},
  mapped: Partial<PosSale> = {},
): PosSale => ({
  ...mapSale(
    testSaleView({
      clientOrderId: id,
      invoiceNo: `INV/${id}`,
      createdAt,
      clientCreatedAt: createdAt,
      ...overrides,
    }),
  ),
  ...mapped,
});

const sales: PosSale[] = [
  sale(
    "SALE-001",
    "2026-11-24T07:30:00.000Z",
    { userName: "Dewi Lestari" },
    {
      payments: [{ method: "CASH", amount: 31000 }],
      settlement: "CASH",
      change: 19000,
    },
  ),
  sale(
    "SALE-002",
    "2026-11-24T04:20:00.000Z",
    { userName: "Dewi Lestari" },
    {
      payments: [{ method: "QRIS", amount: 52000, reference: "QRIS-882104" }],
      settlement: "QRIS",
    },
  ),
  sale(
    "SALE-003",
    "2026-11-23T09:05:00.000Z",
    { userName: "Dewi Lestari", customerName: "Warung Bu Sari" },
    {
      payments: [{ method: "QRIS", amount: 68000, reference: "QRIS-882105" }],
      settlement: "QRIS",
    },
  ),
  sale(
    "SALE-004",
    "2026-11-23T02:15:00.000Z",
    { userName: "Dewi Lestari", status: "VOIDED" },
    {
      payments: [{ method: "CASH", amount: 46500 }],
      settlement: "CASH",
    },
  ),
];

const ids = (items: PosSale[]) => items.map((entry) => entry.id);

describe("filterSales", () => {
  it("orders sales newest first", () => {
    const shuffled = [sales[3]!, sales[1]!, sales[0]!, sales[2]!];
    expect(ids(filterSales(shuffled, "", "ALL", "ALL"))).toEqual([
      "SALE-001",
      "SALE-002",
      "SALE-003",
      "SALE-004",
    ]);
  });

  it("matches invoice, cashier, customer, and payment reference", () => {
    expect(ids(filterSales(sales, "SALE-003", "ALL", "ALL"))).toEqual([
      "SALE-003",
    ]);
    expect(ids(filterSales(sales, "dewi", "ALL", "ALL"))).toHaveLength(4);
    expect(ids(filterSales(sales, "warung", "ALL", "ALL"))).toEqual([
      "SALE-003",
    ]);
    expect(ids(filterSales(sales, "882104", "ALL", "ALL"))).toEqual([
      "SALE-002",
    ]);
  });

  it("filters by payment method and sale status", () => {
    expect(ids(filterSales(sales, "", "QRIS", "ALL"))).toEqual([
      "SALE-002",
      "SALE-003",
    ]);
    expect(ids(filterSales(sales, "", "ALL", "VOIDED"))).toEqual(["SALE-004"]);
    expect(ids(filterSales(sales, "", "CASH", "COMPLETED"))).toEqual([
      "SALE-001",
    ]);
  });

  it("derives split and Hutang methods from wire payments", () => {
    const split: PosSale = {
      ...sales[0]!,
      id: "SALE-SPLIT",
      settlement: "MIXED",
      payments: [
        { method: "CASH", amount: 100000 },
        { method: "QRIS", amount: 66500, reference: "QRIS-SPLIT-1" },
      ],
    };
    const debt: PosSale = {
      ...sales[0]!,
      id: "SALE-DEBT",
      settlement: "DEBT",
      payments: [],
      outstanding: 166500,
    };

    expect(saleMethod(split)).toBe("CAMPURAN");
    expect(saleMethod(debt)).toBe("HUTANG");
    expect(ids(filterSales([split, debt], "", "CAMPURAN", "ALL"))).toEqual([
      "SALE-SPLIT",
    ]);
    expect(ids(filterSales([split, debt], "", "HUTANG", "ALL"))).toEqual([
      "SALE-DEBT",
    ]);
  });

  it("filters by an inclusive WIB date range", () => {
    expect(
      ids(
        filterSales(sales, "", "ALL", "ALL", {
          from: "2026-11-24",
          to: "2026-11-24",
        }),
      ),
    ).toEqual(["SALE-001", "SALE-002"]);

    expect(
      ids(
        filterSales(sales, "", "ALL", "ALL", {
          from: "2026-11-23",
          to: "2026-11-24",
        }),
      ),
    ).toEqual(["SALE-001", "SALE-002", "SALE-003", "SALE-004"]);
  });

  it("labels wire statuses", () => {
    expect(saleStatusText(sales[0]!)).toBe("Selesai");
    expect(saleStatusText(sales[3]!)).toBe("Void");
    expect(saleStatusTone("COMPLETED")).toBe("success");
    expect(saleStatusTone("VOIDED")).toBe("danger");
  });

  it("returns no results for a miss", () => {
    expect(filterSales(sales, "tidak-ada", "ALL", "ALL")).toEqual([]);
  });
});
