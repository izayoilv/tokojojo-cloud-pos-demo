import { beforeEach, describe, expect, it, vi } from "vitest";

async function freshMockRepository() {
  vi.resetModules();
  return (await import("./repository")).mockRepository;
}

describe("mock dashboard stock balances", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("starts with the seeded product categories", async () => {
    const repo = await freshMockRepository();
    const categories = await repo.listCategories();

    expect(categories).toEqual(expect.arrayContaining(["Sembako", "Minuman"]));
    expect(categories).toEqual([...new Set(categories)].sort());
  });

  it("creates and renames categories, updating products and rejecting conflicts", async () => {
    const repo = await freshMockRepository();

    expect(await repo.createCategory("  Minuman Dingin  ")).toBe(
      "Minuman Dingin",
    );
    expect(await repo.listCategories()).toContain("Minuman Dingin");
    await expect(repo.createCategory("Minuman Dingin")).rejects.toThrow(
      "Nama kategori sudah dipakai.",
    );
    await expect(repo.createCategory("  ")).rejects.toThrow(
      "Nama kategori wajib diisi.",
    );

    expect(await repo.renameCategory("Sembako", "Bahan Pokok")).toBe(
      "Bahan Pokok",
    );
    const categories = await repo.listCategories();
    expect(categories).toContain("Bahan Pokok");
    expect(categories).not.toContain("Sembako");
    const products = await repo.listProducts();
    expect(products.some((product) => product.category === "Bahan Pokok")).toBe(
      true,
    );
    expect(products.some((product) => product.category === "Sembako")).toBe(
      false,
    );
    await expect(
      repo.renameCategory("Bahan Pokok", "Minuman Dingin"),
    ).rejects.toThrow("Nama kategori sudah dipakai.");
    await expect(repo.renameCategory("Tidak Ada", "Baru")).rejects.toThrow(
      "Kategori tidak ditemukan.",
    );
    await expect(repo.renameCategory("Bahan Pokok", "  ")).rejects.toThrow(
      "Nama kategori wajib diisi.",
    );
  });

  it("removes an unreferenced omitted unit when updating a product", async () => {
    const repo = await freshMockRepository();
    const [products, transfers, sales] = await Promise.all([
      repo.listProducts(),
      repo.listTransfers(),
      repo.listSales(),
    ]);
    const referenced = new Set(
      [
        ...transfers.flatMap((transfer) =>
          (transfer.items ?? []).map((item) => item.productUnitId),
        ),
        ...sales.flatMap((sale) =>
          sale.items.map((item) => item.productUnitId),
        ),
      ].filter((id): id is string => Boolean(id)),
    );
    const target = products.find((product) => {
      const units = product.units ?? [];
      return (
        units.some(
          (unit) => unit.conversionQty === 1 && !referenced.has(unit.id),
        ) &&
        units.some(
          (unit) => unit.conversionQty !== 1 && !referenced.has(unit.id),
        )
      );
    });
    expect(target).toBeDefined();
    const removable = target!.units!.find(
      (unit) => unit.conversionQty !== 1 && !referenced.has(unit.id),
    )!;

    const saved = await repo.saveProduct({
      ...target!,
      units: target!.units!.filter((unit) => unit.id !== removable.id),
    });

    expect(saved.units).toHaveLength(target!.units!.length - 1);
    expect(saved.units?.some((unit) => unit.id === removable.id)).toBe(false);
    const reloaded = (await repo.listProducts()).find(
      (product) => product.id === target!.id,
    );
    expect(reloaded?.units?.some((unit) => unit.id === removable.id)).toBe(
      false,
    );
  });

  it("rejects removing a referenced unit in mock mode", async () => {
    const repo = await freshMockRepository();
    const [products, transfers, sales] = await Promise.all([
      repo.listProducts(),
      repo.listTransfers(),
      repo.listSales(),
    ]);
    const referenced = new Set(
      [
        ...transfers.flatMap((transfer) =>
          (transfer.items ?? []).map((item) => item.productUnitId),
        ),
        ...sales.flatMap((sale) =>
          sale.items.map((item) => item.productUnitId),
        ),
      ].filter((id): id is string => Boolean(id)),
    );
    const target = products.find((product) => {
      const units = product.units ?? [];
      return (
        units.some((unit) => referenced.has(unit.id)) &&
        units.some(
          (unit) => unit.conversionQty === 1 && !referenced.has(unit.id),
        )
      );
    });
    expect(target).toBeDefined();
    const removable = target!.units!.find((unit) => referenced.has(unit.id))!;

    await expect(
      repo.saveProduct({
        ...target!,
        units: target!.units!.filter((unit) => unit.id !== removable.id),
      }),
    ).rejects.toThrow("Unit produk sudah dipakai transaksi");
    const reloaded = (await repo.listProducts()).find(
      (product) => product.id === target!.id,
    );
    expect(reloaded?.units?.some((unit) => unit.id === removable.id)).toBe(
      true,
    );
  });

  it("rejects saving a product with an unknown category", async () => {
    const repo = await freshMockRepository();
    const [first] = await repo.listProducts();

    await expect(
      repo.saveProduct({ ...first!, category: "Tidak Ada" }),
    ).rejects.toThrow("Kategori produk tidak ditemukan.");
  });

  it("derives low stock from each product-location balance", async () => {
    const repo = await freshMockRepository();
    const products = await repo.listProducts();
    const target = products[0]!;
    await repo.saveProduct({
      ...target,
      warehouseStock: 20,
      storeStock: 20,
      minStock: 25,
      minStoreStock: 10,
      active: true,
    });

    const summary = await repo.getDashboardSummary("ALL");

    expect(
      summary.lowStock.filter((row) => row.productId === target.id),
    ).toEqual([
      {
        productId: target.id,
        productName: target.name,
        sku: target.sku,
        location: "WH-BACK",
        qty: 20,
        minQty: 25,
        status: "MENIPIS",
      },
    ]);
    expect(
      summary.stockStatus.aman +
        summary.stockStatus.menipis +
        summary.stockStatus.habis,
    ).toBe(products.length * 2);
  });

  it("includes inactive products with the same policy as the API", async () => {
    const repo = await freshMockRepository();
    const products = await repo.listProducts();
    const target = products[0]!;
    await repo.saveProduct({
      ...target,
      warehouseStock: 0,
      storeStock: 20,
      minStock: 25,
      minStoreStock: 10,
      active: false,
    });

    const summary = await repo.getDashboardSummary("ALL");
    const rows = summary.lowStock.filter((row) => row.productId === target.id);

    expect(rows).toEqual([
      {
        productId: target.id,
        productName: target.name,
        sku: target.sku,
        location: "WH-BACK",
        qty: 0,
        minQty: 25,
        status: "HABIS",
      },
    ]);
    expect(
      summary.stockStatus.aman +
        summary.stockStatus.menipis +
        summary.stockStatus.habis,
    ).toBe(products.length * 2);
  });
});
