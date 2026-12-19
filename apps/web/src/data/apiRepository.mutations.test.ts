// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
import {
  isUnknownOutcome,
  MutationOutcomeUnknown,
  resetKeyedIntents,
} from "./mutations";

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
  phone: null,
  address: null,
  notes: null,
  isActive: true,
  outstandingReceivable: "0.00",
};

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

const saleReturnNode = {
  id: "ret-1",
  returnNo: "RET-1",
  saleId: "sale-1",
  reason: "Rusak",
  totalRefund: "15000.00",
  cashRefund: "15000.00",
  refundMethod: "QRIS",
  refundedAt: "2026-12-08T00:00:00Z",
  createdAt: "2026-12-08T00:00:00Z",
  items: [
    {
      id: "ri-1",
      saleItemId: "si-1",
      qty: "1.000",
      qtyBase: "1.000",
      refundAmount: "15000.00",
    },
  ],
};

const transferNode = {
  id: "trf-1",
  transferNo: "TRF-1",
  fromLocation: "WAREHOUSE",
  toLocation: "STORE",
  status: "PENDING",
  createdAt: "2026-12-08T00:00:00Z",
  completedAt: null,
  createdBy: { id: "u-1", name: "Owner" },
  reviewedBy: null,
  items: [
    {
      id: "ti-1",
      productId: "prd-1",
      productUnitId: "unit-1",
      qty: "1.000",
      qtyBase: "1.000",
      product: { id: "prd-1", name: "Beras" },
      unit: { id: "unit-1", unitName: "Kilogram" },
    },
  ],
};

