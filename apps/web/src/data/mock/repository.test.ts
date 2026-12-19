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
    const [first] = await repo.listProducts();
    const created = await repo.saveProduct({
      ...first!,
      id: "",
      sku: "MOCK-UNIT-DELETE",
      barcode: "2999000000001",
      name: "Mock Unit Delete",
      unit: "Pcs",
      units: [
        {
          id: "PU-NEW-BASE",
          name: "Pcs",
          conversionQty: 1,
          sellingPrice: 1000,
          barcode: "2999000000001",
          isBase: true,
        },
        {
          id: "PU-NEW-EXTRA",
          name: "Dus",
          conversionQty: 12,
          sellingPrice: 12000,
          barcode: "2999000000002",
          isBase: false,
        },
      ],
    });
    expect(created.units).toHaveLength(2);
    const base = created.units!.find((unit) => unit.conversionQty === 1)!;
    const extra = created.units!.find((unit) => unit.conversionQty !== 1)!;

    const saved = await repo.saveProduct({ ...created, units: [base] });

    expect(saved.units).toHaveLength(1);
    expect(saved.units?.[0]?.id).toBe(base.id);
    const reloaded = (await repo.listProducts()).find(
      (product) => product.id === created.id,
    );
    expect(reloaded?.units?.some((unit) => unit.id === extra.id)).toBe(false);
  });

  it("rejects removing a referenced unit in mock mode", async () => {
    const repo = await freshMockRepository();
    const [products, transfers, purchases, sales] = await Promise.all([
      repo.listProducts(),
      repo.listTransfers(),
      repo.listPurchases(),
      repo.listSales(),
    ]);
    const productsById = new Map(
      products.map((product) => [product.id, product]),
    );
    const referenced = new Set<string>();
    const addReference = (
      productId: string,
      productUnitId: string | undefined,
      unitName: string | undefined,
    ) => {
      if (productUnitId) {
        referenced.add(productUnitId);
        return;
      }
      const unit = productsById
        .get(productId)
        ?.units?.find((entry) => entry.name === unitName);
      if (unit) referenced.add(unit.id);
    };
    for (const transfer of transfers) {
      for (const item of transfer.items ?? []) {
        addReference(item.productId, item.productUnitId, item.unit);
      }
    }
    for (const purchase of purchases) {
      for (const item of purchase.items ?? []) {
        addReference(item.productId, item.productUnitId, item.unitName);
      }
    }
    for (const sale of sales) {
      for (const item of sale.items) {
        addReference(item.productId, item.productUnitId, item.unit);
      }
    }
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

  it("rejects removing a unit referenced by a mock purchase", async () => {
    const repo = await freshMockRepository();
    const product = (await repo.listProducts()).find(
      (entry) => (entry.units?.length ?? 0) > 1,
    )!;
    const unitToKeep = product.units!.find((unit) => unit.conversionQty === 1)!;
    const purchasedUnit = product.units!.find(
      (unit) => unit.id !== unitToKeep.id,
    )!;

    await repo.createPurchase({
      supplierName: "PT Uji",
      invoice: `INV-MOCK-UNIT-${Date.now()}`,
      due: "2026-12-31",
      items: [
        {
          productId: product.id,
          productName: product.name,
          productUnitId: purchasedUnit.id,
          unitName: purchasedUnit.name,
          quantity: 1,
          unitCost: 1000,
        },
      ],
    });

    await expect(
      repo.saveProduct({ ...product, units: [unitToKeep] }),
    ).rejects.toThrow("Unit produk sudah dipakai transaksi");
  });

  it("rejects saving a product with an unknown category", async () => {
    const repo = await freshMockRepository();
    const [first] = await repo.listProducts();

    await expect(
      repo.saveProduct({ ...first!, category: "Tidak Ada" }),
    ).rejects.toThrow("Kategori produk tidak ditemukan.");
  });

  it("validates and changes the signed-in mock user's password", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    expect(await repo.listSessions()).toHaveLength(2);

    await expect(
      repo.changePassword("password-salah", "password-baru-123"),
    ).rejects.toThrow("Password saat ini salah.");
    await expect(repo.changePassword("tokojojo123", "pendek")).rejects.toThrow(
      "Password baru minimal 12 karakter.",
    );
    await expect(
      repo.changePassword("tokojojo123", "tokojojo_dev"),
    ).rejects.toThrow("password demo");
    await expect(
      repo.changePassword("tokojojo123", "tokojojo123"),
    ).rejects.toThrow("password demo");

    await repo.changePassword("tokojojo123", "password-baru-123");
    const sessions = await repo.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.current).toBe(true);
    await expect(repo.login("owner", "tokojojo123")).rejects.toThrow(
      "Nama pengguna atau kata sandi salah",
    );
    const loggedIn = await repo.login("owner", "password-baru-123");
    expect(loggedIn.id).toBe("USR-01");
  });

  it("supports changing a temporary password after signing in", async () => {
    const repo = await freshMockRepository();
    const temporary = await repo.resetUserPassword("USR-03");
    await repo.login("kasir", temporary);
    await repo.changePassword(temporary, "password-kasir-baru");
    const loggedIn = await repo.login("kasir", "password-kasir-baru");
    expect(loggedIn.id).toBe("USR-03");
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

  it("opens one shift per user, scopes cashier history, and closes it", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    expect(await repo.currentShift()).toBeNull();

    await expect(repo.openShift(1.5)).rejects.toThrow("rupiah bulat");
    const opened = await repo.openShift(150000);
    expect(opened).toMatchObject({
      status: "OPEN",
      openingCash: 150000,
      userName: "Ko Jojo Halim",
    });
    expect((await repo.currentShift())?.id).toBe(opened.id);
    await expect(repo.openShift(100000)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect((await repo.listShifts()).map((shift) => shift.id)).toContain(
      opened.id,
    );
    await repo.createCashFlow({
      time: new Date().toISOString(),
      type: "IN",
      category: "Tambahan kas",
      method: "TUNAI",
      amount: 25000,
      reference: "TEST-SHIFT",
    });

    const closed = await repo.closeShift(opened.id, 175000);
    expect(closed).toMatchObject({
      status: "CLOSED",
      expectedCash: 175000,
      actualCash: 175000,
    });
    expect(await repo.currentShift()).toBeNull();
    await expect(repo.closeShift(opened.id, 175000)).rejects.toMatchObject({
      code: "SHIFT_CLOSED",
    });
    const ownerShifts = await repo.listShifts();
    const timestamps = ownerShifts.map((shift) => Date.parse(shift.openedAt));
    expect(timestamps).toEqual([...timestamps].sort((a, b) => b - a));

    await repo.login("kasir", "tokojojo123");
    const cashierShifts = await repo.listShifts();
    expect(cashierShifts.length).toBeGreaterThan(0);
    expect(cashierShifts.every((shift) => shift.userId === "USR-03")).toBe(
      true,
    );
    await repo.login("gudang", "tokojojo123");
    await expect(repo.currentShift()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(repo.listShifts()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("runs return validation before the cash-shift guard and allows non-cash refunds without a shift", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    const sales = await repo.listSales();
    const sale = sales.find(
      (entry) =>
        entry.status === "COMPLETED" &&
        entry.method === "TUNAI" &&
        entry.items.some((item) => item.quantity > item.returned),
    )!;
    const item = sale.items.find((entry) => entry.quantity > entry.returned)!;

    await expect(
      repo.createSaleReturn({
        saleId: sale.id,
        items: [{ saleItemId: item.id, qty: String(item.quantity + 1) }],
        reason: "Rusak",
        refundMethod: "TUNAI",
      }),
    ).rejects.toThrow("melebihi jumlah yang tersisa");

    const result = await repo.createSaleReturn({
      saleId: sale.id,
      items: [{ saleItemId: item.id, qty: "1" }],
      reason: "Rusak",
      refundMethod: "QRIS",
    });
    expect(result.refundMethod).toBe("QRIS");
  });

  it("uses the refund method and shift owner when computing expected cash", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    const sales = await repo.listSales();
    const saleFor = (method: "TUNAI" | "QRIS") =>
      sales.find(
        (entry) =>
          entry.status === "COMPLETED" &&
          entry.method === method &&
          entry.items.some((item) => item.quantity > item.returned),
      )!;
    const cashSale = saleFor("TUNAI");
    const qrisSale = saleFor("QRIS");
    const lineFor = (sale: typeof cashSale) => {
      const item = sale.items.find((entry) => entry.quantity > entry.returned)!;
      return { saleItemId: item.id, qty: "1" };
    };

    const opened = await repo.openShift(100000);
    await repo.createSaleReturn({
      saleId: cashSale.id,
      items: [lineFor(cashSale)],
      reason: "Rusak",
      refundMethod: "QRIS",
    });
    const cashRefund = await repo.createSaleReturn({
      saleId: qrisSale.id,
      items: [lineFor(qrisSale)],
      reason: "Rusak",
      refundMethod: "TUNAI",
    });
    const closed = await repo.closeShift(
      opened.id,
      100000 - cashRefund.cashRefund,
    );
    expect(cashRefund.cashRefund).toBeGreaterThan(0);
    expect(closed.expectedCash).toBe(100000 - cashRefund.cashRefund);
  });

  it("scopes mock manual cash flows to the active user's shift", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    const ownerShift = await repo.openShift(100000);
    await repo.login("kasir", "tokojojo123");
    const cashierShift = await repo.openShift(50000);
    await repo.login("owner", "tokojojo123");
    await repo.createCashFlow({
      time: new Date().toISOString(),
      type: "IN",
      category: "Tambahan kas",
      method: "TUNAI",
      amount: 25000,
      reference: "OWNER-ONLY",
    });

    const closedOwner = await repo.closeShift(ownerShift.id, 125000);
    expect(closedOwner.expectedCash).toBe(125000);
    await repo.login("kasir", "tokojojo123");
    const closedCashier = await repo.closeShift(cashierShift.id, 50000);
    expect(closedCashier.expectedCash).toBe(50000);
  });

  it("requires an open shift for cash refunds and subtracts refunds from expected cash", async () => {
    const repo = await freshMockRepository();
    await repo.login("owner", "tokojojo123");
    const sales = await repo.listSales();
    const sale = sales.find(
      (entry) =>
        entry.status === "COMPLETED" &&
        entry.method === "TUNAI" &&
        entry.items.some((item) => item.quantity > item.returned),
    )!;
    const item = sale.items.find((entry) => entry.quantity > entry.returned)!;
    const request = {
      saleId: sale.id,
      items: [{ saleItemId: item.id, qty: "1" }],
      reason: "Rusak",
      refundMethod: "TUNAI" as const,
    };

    await expect(repo.createSaleReturn(request)).rejects.toMatchObject({
      code: "SHIFT_NOT_FOUND",
    });
    const opened = await repo.openShift(100000);
    const result = await repo.createSaleReturn(request);
    expect(result.cashRefund).toBeGreaterThan(0);
    const closed = await repo.closeShift(opened.id, 100000 - result.cashRefund);
    expect(closed.expectedCash).toBe(100000 - result.cashRefund);
  });
});
