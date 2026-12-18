import { afterEach, describe, expect, it } from "vitest";

import { reportRangeBounds } from "../lib/reportRange";
import { graphqlData, stubFetch, type StubRequest } from "../test/fetchStub";
import { createApiRepository } from "./apiRepository";

const operation = (request: StubRequest) => request.body?.operationName;

const emptyPage = { page: 1, pageSize: 100, total: 0, totalPages: 1 };

const product = {
  id: "prd-1",
  sku: "SKU-1",
  name: "Beras",
  isActive: true,
  categoryId: "cat-1",
  baseUnit: "Kilogram",
  avgCost: "12000.00",
  category: { id: "cat-1", name: "Sembako" },
  thresholds: [{ location: "WAREHOUSE", minQty: "10.000" }],
  units: [
    {
      id: "unit-1",
      productId: "prd-1",
      unitName: "Kilogram",
      conversionQty: "1.000",
      sellingPrice: "15000.00",
      barcode: "8990001",
    },
  ],
};

let stub: ReturnType<typeof stubFetch> | undefined;

afterEach(() => {
  stub?.restore();
  stub = undefined;
});

const shiftNode = {
  id: "shift-1",
  userId: "user-1",
  status: "OPEN",
  source: "ONLINE",
  openedAt: "2026-12-08T01:00:00Z",
  closedAt: null,
  openingCash: "150000.00",
  expectedCash: null,
  actualCash: null,
  user: { id: "user-1", name: "Owner", role: "OWNER" },
};

const salesReport = {
  generatedAt: "2026-12-08T01:00:00Z",
  salesTotal: "22500.00",
  cogsTotal: "12000.00",
  grossProfitTotal: "10500.00",
  discountTotal: "0.00",
  returnsTotal: "0.00",
  saleCount: 1,
  rows: [
    {
      groupKey: "2026-12-08",
      groupLabel: "2026-12-08",
      qtyBase: "1.500",
      saleCount: 1,
      sales: "22500.00",
      cogs: "12000.00",
      grossProfit: "10500.00",
      discount: "0.00",
      returns: "0.00",
    },
  ],
};