const opnameNode = {
  id: "opn-1",
  opnameNo: "OPN-1",
  location: "STORE",
  status: "PENDING",
  createdAt: "2026-12-08T00:00:00Z",
  submittedAt: "2026-12-08T00:00:00Z",
  createdBy: { id: "u-1", name: "Owner" },
  reviewedBy: null,
  items: [
    {
      id: "oi-1",
      productId: "prd-1",
      physicalQty: "2.000",
      systemQty: "1.000",
      diffQty: "1.000",
      product: { id: "prd-1", name: "Beras" },
    },
  ],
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

const cashFlowNode = {
  id: "cf-1",
  createdAt: "2026-12-08T00:00:00Z",
  type: "IN",
  category: "OTHER",
  amount: "25000.00",
  paymentMethod: "CASH",
  referenceType: "MANUAL",
  referenceId: null,
  source: "MANUAL",
  notes: "manual",
  createdBy: { id: "u-1", name: "Owner" },
};

const storeSettingsNode = {
  storeName: "Toko",
  tagline: null,
  address: null,
  city: null,
  phone: null,
  npwp: null,
  defaultLocation: "WAREHOUSE",
  lowStockGuidance: null,
  updatedAt: "2026-12-08T00:00:00Z",
};

const receiptSettingsNode = {
  paperSize: "MM58",
  showPrice: true,
  footerText: null,
  autoPrint: false,
  updatedAt: "2026-12-08T00:00:00Z",
};

const meNode = {
  id: "usr-1",
  name: "Owner",
  username: "owner",
  role: "OWNER",
  isActive: true,
  lastLoginAt: null,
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
  active: false,
};

let stub: ReturnType<typeof stubFetch> | undefined;

beforeEach(() => {
  setCsrfCookie("csrf-test");
  resetKeyedIntents();
});

afterEach(() => {
  stub?.restore();
  stub = undefined;
  resetCsrfCookie();
});

function repository() {
  return createApiRepository();
}

describe("mutation transport", () => {
  it("sends a fresh CSRF header and the web platform on mutations", async () => {
    stub = stubFetch((request) =>
      operation(request) === "WebSetProductActive"
        ? graphqlData({ setProductActive: productNode })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );

    await repository().setProductActive("prd-1", true);

    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.headers.get("x-csrf-token")).toBe("csrf-test");
    expect(stub.calls[0]?.headers.get("x-client-platform")).toBe("WEB");
  });

  it("does not send a mutation without a CSRF cookie", async () => {
    stub = stubFetch(() => graphqlData({ setProductActive: productNode }));
    setCsrfCookie(null);

    await expect(
      repository().setProductActive("prd-1", true),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(stub.calls).toHaveLength(0);
  });

  it("never auto-retries a network failure", async () => {
    stub = stubFetch(() => {
      throw new TypeError("network down");
    });

    await expect(
      repository().setProductActive("prd-1", true),
    ).rejects.toBeInstanceOf(MutationOutcomeUnknown);
    expect(stub.calls).toHaveLength(1);
  });

  it("re-checks me before surfacing FORBIDDEN", async () => {
    stub = stubFetch((request) =>
      operation(request) === "Me"
        ? graphqlData({ me: meNode })
        : graphqlFailure("FORBIDDEN"),
    );

    await expect(
      repository().setProductActive("prd-1", true),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(stub.calls.map(operation)).toEqual(["WebSetProductActive", "Me"]);
  });
});

describe("keyed stock writes", () => {
  it("reuses one UUID for an identical retry after failure and changes it with the payload", async () => {
    let attempt = 0;
    stub = stubFetch((request) => {
      if (operation(request) !== "WebCreateTransfer") {
        throw new Error(`unexpected ${operation(request)}`);
      }
      attempt += 1;
      return attempt === 1
        ? jsonResponse({ message: "boom" }, 503)
        : graphqlData({ createTransfer: transferNode });
    });

    const api = repository();
    const item = {
      productId: "prd-1",
      productName: "Beras",
      productUnitId: "unit-1",
      unit: "Kilogram",
      quantity: 1,
    };

    await api
      .createTransfer("WH-BACK", "STORE-FRONT", [item])
      .catch(() => undefined);
    await api.createTransfer("WH-BACK", "STORE-FRONT", [item]);
    await api.createTransfer("WH-BACK", "STORE-FRONT", [
      { ...item, quantity: 2 },
    ]);

    const ids = stub.calls.map(
      (call) =>
        (call.body?.variables?.input as { clientRequestId: string })
          .clientRequestId,
    );
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    const firstInput = stub.calls[0]?.body?.variables?.input as {
      items: Array<{ qty: string }>;
    };
    expect(firstInput.items[0]?.qty).toBe("1.000");
    expect(stub.calls[0]?.headers.get("x-csrf-token")).toBe("csrf-test");
  });

  it("releases the key after a successful transfer", async () => {
    stub = stubFetch(() => graphqlData({ createTransfer: transferNode }));
    const api = repository();
    const item = {
      productId: "prd-1",
      productName: "Beras",
      productUnitId: "unit-1",
      unit: "Kilogram",
      quantity: 1,
    };

    await api.createTransfer("WH-BACK", "STORE-FRONT", [item]);
    await api.createTransfer("WH-BACK", "STORE-FRONT", [item]);

    const ids = stub.calls.map(
      (call) =>
        (call.body?.variables?.input as { clientRequestId: string })
          .clientRequestId,
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("releases the create key after a successful opname create", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname":
          return graphqlData({ createOpname: opnameNode });
        case "WebSubmitOpname":
          return graphqlData({
            submitOpname: { ...opnameNode, status: "PENDING" },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    await repository().createOpname({
      location: "STORE-FRONT",
      items: [{ productId: "prd-1", physicalQty: 1 }],
    });
    await repository().createOpname({
      location: "STORE-FRONT",
      items: [{ productId: "prd-1", physicalQty: 1 }],
    });

    const ids = stub.calls
      .filter((call) => operation(call) === "WebCreateOpname")
      .map(
        (call) =>
          (call.body?.variables?.input as { clientRequestId: string })
            .clientRequestId,
      );
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("keeps the same id after CONFLICT and never retries by itself", async () => {
    stub = stubFetch(() => graphqlFailure("CONFLICT"));
    const api = repository();
    const item = {
      productId: "prd-1",
      productName: "Beras",
      productUnitId: "unit-1",
      unit: "Kilogram",
      quantity: 1,
    };

    await expect(
      api.createTransfer("WH-BACK", "STORE-FRONT", [item]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      api.createTransfer("WH-BACK", "STORE-FRONT", [item]),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const ids = stub.calls.map(
      (call) =>
        (call.body?.variables?.input as { clientRequestId: string })
          .clientRequestId,
    );
    expect(stub.calls).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("creates then submits an opname", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname":
          return graphqlData({ createOpname: opnameNode });
        case "WebSubmitOpname":
          return graphqlData({
            submitOpname: { ...opnameNode, status: "PENDING" },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    await repository().createOpname({
      location: "STORE-FRONT",
      items: [{ productId: "prd-1", physicalQty: 1 }],
    });

    expect(stub.calls.map(operation)).toEqual([
      "WebCreateOpname",
      "WebSubmitOpname",
    ]);
    const opnameInput = stub.calls[0]?.body?.variables?.input as {
      items: Array<{ physicalQty: string }>;
    };
    expect(opnameInput.items[0]?.physicalQty).toBe("1.000");
  });

  it("keeps a draft and preserves unknown outcome when submit fails", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname":
          return graphqlData({ createOpname: opnameNode });
        case "WebSubmitOpname":
          return jsonResponse({ message: "boom" }, 503);
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .createOpname({
        location: "STORE-FRONT",
        items: [{ productId: "prd-1", physicalQty: 1 }],
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(isUnknownOutcome(error)).toBe(true);
    expect((error as Error).message).toContain("draf");
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateOpname",
      "WebSubmitOpname",
    ]);
  });

  it("replays the same draft after submit failure and releases the key only after submit succeeds", async () => {
    const createKeys: string[] = [];
    const submitIds: string[] = [];
    const drafts = new Map<string, typeof opnameNode>();
    let submitAttempts = 0;

    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname": {
          const input = request.body?.variables?.input as {
            clientRequestId: string;
          };
          createKeys.push(input.clientRequestId);
          let draft = drafts.get(input.clientRequestId);
          if (!draft) {
            draft = { ...opnameNode, id: `opn-${drafts.size + 1}` };
            drafts.set(input.clientRequestId, draft);
          }
          return graphqlData({ createOpname: draft });
        }
        case "WebSubmitOpname": {
          const id = request.body?.variables?.id as string;
          submitIds.push(id);
          submitAttempts += 1;
          if (submitAttempts === 1) {
            return jsonResponse({ message: "boom" }, 503);
          }
          return graphqlData({
            submitOpname: { ...opnameNode, id, status: "PENDING" },
          });
        }
        case "WebOpnames":
          return graphqlData({
            opnames: {
              pageInfo: emptyPage,
              items: [...drafts.values()],
            },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const api = repository();
    const input = {
      location: "STORE-FRONT" as const,
      items: [{ productId: "prd-1", physicalQty: 1 }],
    };

    const error = await api
      .createOpname(input)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "Opname tersimpan sebagai draf dan belum diajukan",
    );
    expect(createKeys).toHaveLength(1);
    expect(submitIds).toEqual(["opn-1"]);
    expect(drafts.size).toBe(1);

    const replayed = await api.createOpname(input);
    expect(replayed.id).toBe("opn-1");
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).toBe(createKeys[0]);
    expect(submitIds).toEqual(["opn-1", "opn-1"]);
    expect(drafts.size).toBe(1);

    const fresh = await api.createOpname(input);
    expect(fresh.id).toBe("opn-2");
    expect(createKeys).toHaveLength(3);
    expect(createKeys[2]).not.toBe(createKeys[0]);
    expect(submitIds).toEqual(["opn-1", "opn-1", "opn-2"]);
    expect(drafts.size).toBe(2);
  });

  it("updates a draft opname and submits it explicitly", async () => {
    const draftNode = { ...opnameNode, submittedAt: null };
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateOpname":
          return graphqlData({ updateOpname: draftNode });
        case "WebSubmitOpname":
          return graphqlData({
            submitOpname: {
              ...opnameNode,
              submittedAt: "2026-12-08T01:00:00Z",
            },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const updated = await repository().updateOpname("opn-1", [
      { productId: "prd-1", physicalQty: 3 },
    ]);
    expect(updated.status).toBe("DRAFT");
    expect(updated.items[0]?.physicalQty).toBe(2);
    const submitted = await repository().submitOpname("opn-1");
    expect(submitted.status).toBe("PENDING_REVIEW");

    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateOpname",
      "WebSubmitOpname",
    ]);
    expect(stub.calls[0]?.body?.variables).toMatchObject({
      id: "opn-1",
      input: { items: [{ productId: "prd-1", physicalQty: "3.000" }] },
    });
    expect(stub.calls[1]?.body?.variables).toMatchObject({ id: "opn-1" });
  });

  it("refreshes opnames after unknown updateOpname and submitOpname outcomes", async () => {
    let updateAttempts = 0;
    let submitAttempts = 0;
    const draftNode = { ...opnameNode, submittedAt: null };
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateOpname":
          updateAttempts += 1;
          return updateAttempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ updateOpname: draftNode });
        case "WebSubmitOpname":
          submitAttempts += 1;
          return submitAttempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ submitOpname: opnameNode });
        case "WebOpnames":
          return graphqlData({
            opnames: { pageInfo: emptyPage, items: [draftNode] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();

    await expect(
      api.updateOpname("opn-1", [{ productId: "prd-1", physicalQty: 3 }]),
    ).rejects.toBeInstanceOf(MutationOutcomeUnknown);
    await expect(api.submitOpname("opn-1")).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateOpname",
      "WebOpnames",
      "WebSubmitOpname",
      "WebOpnames",
    ]);
  });

  it("releases the failed-create intent after explicit recovery so the same payload creates a new opname", async () => {
    const createKeys: string[] = [];
    const drafts = new Map<
      string,
      Omit<typeof opnameNode, "submittedAt"> & { submittedAt: string | null }
    >();
    let submitAttempts = 0;

    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname": {
          const input = request.body?.variables?.input as {
            clientRequestId: string;
          };
          createKeys.push(input.clientRequestId);
          let draft = drafts.get(input.clientRequestId);
          if (!draft) {
            const created = {
              ...opnameNode,
              id: `opn-${drafts.size + 1}`,
              submittedAt: null,
            };
            drafts.set(input.clientRequestId, created);
            draft = created;
          }
          return graphqlData({ createOpname: draft });
        }
        case "WebSubmitOpname": {
          submitAttempts += 1;
          if (submitAttempts === 1) {
            return jsonResponse({ message: "boom" }, 503);
          }
          const id = request.body?.variables?.id as string;
          return graphqlData({
            submitOpname: {
              ...opnameNode,
              id,
              status: "PENDING",
              submittedAt: "2026-12-08T01:00:00Z",
            },
          });
        }
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();
    const input = {
      location: "STORE-FRONT" as const,
      items: [{ productId: "prd-1", physicalQty: 1 }],
    };

    const error = await api
      .createOpname(input)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "Opname tersimpan sebagai draf dan belum diajukan",
    );
    expect(createKeys).toHaveLength(1);

    const submitted = await api.submitOpname("opn-1");
    expect(submitted.status).toBe("PENDING_REVIEW");

    const fresh = await api.createOpname(input);
    expect(fresh.id).toBe("opn-2");
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).not.toBe(createKeys[0]);
  });

  it("releases the failed-create intent when explicit recovery fails", async () => {
    const createKeys: string[] = [];
    const drafts = new Map<
      string,
      Omit<typeof opnameNode, "submittedAt"> & { submittedAt: string | null }
    >();
    let submitAttempts = 0;

    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname": {
          const input = request.body?.variables?.input as {
            clientRequestId: string;
          };
          createKeys.push(input.clientRequestId);
          let draft = drafts.get(input.clientRequestId);
          if (!draft) {
            const created = {
              ...opnameNode,
              id: `opn-${drafts.size + 1}`,
              submittedAt: null,
            };
            drafts.set(input.clientRequestId, created);
            draft = created;
          }
          return graphqlData({ createOpname: draft });
        }
        case "WebSubmitOpname": {
          submitAttempts += 1;
          if (submitAttempts <= 2) {
            return jsonResponse({ message: "boom" }, 503);
          }
          const id = request.body?.variables?.id as string;
          return graphqlData({
            submitOpname: {
              ...opnameNode,
              id,
              status: "PENDING",
              submittedAt: "2026-12-08T01:00:00Z",
            },
          });
        }
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();
    const input = {
      location: "STORE-FRONT" as const,
      items: [{ productId: "prd-1", physicalQty: 1 }],
    };

    await expect(api.createOpname(input)).rejects.toThrow("draf");
    await expect(api.submitOpname("opn-1")).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );

    const fresh = await api.createOpname(input);
    expect(fresh.id).toBe("opn-2");
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).not.toBe(createKeys[0]);
  });

  it("releases the failed-create intent when the recovered opname is approved or rejected", async () => {
    const createKeys: string[] = [];
    const drafts = new Map<
      string,
      Omit<typeof opnameNode, "submittedAt"> & { submittedAt: string | null }
    >();
    let submitAttempts = 0;

    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateOpname": {
          const input = request.body?.variables?.input as {
            clientRequestId: string;
          };
          createKeys.push(input.clientRequestId);
          let draft = drafts.get(input.clientRequestId);
          if (!draft) {
            const created = {
              ...opnameNode,
              id: `opn-${drafts.size + 1}`,
              submittedAt: null,
            };
            drafts.set(input.clientRequestId, created);
            draft = created;
          }
          return graphqlData({ createOpname: draft });
        }
        case "WebSubmitOpname": {
          submitAttempts += 1;
          if (submitAttempts === 1) {
            return jsonResponse({ message: "boom" }, 503);
          }
          const id = request.body?.variables?.id as string;
          return graphqlData({
            submitOpname: {
              ...opnameNode,
              id,
              status: "PENDING",
              submittedAt: "2026-12-08T01:00:00Z",
            },
          });
        }
        case "WebApproveOpname":
          return graphqlData({
            approveOpname: {
              ...opnameNode,
              id: "opn-1",
              status: "APPROVED",
            },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();
    const input = {
      location: "STORE-FRONT" as const,
      items: [{ productId: "prd-1", physicalQty: 1 }],
    };

    await expect(api.createOpname(input)).rejects.toThrow("draf");
    await api.setOpnameStatus("opn-1", "APPROVED");

    const fresh = await api.createOpname(input);
    expect(fresh.id).toBe("opn-2");
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).not.toBe(createKeys[0]);
  });
});

describe("other web mutations", () => {
  const purchase = (unitCost: number | undefined) => ({
    supplierName: "PT Sumber",
    invoice: "INV-1",
    due: "2026-12-20",
    items: [
      {
        productId: "prd-1",
        productName: "Beras",
        productUnitId: "unit-1",
        unitName: "Kilogram",
        quantity: 2,
        unitCost: unitCost as number,
      },
    ],
  });

  it("rejects a zero purchase unit cost in the repository", async () => {
    stub = stubFetch(() =>
      graphqlData({
        suppliers: { pageInfo: emptyPage, items: [supplierNode] },
      }),
    );

    await expect(repository().createPurchase(purchase(0))).rejects.toThrow(
      "Harga satuan wajib diisi.",
    );
    expect(stub.calls.map(operation)).toEqual(["WebSuppliers"]);
  });

  it("rejects a missing purchase unit cost in the repository", async () => {
    stub = stubFetch(() =>
      graphqlData({
        suppliers: { pageInfo: emptyPage, items: [supplierNode] },
      }),
    );

    await expect(
      repository().createPurchase(purchase(undefined)),
    ).rejects.toThrow("Harga satuan wajib diisi.");
    expect(stub.calls.map(operation)).toEqual(["WebSuppliers"]);
  });

  it("refetches purchases and payables after an unknown create outcome", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebSuppliers":
          return graphqlData({
            suppliers: { pageInfo: emptyPage, items: [supplierNode] },
          });
        case "WebCreatePurchase":
          throw new TypeError("response lost");
        case "WebPurchases":
          return graphqlData({
            purchases: { pageInfo: emptyPage, items: [] },
          });
        case "WebPayables":
          return graphqlData({ payables: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    await expect(
      repository().createPurchase({
        supplierName: "PT Sumber",
        invoice: "INV-1",
        due: "2026-12-20",
        items: [
          {
            productId: "prd-1",
            productName: "Beras",
            productUnitId: "unit-1",
            unitName: "Kilogram",
            quantity: 2,
            unitCost: 50000,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(MutationOutcomeUnknown);

    expect(stub.calls.map(operation)).toEqual([
      "WebSuppliers",
      "WebCreatePurchase",
      "WebPurchases",
      "WebPayables",
    ]);
    expect(
      stub.calls.filter((call) => operation(call) === "WebCreatePurchase"),
    ).toHaveLength(1);
  });

  it("does not fall back to mock mutations in API mode", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          return graphqlData({ createProduct: productNode });
        case "WebSetProductActive":
          return graphqlData({ setProductActive: productNode });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const api = createApiRepository();

    await api.saveProduct({ ...product, active: true });

    expect(stub.calls.map(operation)).toContain("WebCreateProduct");
    expect(Object.keys(api)).not.toContain("mock");
  });

  it("keys createCashFlow retries and releases the key after success", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      if (operation(request) === "WebCreateCashFlow") {
        attempts += 1;
        return attempts === 1
          ? jsonResponse({ message: "boom" }, 503)
          : graphqlData({ createCashFlow: cashFlowNode });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });
    const api = repository();
    const input = {
      time: "2026-12-08T00:00:00Z",
      type: "IN" as const,
      category: "Lainnya",
      method: "TUNAI" as const,
      amount: 25000,
      reference: "manual",
    };

    await expect(api.createCashFlow(input)).rejects.toMatchObject({
      name: "MutationOutcomeUnknown",
    });
    await api.createCashFlow(input);
    await api.createCashFlow(input);

    const inputs = stub.calls
      .filter((call) => operation(call) === "WebCreateCashFlow")
      .map(
        (call) =>
          call.body?.variables?.input as {
            clientRequestId?: string;
            amount: string;
          },
      );
    expect(inputs[0]?.clientRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
    expect(inputs[0]?.amount).toBe("25000.00");
  });

  it("keys createPurchase retries and releases the key after success", async () => {
    const purchaseNode = {
      id: "pur-1",
      purchaseNo: "PO-1",
      supplierId: "sup-1",
      supplierName: "PT Sumber",
      supplierInvoiceNo: "INV-1",
      dueDate: "2026-12-20",
      receivedAt: "2026-12-08T00:00:00Z",
      createdAt: "2026-12-08T00:00:00Z",
      status: "OPEN",
      paymentStatus: "UNPAID",
      totalAmount: "100000.00",
      paid: "0.00",
      outstanding: "100000.00",
      items: [],
    };
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebSuppliers":
          return graphqlData({
            suppliers: { pageInfo: emptyPage, items: [supplierNode] },
          });
        case "WebCreatePurchase":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ createPurchase: purchaseNode });
        case "WebPurchases":
          return graphqlData({
            purchases: { pageInfo: emptyPage, items: [] },
          });
        case "WebPayables":
          return graphqlData({ payables: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();
    const input = {
      supplierName: "PT Sumber",
      invoice: "INV-1",
      due: "2026-12-20",
      items: [
        {
          productId: "prd-1",
          productName: "Beras",
          productUnitId: "unit-1",
          unitName: "Kilogram",
          quantity: 2,
          unitCost: 50000,
        },
      ],
    };

    await expect(api.createPurchase(input)).rejects.toMatchObject({
      name: "MutationOutcomeUnknown",
    });
    await api.createPurchase(input);
    await api.createPurchase(input);

    const ids = stub.calls
      .filter((call) => operation(call) === "WebCreatePurchase")
      .map(
        (call) =>
          (call.body?.variables?.input as { clientRequestId?: string })
            .clientRequestId,
      );
    expect(ids[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("keys addPurchasePayment retries and releases the key after success", async () => {
    const purchaseNode = {
      id: "pur-1",
      purchaseNo: "PO-1",
      supplierId: "sup-1",
      supplierName: "PT Sumber",
      supplierInvoiceNo: null,
      dueDate: null,
      receivedAt: "2026-12-08T00:00:00Z",
      createdAt: "2026-12-08T00:00:00Z",
      status: "OPEN",
      paymentStatus: "PARTIAL",
      totalAmount: "100000.00",
      paid: "20000.00",
      outstanding: "80000.00",
      items: [],
    };
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebAddPurchasePayment":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({ addPurchasePayment: purchaseNode });
        case "WebPurchases":
          return graphqlData({
            purchases: { pageInfo: emptyPage, items: [] },
          });
        case "WebPayables":
          return graphqlData({ payables: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();

    await expect(
      api.payPurchase("pur-1", 20000, "TUNAI"),
    ).rejects.toMatchObject({ name: "MutationOutcomeUnknown" });
    await api.payPurchase("pur-1", 20000, "TUNAI");
    await api.payPurchase("pur-1", 20000, "TUNAI");

    const ids = stub.calls
      .filter((call) => operation(call) === "WebAddPurchasePayment")
      .map(
        (call) =>
          (call.body?.variables?.input as { clientRequestId?: string })
            .clientRequestId,
      );
    expect(ids[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("maps the three manual cash-flow categories and keeps the reference in notes", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebCreateCashFlow") {
        return graphqlData({ createCashFlow: cashFlowNode });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });
    const api = repository();

    for (const category of ["Pengeluaran", "Modal", "Lainnya"]) {
      await api.createCashFlow({
        time: "2026-12-08T00:00:00Z",
        type: "OUT",
        category,
        method: "TUNAI",
        amount: 25000,
        reference: "REF-MANUAL-01",
      });
    }

    const categories = stub.calls.map(
      (call) => (call.body?.variables?.input as { category: string }).category,
    );
    expect(categories).toEqual(["EXPENSE", "CAPITAL", "OTHER"]);
    for (const call of stub.calls) {
      const input = call.body?.variables?.input as { notes: string };
      expect(input.notes).toBe("REF-MANUAL-01");
    }
  });

  it("sends purchase payment amounts as two-decimal strings", async () => {
    stub = stubFetch((request) =>
      operation(request) === "WebAddPurchasePayment"
        ? graphqlData({
            addPurchasePayment: {
              id: "pur-1",
              purchaseNo: "PO-1",
              supplierId: "sup-1",
              supplierName: "PT Sumber",
              supplierInvoiceNo: null,
              dueDate: null,
              receivedAt: "2026-12-08T00:00:00Z",
              createdAt: "2026-12-08T00:00:00Z",
              status: "OPEN",
              paymentStatus: "PARTIAL",
              totalAmount: "100000.00",
              paid: "20000.00",
              outstanding: "80000.00",
              items: [],
            },
          })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );

    await repository().payPurchase("pur-1", 20000, "TUNAI");

    const input = stub.calls[0]?.body?.variables?.input as {
      amount: string;
      paymentMethod: string;
    };
    expect(input.amount).toBe("20000.00");
    expect(input.paymentMethod).toBe("CASH");
  });

  it("sends only the changePassword current and new password input", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebChangePassword") {
        return graphqlData({ changePassword: true });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });

    await repository().changePassword("password-lama", "password-baru-123");

    expect(stub.calls.map(operation)).toEqual(["WebChangePassword"]);
    expect(stub.calls[0]?.body?.variables).toEqual({
      input: {
        currentPassword: "password-lama",
        newPassword: "password-baru-123",
      },
    });
  });

  it("sends only SDL fields for products, suppliers, users and settings", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          return graphqlData({ createProduct: productNode });
        case "WebSetProductActive":
          return graphqlData({
            setProductActive: { ...productNode, isActive: false },
          });
        case "WebCreateSupplier":
          return graphqlData({ createSupplier: supplierNode });
        case "WebSetSupplierActive":
          return graphqlData({ setSupplierActive: supplierNode });
        case "WebUpdateUser":
          return graphqlData({ updateUser: userNode });
        case "WebSetUserActive":
          return graphqlData({ setUserActive: userNode });
        case "WebUpdateStoreSettings":
          return graphqlData({ updateStoreSettings: storeSettingsNode });
        case "WebUpdateReceiptSettings":
          return graphqlData({
            updateReceiptSettings: receiptSettingsNode,
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();

    await api.saveProduct(product);
    const productInput = stub.calls.find(
      (call) => operation(call) === "WebCreateProduct",
    )?.body?.variables?.input as Record<string, unknown>;
    expect(Object.keys(productInput).sort()).toEqual([
      "baseUnit",
      "categoryId",
      "clientRequestId",
      "name",
      "sku",
      "thresholds",
      "units",
    ]);
    expect(productInput.clientRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(productInput.units).toEqual([
      {
        unitName: "Kilogram",
        conversionQty: "1.000",
        sellingPrice: "15000.00",
        barcode: "8990001",
      },
    ]);
    expect(productInput.thresholds).toEqual([
      { location: "WAREHOUSE", minQty: "10.000" },
      { location: "STORE", minQty: "5.000" },
    ]);

    await api.saveSupplier({
      id: "",
      name: "PT Sumber",
      phone: "021",
      address: "Gudang",
      notes: "Kirim pagi",
      payable: 0,
      active: true,
    });
    const supplierInput = stub.calls.find(
      (call) => operation(call) === "WebCreateSupplier",
    )?.body?.variables?.input as Record<string, unknown>;
    expect(Object.keys(supplierInput).sort()).toEqual([
      "address",
      "clientRequestId",
      "name",
      "notes",
      "phone",
    ]);
    expect(supplierInput.notes).toBe("Kirim pagi");
    expect(supplierInput.clientRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    await api.saveUser({
      id: "usr-1",
      name: "Kasir",
      username: "username-baru",
      role: "CASHIER",
      email: "tidak@disimpan",
      phone: "0800",
      active: true,
      lastLogin: "",
    });
    const userInput = stub.calls.find(
      (call) => operation(call) === "WebUpdateUser",
    )?.body?.variables?.input as Record<string, unknown>;
    expect(Object.keys(userInput).sort()).toEqual(["name", "role"]);

    await api.saveSettings({
      name: "Toko",
      tagline: "",
      address: "",
      city: "",
      phone: "",
      taxId: "",
      receiptSize: "80mm",
      showPrice: true,
      defaultLocation: "WH-BACK",
      lowStockGuidance: "Hubungi gudang.",
    });
    const storeInput = stub.calls.find(
      (call) => operation(call) === "WebUpdateStoreSettings",
    )?.body?.variables?.input as Record<string, unknown>;
    expect(storeInput).toMatchObject({ lowStockGuidance: "Hubungi gudang." });
    expect(storeInput).not.toHaveProperty("receiptSize");
    expect(storeInput).not.toHaveProperty("showPrice");
    expect(storeInput).not.toHaveProperty("lowStockPercent");

    await api.saveSettings({
      name: "Toko",
      tagline: "",
      address: "",
      city: "",
      phone: "",
      taxId: "",
      receiptSize: "80mm",
      showPrice: true,
      defaultLocation: "WH-BACK",
      lowStockGuidance: "   ",
    });
    const clearedInput = stub.calls
      .filter((call) => operation(call) === "WebUpdateStoreSettings")
      .at(-1)?.body?.variables?.input as Record<string, unknown>;
    expect(clearedInput.lowStockGuidance).toBeNull();

    await api.saveReceiptSettings({
      paperSize: "80mm",
      showPrice: true,
      footer: "Terima kasih",
      autoPrint: true,
    });
    const receiptInput = stub.calls.find(
      (call) => operation(call) === "WebUpdateReceiptSettings",
    )?.body?.variables?.input as Record<string, unknown>;
    expect(receiptInput).toMatchObject({
      paperSize: "MM80",
      footerText: "Terima kasih",
    });
    expect(receiptInput).not.toHaveProperty("receiptSize");
  });
});

describe("shifts", () => {
  it("opens and closes a shift with decimal-string cash amounts", async () => {
    stub = stubFetch((request) =>
      operation(request) === "WebOpenShift"
        ? graphqlData({ openShift: shiftNode })
        : operation(request) === "WebCloseShift"
          ? graphqlData({
              closeShift: {
                ...shiftNode,
                status: "CLOSED",
                closedAt: "2026-12-08T09:00:00Z",
                expectedCash: "200000.00",
                actualCash: "190000.00",
              },
            })
          : (() => {
              throw new Error(`unexpected ${operation(request)}`);
            })(),
    );
    const repository = createApiRepository();

    const opened = await repository.openShift(150000);
    expect(opened).toMatchObject({
      id: "shift-1",
      status: "OPEN",
      openingCash: 150000,
    });
    const openInput = stub.calls[0]?.body?.variables?.input as Record<
      string,
      unknown
    >;
    expect(openInput).toEqual({ openingCash: "150000.00" });

    const closed = await repository.closeShift("shift-1", 190000);
    expect(closed).toMatchObject({
      status: "CLOSED",
      expectedCash: 200000,
      actualCash: 190000,
    });
    const closeInput = stub.calls[1]?.body?.variables?.input as Record<
      string,
      unknown
    >;
    expect(closeInput).toEqual({
      shiftId: "shift-1",
      actualCash: "190000.00",
    });
  });
});

describe("sale returns", () => {
  it("sends saleItemId lines, normalized quantities and no amounts", async () => {
    stub = stubFetch((request) =>
      operation(request) === "WebCreateSaleReturn"
        ? graphqlData({ createSaleReturn: saleReturnNode })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );

    await repository().createSaleReturn({
      saleId: "sale-1",
      items: [
        { saleItemId: "si-2", qty: "2" },
        { saleItemId: "si-1", qty: "1.2" },
      ],
      reason: "Rusak",
      refundMethod: "QRIS",
    });

    const input = stub.calls[0]?.body?.variables?.input as {
      clientReturnId: string;
      items: Array<{ saleItemId: string; qty: string }>;
      refundMethod: string | null;
    };
    expect(input.clientReturnId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(input.items).toEqual([
      { saleItemId: "si-1", qty: "1.200" },
      { saleItemId: "si-2", qty: "2.000" },
    ]);
    expect(input.refundMethod).toBe("QRIS");
    expect(JSON.stringify(input)).not.toContain("amount");
    expect(JSON.stringify(input)).not.toContain("refundAmount");
    expect(JSON.stringify(input)).not.toContain("total");
  });

  it("uses the caller-provided clientReturnId in lowercase", async () => {
    stub = stubFetch(() => graphqlData({ createSaleReturn: saleReturnNode }));

    await repository().createSaleReturn({
      clientReturnId: "ABCDEF12-3456-4789-ABCD-EF1234567890",
      saleId: "sale-1",
      items: [{ saleItemId: "si-1", qty: "1" }],
      reason: "Rusak",
    });

    const input = stub.calls[0]?.body?.variables?.input as {
      clientReturnId: string;
    };
    expect(input.clientReturnId).toBe("abcdef12-3456-4789-abcd-ef1234567890");
  });

  it("generates a fresh clientReturnId when none is provided", async () => {
    stub = stubFetch(() => graphqlData({ createSaleReturn: saleReturnNode }));

    await repository().createSaleReturn({
      saleId: "sale-1",
      items: [{ saleItemId: "si-1", qty: "1" }],
      reason: "Rusak",
    });
    await repository().createSaleReturn({
      saleId: "sale-1",
      items: [{ saleItemId: "si-1", qty: "1" }],
      reason: "Rusak",
    });

    const ids = stub.calls.map(
      (call) =>
        (call.body?.variables?.input as { clientReturnId: string })
          .clientReturnId,
    );
    expect(ids[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("sends no refundMethod for a sale without payments", async () => {
    stub = stubFetch(() => graphqlData({ createSaleReturn: saleReturnNode }));

    await repository().createSaleReturn({
      saleId: "sale-1",
      items: [{ saleItemId: "si-1", qty: "1" }],
      reason: "Rusak",
      refundMethod: null,
    });

    const input = stub.calls[0]?.body?.variables?.input as Record<
      string,
      unknown
    >;
    expect(input.refundMethod).toBeNull();
  });
});

describe("error mapping", () => {
  it("maps CONFLICT and NOT_FOUND to reload guidance", async () => {
    let attempt = 0;
    stub = stubFetch(() =>
      attempt++ === 0
        ? graphqlFailure("CONFLICT")
        : graphqlFailure("NOT_FOUND"),
    );
    const api = repository();

    await expect(api.setProductActive("prd-1", true)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Data sudah berubah. Muat ulang lalu coba lagi.",
    });
    await expect(api.setProductActive("prd-1", true)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Data tidak ditemukan. Data terbaru akan dimuat ulang.",
    });
  });

  it("keeps documented API errors instead of turning them into unknown outcomes", async () => {
    stub = stubFetch(() => graphqlFailure("SHIFT_NOT_FOUND"));
    const error = await repository()
      .setProductActive("prd-1", true)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "AppError",
      code: "SHIFT_NOT_FOUND",
      message: "Shift tidak ditemukan.",
    });
    expect(error).not.toBeInstanceOf(MutationOutcomeUnknown);
  });

  it("treats an unknown server code as an unknown outcome", async () => {
    stub = stubFetch(() => graphqlFailure("INTERNAL"));
    const error = await repository()
      .setProductActive("prd-1", true)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MutationOutcomeUnknown);
    expect(isUnknownOutcome(error)).toBe(true);
    expect(error).not.toBeInstanceOf(AppError);
  });
});

describe("customer and supplier active status", () => {
  const customer = (overrides: Record<string, unknown> = {}) => ({
    id: "",
    name: "Budi",
    phone: "",
    address: "",
    notes: "",
    outstanding: 0,
    active: true,
    ...overrides,
  });
  const supplier = (overrides: Record<string, unknown> = {}) => ({
    id: "",
    name: "PT Sumber",
    phone: "",
    address: "",
    notes: "",
    payable: 0,
    active: true,
    ...overrides,
  });

  it("sets a newly created inactive customer to inactive", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateCustomer":
          return graphqlData({ createCustomer: customerNode });
        case "WebSetCustomerActive":
          return graphqlData({
            setCustomerActive: { ...customerNode, isActive: false },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const saved = await repository().saveCustomer(customer({ active: false }));

    expect(saved.active).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateCustomer",
      "WebSetCustomerActive",
    ]);
    expect(stub.calls[1]?.body?.variables).toEqual({
      id: "cus-1",
      active: false,
    });
  });

  it("deactivates an active customer on edit", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateCustomer":
          return graphqlData({ updateCustomer: customerNode });
        case "WebSetCustomerActive":
          return graphqlData({
            setCustomerActive: { ...customerNode, isActive: false },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const saved = await repository().saveCustomer(
      customer({ id: "cus-1", active: false }),
    );

    expect(saved.active).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateCustomer",
      "WebSetCustomerActive",
    ]);
  });

  it("activates an inactive customer on edit", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateCustomer":
          return graphqlData({
            updateCustomer: { ...customerNode, isActive: false },
          });
        case "WebSetCustomerActive":
          return graphqlData({
            setCustomerActive: { ...customerNode, isActive: true },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const saved = await repository().saveCustomer(
      customer({ id: "cus-1", active: true }),
    );

    expect(saved.active).toBe(true);
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateCustomer",
      "WebSetCustomerActive",
    ]);
  });

  it("does not call set-active when the status is unchanged", async () => {
    stub = stubFetch(() => graphqlData({ updateCustomer: customerNode }));

    await repository().saveCustomer(customer({ id: "cus-1", active: true }));

    expect(stub.calls.map(operation)).toEqual(["WebUpdateCustomer"]);
  });

  it("sets a newly created inactive supplier to inactive", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateSupplier":
          return graphqlData({ createSupplier: supplierNode });
        case "WebSetSupplierActive":
          return graphqlData({
            setSupplierActive: { ...supplierNode, isActive: false },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const saved = await repository().saveSupplier(supplier({ active: false }));

    expect(saved.active).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateSupplier",
      "WebSetSupplierActive",
    ]);
  });

  it("keeps the created supplier id when set-active response is lost", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateSupplier":
          return graphqlData({ createSupplier: supplierNode });
        case "WebSetSupplierActive":
          return jsonResponse({ message: "boom" }, 503);
        case "WebSuppliers":
          return graphqlData({ suppliers: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveSupplier(supplier({ active: false }))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "sup-1",
      created: true,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Status tidak diketahui. Muat ulang dan periksa data terbaru sebelum mencoba lagi.",
    });
    expect(isUnknownOutcome(error)).toBe(true);
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateSupplier",
      "WebSetSupplierActive",
      "WebSuppliers",
    ]);
  });

  it("keeps the created customer id when set-active response is lost", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateCustomer":
          return graphqlData({ createCustomer: customerNode });
        case "WebSetCustomerActive":
          return jsonResponse({ message: "boom" }, 503);
        case "WebCustomers":
          return graphqlData({
            customers: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveCustomer(customer({ active: false }))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "cus-1",
      created: true,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Status tidak diketahui. Muat ulang dan periksa data terbaru sebelum mencoba lagi.",
    });
    expect(isUnknownOutcome(error)).toBe(true);
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateCustomer",
      "WebSetCustomerActive",
      "WebCustomers",
    ]);
  });

  it("throws a partial-save error with created false and the original error on customer update", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateCustomer":
          return graphqlData({ updateCustomer: customerNode });
        case "WebSetCustomerActive":
          return graphqlFailure("FORBIDDEN", "Anda tidak punya akses.");
        case "Me":
          return graphqlData({ me: meNode });
        case "WebCustomers":
          return graphqlData({
            customers: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveCustomer(customer({ id: "cus-1", active: false }))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "cus-1",
      created: false,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Anda tidak punya akses.",
    });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
    expect(((error as { cause?: unknown }).cause as AppError).code).toBe(
      "FORBIDDEN",
    );
    expect(isUnknownOutcome(error)).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateCustomer",
      "WebSetCustomerActive",
      "Me",
      "WebCustomers",
    ]);
  });

  it("throws a partial-save error with created false and the original error on supplier update", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateSupplier":
          return graphqlData({ updateSupplier: supplierNode });
        case "WebSetSupplierActive":
          return graphqlFailure("FORBIDDEN", "Anda tidak punya akses.");
        case "Me":
          return graphqlData({ me: meNode });
        case "WebSuppliers":
          return graphqlData({
            suppliers: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveSupplier(supplier({ id: "sup-1", active: false }))
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "sup-1",
      created: false,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Anda tidak punya akses.",
    });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
    expect(isUnknownOutcome(error)).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateSupplier",
      "WebSetSupplierActive",
      "Me",
      "WebSuppliers",
    ]);
  });
});

