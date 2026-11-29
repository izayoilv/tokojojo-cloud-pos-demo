import { describe, expect, it } from "vitest";

import { initialSales } from "../data/mock";
import type { PosSale } from "../data/types";
import { filterSales, saleStatusText } from "./history";

const ids = (sales: PosSale[]) => sales.map((sale) => sale.id);

describe("filterSales", () => {
  it("orders sales newest first", () => {
    const shuffled = [
      initialSales[3],
      initialSales[1],
      initialSales[0],
      initialSales[2],
    ];
    expect(ids(filterSales(shuffled, "", "ALL", "ALL"))).toEqual([
      "SALE-001",
      "SALE-002",
      "SALE-003",
      "SALE-004",
    ]);
  });

  it("matches invoice, cashier, customer, and payment reference", () => {
    expect(ids(filterSales(initialSales, "00122", "ALL", "ALL"))).toEqual([
      "SALE-003",
    ]);
    expect(ids(filterSales(initialSales, "dewi", "ALL", "ALL"))).toHaveLength(
      4,
    );
    expect(ids(filterSales(initialSales, "warung", "ALL", "ALL"))).toEqual([
      "SALE-003",
    ]);
    expect(ids(filterSales(initialSales, "882104", "ALL", "ALL"))).toEqual([
      "SALE-003",
    ]);
  });

  it("filters by payment method and sale status", () => {
    expect(ids(filterSales(initialSales, "", "QRIS", "ALL"))).toEqual([
      "SALE-002",
      "SALE-003",
    ]);
    expect(ids(filterSales(initialSales, "", "ALL", "VOIDED"))).toEqual([
      "SALE-004",
    ]);
    expect(ids(filterSales(initialSales, "", "ALL", "PARTIAL_RETURN"))).toEqual(
      ["SALE-003"],
    );
  });

  it("derives split and Hutang methods for filtering", () => {
    const split: PosSale = {
      ...initialSales[0]!,
      id: "SALE-SPLIT",
      payments: [
        { method: "TUNAI", amount: 100000 },
        { method: "QRIS", amount: 66500, reference: "QRIS-SPLIT-1" },
      ],
    };
    const debt: PosSale = {
      ...initialSales[0]!,
      id: "SALE-DEBT",
      payments: [],
      outstanding: 166500,
    };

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
        filterSales(initialSales, "", "ALL", "ALL", {
          from: "2026-11-24",
          to: "2026-11-24",
        }),
      ),
    ).toEqual(["SALE-001", "SALE-002"]);

    expect(
      ids(
        filterSales(initialSales, "", "ALL", "ALL", {
          from: "2026-11-23",
          to: "2026-11-24",
        }),
      ),
    ).toEqual(["SALE-001", "SALE-002", "SALE-003", "SALE-004"]);
  });

  it("labels a full refund as a full return", () => {
    const full: PosSale = {
      ...initialSales[0]!,
      status: "PARTIAL_RETURN",
      refundedAmount: initialSales[0]!.total,
    };
    const partial: PosSale = {
      ...initialSales[0]!,
      status: "PARTIAL_RETURN",
      refundedAmount: 1000,
    };

    expect(saleStatusText(full)).toBe("Retur penuh");
    expect(saleStatusText(partial)).toBe("Retur sebagian");
  });

  it("returns no results for a miss", () => {
    expect(filterSales(initialSales, "tidak-ada", "ALL", "ALL")).toEqual([]);
  });
});
