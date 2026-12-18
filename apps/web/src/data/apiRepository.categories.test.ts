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
import { MutationOutcomeUnknown, resetKeyedIntents } from "./mutations";

const operation = (request: StubRequest) => request.body?.operationName;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const categoryNodes = [
  { id: "cat-1", name: "Sembako" },
  { id: "cat-2", name: "Minuman" },
];
const emptyPage = { page: 1, pageSize: 100, total: 0, totalPages: 1 };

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

describe("API repository categories", () => {
  it("keys createCategory, replays after an unknown outcome, and releases after success", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({
            categories: [{ id: "cat-1", name: "Sembako" }],
          });
        case "WebCreateCategory": {
          attempts += 1;
          if (attempts === 1) return jsonResponse({ message: "boom" }, 503);
          const input = request.body?.variables?.input as { name?: string };
          const name = input?.name ?? "Minuman";
          return graphqlData({
            createCategory: { id: `cat-${attempts}`, name },
          });
        }
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.createCategory("  Minuman  ")).rejects.toBeInstanceOf(
      MutationOutcomeUnknown,
    );
    expect(
      stub.calls.map(operation).filter((name) => name === "WebCategories"),
    ).toHaveLength(1);
    expect(await api.createCategory("Minuman")).toBe("Minuman");
    expect(await api.createCategory("Minuman")).toBe("Minuman");
    expect(await api.createCategory("Teh")).toBe("Teh");

    const inputs = stub.calls
      .filter((call) => operation(call) === "WebCreateCategory")
      .map((call) => call.body?.variables?.input as Record<string, unknown>);
    expect(inputs).toHaveLength(4);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[0]?.name).toBe("Minuman");
    expect(inputs[1]?.clientRequestId).toBe(inputs[0]?.clientRequestId);
    expect(inputs[2]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
    expect(inputs[3]?.name).toBe("Teh");
    expect(inputs[3]?.clientRequestId).not.toBe(inputs[2]?.clientRequestId);
  });

  it("releases the createCategory key after a definite CONFLICT", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCreateCategory":
          attempts += 1;
          return attempts === 1
            ? graphqlFailure("CONFLICT", "Nama kategori sudah dipakai.")
            : graphqlData({
                createCategory: { id: "cat-2", name: "Minuman" },
              });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(api.createCategory("Minuman")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await api.createCategory("Minuman");

    const inputs = stub.calls
      .filter((call) => operation(call) === "WebCreateCategory")
      .map((call) => call.body?.variables?.input as Record<string, unknown>);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.clientRequestId).toMatch(UUID);
    expect(inputs[1]?.clientRequestId).not.toBe(inputs[0]?.clientRequestId);
  });

  it("rejects a blank category name before sending a request", async () => {
    stub = stubFetch(() => {
      throw new Error("blank category must not reach the network");
    });
    const api = createApiRepository();

    await expect(api.createCategory("   ")).rejects.toThrow(
      "Nama kategori wajib diisi.",
    );
    await expect(api.renameCategory("Sembako", "   ")).rejects.toThrow(
      "Nama kategori wajib diisi.",
    );
    expect(stub.calls).toHaveLength(0);
  });

  it("renames a category by resolving its id and sends the updated name", async () => {
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({ categories: categoryNodes });
        case "WebUpdateCategory":
          return graphqlData({
            updateCategory: { id: "cat-1", name: "Bahan Pokok" },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    expect(await api.renameCategory("Sembako", "Bahan Pokok")).toBe(
      "Bahan Pokok",
    );
    const update = stub.calls.find(
      (call) => operation(call) === "WebUpdateCategory",
    );
    expect(update?.body?.variables).toMatchObject({
      id: "cat-1",
      input: { name: "Bahan Pokok" },
    });
    expect(update?.body?.variables).not.toHaveProperty("input.clientRequestId");
  });

  it("refreshes categories and products after an unknown rename outcome", async () => {
    let attempts = 0;
    stub = stubFetch((request) => {
      switch (operation(request)) {
        case "WebCategories":
          return graphqlData({ categories: categoryNodes });
        case "WebUpdateCategory":
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ message: "boom" }, 503)
            : graphqlData({
                updateCategory: { id: "cat-1", name: "Bahan Pokok" },
              });
        case "WebProducts":
          return graphqlData({
            products: { pageInfo: emptyPage, items: [] },
          });
        default:
          throw new Error(`unexpected ${operation(request)}`);
      }
    });
    const api = createApiRepository();

    await expect(
      api.renameCategory("Sembako", "Bahan Pokok"),
    ).rejects.toBeInstanceOf(MutationOutcomeUnknown);
    expect(stub.calls.map(operation)).toEqual([
      "WebCategories",
      "WebUpdateCategory",
      "WebCategories",
      "WebProducts",
    ]);
    expect(await api.renameCategory("Sembako", "Bahan Pokok")).toBe(
      "Bahan Pokok",
    );
  });

  it("reports a missing category before updating", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "WebCategories") {
        return graphqlData({ categories: [] });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });
    const api = createApiRepository();

    await expect(
      api.renameCategory("Tidak Ada", "Kategori Baru"),
    ).rejects.toThrow("Kategori tidak ditemukan.");
    expect(stub.calls.map(operation)).not.toContain("WebUpdateCategory");
  });
});