describe("partial product creation", () => {
  it("keeps the created product id when set-active response is lost", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          return graphqlData({ createProduct: productNode });
        case "WebSetProductActive":
          return jsonResponse({ message: "boom" }, 503);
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

    const error = await repository()
      .saveProduct({ ...product, active: false })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "prd-1",
      created: true,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Status tidak diketahui. Muat ulang dan periksa data terbaru sebelum mencoba lagi.",
    });
    expect(isUnknownOutcome(error)).toBe(true);
    expect(stub.calls.map(operation)).toEqual([
      "WebCategories",
      "WebCreateProduct",
      "WebSetProductActive",
      "WebProducts",
      "WebStockBalances",
    ]);
  });

  it("throws a partial-save error with created false and the original error on product update", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebUpdateProduct":
          return graphqlData({ updateProduct: productNode });
        case "WebSetProductActive":
          return graphqlFailure("FORBIDDEN", "Anda tidak punya akses.");
        case "Me":
          return graphqlData({ me: meNode });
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

    const error = await repository()
      .saveProduct({ ...product, id: "prd-1", active: false })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "prd-1",
      created: false,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Anda tidak punya akses.",
    });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
    expect(isUnknownOutcome(error)).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebCategories",
      "WebUpdateProduct",
      "WebSetProductActive",
      "Me",
      "WebProducts",
      "WebStockBalances",
    ]);
  });
});