describe("API repository reads", () => {
  it("never falls back to mock login in API mode", async () => {
    const repository = createApiRepository();
    await expect(
      repository.login("owner", "not-a-real-password"),
    ).rejects.toThrow("W1");
  });

  it("loads every product/stock page with an explicit allow-listed sort", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebProducts") {
        return graphqlData({
          products: { pageInfo: emptyPage, items: [product] },
        });
      }
      if (operation(request) === "WebStockBalances") {
        return graphqlData({
          stockBalances: {
            pageInfo: emptyPage,
            items: [
              {
                productId: "prd-1",
                location: "WAREHOUSE",
                qty: "12.000",
                minQty: "10.000",
                status: "OK",
                isNegative: false,
                product: { id: "prd-1", name: "Beras", sku: "SKU-1" },
              },
            ],
          },
        });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });

    const repository = createApiRepository();
    const products = await repository.listProducts();

    expect(products[0]).toMatchObject({
      name: "Beras",
      warehouseStock: 12,
      status: "AMAN",
      price: 15000,
    });

    const productCall = stub.calls.find(
      (request) => operation(request) === "WebProducts",
    );
    expect(productCall?.body?.variables).toMatchObject({
      page: { page: 1, pageSize: 100 },
      sort: { field: "name", direction: "ASC" },
    });
    const balanceCall = stub.calls.find(
      (request) => operation(request) === "WebStockBalances",
    );
    expect(balanceCall?.body?.variables).toMatchObject({
      sort: { field: "productName", direction: "ASC" },
    });
  });

  it("loads every product page before returning the list", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebProducts") {
        const page = (
          request.body?.variables?.page as { page: number; pageSize: number }
        ).page;
        return graphqlData({
          products: {
            pageInfo: {
              page,
              pageSize: 100,
              total: 2,
              totalPages: 2,
            },
            items:
              page === 1
                ? [product]
                : [{ ...product, id: "prd-2", sku: "SKU-2", name: "Gula" }],
          },
        });
      }
      if (operation(request) === "WebStockBalances") {
        return graphqlData({
          stockBalances: {
            pageInfo: { ...emptyPage, total: 2 },
            items: [
              {
                productId: "prd-1",
                location: "WAREHOUSE",
                qty: "12.000",
                minQty: "10.000",
                status: "OK",
                isNegative: false,
                product: { id: "prd-1", name: "Beras", sku: "SKU-1" },
              },
              {
                productId: "prd-2",
                location: "WAREHOUSE",
                qty: "4.000",
                minQty: "5.000",
                status: "LOW",
                isNegative: false,
                product: { id: "prd-2", name: "Gula", sku: "SKU-2" },
              },
            ],
          },
        });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });

    const products = await createApiRepository().listProducts();

    expect(products.map((entry) => entry.name)).toEqual(["Beras", "Gula"]);
    expect(
      stub.calls
        .filter((request) => operation(request) === "WebProducts")
        .map(
          (request) => (request.body?.variables?.page as { page: number }).page,
        ),
    ).toEqual([1, 2]);
  });

  it("sends the selected report range and maps server totals", async () => {
    stub = stubFetch((request) =>
      operation(request) === "WebSalesReport"
        ? graphqlData({ salesReport })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );
    const bounds = reportRangeBounds("7DAYS");

    const report = await createApiRepository().getSalesReport("DAY", "7DAYS");

    const variables = stub.calls[0]?.body?.variables;
    expect(variables?.groupBy).toBe("DAY");
    expect(variables?.range).toEqual(bounds);
    expect(report).toMatchObject({
      salesTotal: 22500,
      cogsTotal: 12000,
      grossProfitTotal: 10500,
      marginPercent: 46.67,
    });
  });

  it("sends the movement range to the server", async () => {
    stub = stubFetch(() =>
      graphqlData({
        stockMovements: { pageInfo: emptyPage, items: [] },
      }),
    );
    const bounds = reportRangeBounds("7DAYS");

    await createApiRepository().listMovements("7DAYS");

    const variables = stub.calls[0]?.body?.variables;
    expect(variables?.filter).toEqual({ range: bounds });
  });

  it("surfaces duplicate pages instead of silently showing partial data", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebProducts") {
        return graphqlData({
          products: {
            pageInfo: { ...emptyPage, total: 2, totalPages: 2 },
            items: [product],
          },
        });
      }
      if (operation(request) === "WebStockBalances") {
        return graphqlData({
          stockBalances: { pageInfo: emptyPage, items: [] },
        });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });

    const repository = createApiRepository();
    await expect(repository.listProducts()).rejects.toThrow(
      "tidak dapat dimuat lengkap",
    );
  });

  it("maps the current shift and paginated shift history", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebCurrentShift") {
        return graphqlData({ currentShift: shiftNode });
      }
      if (operation(request) === "WebShifts") {
        return graphqlData({
          shifts: {
            pageInfo: { ...emptyPage, total: 1, totalPages: 1 },
            items: [shiftNode],
          },
        });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });
    const repository = createApiRepository();

    const current = await repository.currentShift();
    expect(current).toMatchObject({
      id: "shift-1",
      userName: "Owner",
      status: "OPEN",
      openingCash: 150000,
      expectedCash: null,
      actualCash: null,
    });

    const list = await repository.listShifts();
    expect(list).toHaveLength(1);
    const listCall = stub.calls.find(
      (request) => operation(request) === "WebShifts",
    );
    expect(listCall?.body?.variables).toMatchObject({
      sort: { field: "openedAt", direction: "DESC" },
    });
  });

  it("returns null when the user has no open shift", async () => {
    stub = stubFetch(() => graphqlData({ currentShift: null }));
    await expect(createApiRepository().currentShift()).resolves.toBeNull();
  });
});
