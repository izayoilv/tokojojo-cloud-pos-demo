// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  graphqlData,
  graphqlFailure,
  jsonResponse,
  resetCsrfCookie,
  setCsrfCookie,
  stubFetch,
  type StubRequest,
} from "../test/fetchStub";
import { createApiRepository } from "./apiRepository";
import { AppError } from "./graphql/errors";
import { MutationOutcomeUnknown, resetKeyedIntents } from "./mutations";

const operation = (request: StubRequest) => request.body?.operationName;

const emptyPage = { page: 1, pageSize: 100, total: 0, totalPages: 1 };

const productNode = {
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

const supplierNode = {
  id: "sup-1",
  name: "PT Sumber",
  phone: "021",
  address: "Gudang",
  notes: null,
  isActive: true,
};

const customerNode = {
  id: "cus-1",
  name: "Budi",
  phone: "021",
  address: null,
  notes: null,
  isActive: true,
  outstandingReceivable: "0.00",
};

const userNode = {
  id: "usr-1",
  name: "Kasir",
  username: "kasir",
  role: "CASHIER",
  isActive: true,
  lastLoginAt: null,
  createdAt: "2026-12-08T00:00:00Z",
};

const product = {
  id: "",
  sku: "SKU-1",
  barcode: "8990001",
  name: "Beras",
  category: "Sembako",
  brand: "Tidak disimpan",
  unit: "Kilogram",
  cost: 12000,
  price: 15000,
  warehouseStock: 0,
  storeStock: 0,
  minStock: 10,
  minStoreStock: 5,
  color: "#000",
  units: [
    {
      id: "",
      name: "Kilogram",
      conversionQty: 1,
      sellingPrice: 15000,
      barcode: "8990001",
    },
  ],
  active: true,
};

const customer = {
  id: "",
  name: "Budi",
  phone: "021",
  address: "",
  notes: "",
  outstanding: 0,
  active: true,
};

const supplier = {
  id: "",
  name: "PT Sumber",
  phone: "021",
  address: "Gudang",
  notes: "Kirim pagi",
  payable: 0,
  active: true,
};

const user = {
  id: "",
  name: "Kasir",
  username: "KASIR",
  role: "CASHIER" as const,
  email: "",
  phone: "",
  active: true,
  lastLogin: "",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function createInputs(
  stub: ReturnType<typeof stubFetch>,
  operationName: string,
): Array<Record<string, unknown>> {
  return stub.calls
    .filter((call) => operation(call) === operationName)
    .map((call) => call.body?.variables?.input as Record<string, unknown>);
}

let stub: ReturnType<typeof stubFetch> | undefined;

beforeEach(() => {
  setCsrfCookie("csrf-test");
  resetKeyedIntents();
});

afterEach(() => {
  stub?.restore();
  stub = undefined;
  resetCsrfCookie();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("keyed create intents", () => {
  it("keys createProduct, reuses the key after unknown outcome and releases after success", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ createProduct: productNode });
        case "WebProducts":
          return graphqlData({ products: { pageInfo: emptyPage, items: [] } });
        case "WebStockBalances":
          return graphqlData({
            stockBalances: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.saveProduct(product)).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    await api.saveProduct(product);
    await api.saveProduct(product);

    const inputs = createInputs(stub, "WebCreateProduct");
    expect(inputs).toHaveLength(3);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
  });

  it("keys createCustomer and changes the key when the payload changes", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateCustomer":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ createCustomer: customerNode });
        case "WebCustomers":
          return graphqlData({
            customers: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.saveCustomer(customer)).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    await api.saveCustomer(customer);
    await api.saveCustomer({ ...customer, phone: "022" });
    await api.saveCustomer(customer);

    const inputs = createInputs(stub, "WebCreateCustomer");
    expect(inputs).toHaveLength(4);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
    expect(inputs[3]?.clientRequestId).not.toBe(inputs[2]?.clientRequestId);
  });

  it("keys createSupplier and releases the key on success", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateSupplier":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ createSupplier: supplierNode });
        case "WebSuppliers":
          return graphqlData({
            suppliers: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.saveSupplier(supplier)).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    await api.saveSupplier(supplier);
    await api.saveSupplier(supplier);

    const inputs = createInputs(stub, "WebCreateSupplier");
    expect(inputs).toHaveLength(3);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
  });

  it("releases create keys after definite failures like CONFLICT and VALIDATION_FAILED", async () => {
    let customerAttempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateCustomer":
          customerAttempts += 1;
          return customerAttempts === 1
            ? graphqlFailure("CONFLICT")
            : graphqlData({ createCustomer: customerNode });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();
    await expect(api.saveCustomer(customer)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await api.saveCustomer(customer);
    let inputs = createInputs(stub, "WebCreateCustomer");
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);

    stub.restore();
    let supplierAttempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateSupplier":
          supplierAttempts += 1;
          return supplierAttempts === 1
            ? graphqlFailure("VALIDATION_FAILED")
            : graphqlData({ createSupplier: supplierNode });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api2 = createApiRepository();
    await expect(api2.saveSupplier(supplier)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await api2.saveSupplier(supplier);
    inputs = createInputs(stub, "WebCreateSupplier");
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
  });

  it("createUser key excludes password, reuses it on unknown outcome, and releases on CONFLICT", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateUser":
          attempts += 1;
          if (attempts === 1) return jsonResponse({ message: "boom" }, 503);
          if (attempts === 2) {
            return graphqlFailure(
              "CONFLICT",
              "clientRequestId sudah dipakai dengan data berbeda.",
            );
          }
          return graphqlData({ createUser: userNode });
        case "WebUsers":
          return graphqlData({ users: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.saveUser(user, "wrong-1")).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    expect(JSON.stringify(sessionStorage)).not.toContain("wrong-1");

    const conflict = await api
      .saveUser(user, "correct-2")
      .catch((caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(AppError);
    expect(conflict).toMatchObject({
      code: "CONFLICT",
      message:
        "Username sudah dipakai atau pengguna sudah tersimpan dengan password berbeda. Muat ulang daftar pengguna; gunakan username lain atau reset password pengguna yang sudah ada.",
    });
    expect(JSON.stringify(sessionStorage)).not.toContain("correct-2");

    await api.saveUser(user, "correct-2");
    const inputs = createInputs(stub, "WebCreateUser");
    expect(inputs).toHaveLength(3);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
    expect(inputs[0]?.password).toBe("wrong-1");
    expect(inputs[1]?.password).toBe("correct-2");
    expect(JSON.stringify(sessionStorage)).not.toContain("correct-2");
  });

  it("never writes createUser password to sessionStorage or logs", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    stub = stubFetch((request) =>
      operation(request) === "WebCreateUser"
        ? graphqlData({ createUser: userNode })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );

    await createApiRepository().saveUser(user, "rahasia-sekali");

    const stored = JSON.stringify(sessionStorage);
    expect(stored).not.toContain("rahasia-sekali");
    const logged = JSON.stringify([
      ...log.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(logged).not.toContain("rahasia-sekali");
    const input = createInputs(stub, "WebCreateUser")[0];
    expect(input?.clientRequestId).toMatch(UUID);
    expect(input?.password).toBe("rahasia-sekali");
  });
});