describe("partial user creation", () => {
  it("keeps the created user id when set-active response is lost", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateUser":
          return graphqlData({ createUser: userNode });
        case "WebSetUserActive":
          return jsonResponse({ message: "boom" }, 503);
        case "WebUsers":
          return graphqlData({ users: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveUser(
        {
          id: "",
          name: "Kasir",
          username: "kasir",
          role: "CASHIER",
          email: "",
          phone: "",
          active: false,
          lastLogin: "",
        },
        "rahasia",
      )
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "usr-1",
      created: true,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Status tidak diketahui. Muat ulang dan periksa data terbaru sebelum mencoba lagi.",
    });
    expect(isUnknownOutcome(error)).toBe(true);
    expect(stub.calls.map(operation)).toEqual([
      "WebCreateUser",
      "WebSetUserActive",
      "WebUsers",
    ]);
  });

  it("throws a partial-save error with created false and the original error on user update", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebUpdateUser":
          return graphqlData({ updateUser: userNode });
        case "WebSetUserActive":
          return graphqlFailure("FORBIDDEN", "Anda tidak punya akses.");
        case "Me":
          return graphqlData({ me: meNode });
        case "WebUsers":
          return graphqlData({ users: { pageInfo: emptyPage, items: [] } });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });

    const error = await repository()
      .saveUser(
        {
          id: "usr-1",
          name: "Kasir",
          username: "kasir",
          role: "CASHIER",
          email: "",
          phone: "",
          active: false,
          lastLogin: "",
        },
        "rahasia",
      )
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PartialSaveError",
      savedId: "usr-1",
      created: false,
      message:
        "Data tersimpan, tetapi status aktif gagal diubah. Anda tidak punya akses.",
    });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
    expect(isUnknownOutcome(error)).toBe(false);
    expect(stub.calls.map(operation)).toEqual([
      "WebUpdateUser",
      "WebSetUserActive",
      "Me",
      "WebUsers",
    ]);
  });
});

describe("product active status", () => {
  it("does not call setProductActive when the saved product already matches", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateProduct":
          return graphqlData({ createProduct: productNode });
        case "WebUpdateProduct":
          return graphqlData({ updateProduct: productNode });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = repository();

    await api.saveProduct({ ...product, active: true });
    expect(stub.calls.map(operation)).toEqual([
      "WebCategories",
      "WebCreateProduct",
    ]);

    await api.saveProduct({ ...product, id: "prd-1", active: true });
    expect(stub.calls.map(operation)).toEqual([
      "WebCategories",
      "WebCreateProduct",
      "WebCategories",
      "WebUpdateProduct",
    ]);
  });
});
