import { afterEach, describe, expect, it } from "vitest";

import { graphqlData, stubFetch, type StubRequest } from "../test/fetchStub";
import { createApiRepository } from "./apiRepository";
import type { Repository } from "./repository";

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

describe("API repository reads", () => {
  it("never falls back to mock login in API mode", async () => {
    const repository = createApiRepository({} as Repository);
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

    const repository = createApiRepository({} as Repository);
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

    const repository = createApiRepository({} as Repository);
    await expect(repository.listProducts()).rejects.toThrow(
      "tidak dapat dimuat lengkap",
    );
  });
});
