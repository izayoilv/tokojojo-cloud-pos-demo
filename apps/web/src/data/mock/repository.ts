import { validateProductInput } from "../../features/products/productValidation";
import {
  baseUnit,
  baseUnitCost,
  dailySalesSeries,
  type DateRange,
  inventoryValue,
  productUnits,
  recordsCashRefund,
  recordsInRange,
  salesInRange,
  salesKpis,
  saleTotals,
  stockStatus,
} from "../../lib/calc";
import {
  decimalToScaled,
  moneyToScaled,
  quantityCompare,
  quantityToNumber,
  quantityToScaled,
  scaledMultiply,
  scaledPercentage,
  scaledToNumber,
} from "../../lib/decimal";
import { AppError } from "../graphql/errors";
import type {
  AuditEvent,
  CashFlow,
  Customer,
  DashboardData,
  Device,
  DeviceStatus,
  FinanceReportData,
  InventoryReportData,
  LocationCode,
  Opname,
  Payable,
  PaymentMethod,
  Product,
  Purchase,
  PurchaseItem,
  ReceiptSettings,
  Receivable,
  Sale,
  SaleItem,
  SalesReportData,
  SalesReportGroup,
  Shift,
  StockMovement,
  StoreSettings,
  Supplier,
  Transfer,
  TransferItem,
  User,
  WebSession,
} from "../types";
import { demoMode, demoPassword } from "./demoAuth";
import { payables, products, sales, settings, transfers, users } from "./mock";
import {
  auditEvents,
  cashFlows,
  customers,
  devices,
  opnames,
  purchases,
  receiptSettings,
  receivables,
  shifts,
  stockMovements,
  suppliers,
  webSessions,
} from "./mockExtra";

const delay = (milliseconds = 180) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const clone = <Value>(value: Value): Value => structuredClone(value);

function balanceStatus(
  qty: number,
  minQty: number | null,
): "AMAN" | "MENIPIS" | "HABIS" {
  if (quantityCompare(qty, 0) <= 0) return "HABIS";
  if (minQty !== null && quantityCompare(qty, minQty) <= 0) return "MENIPIS";
  return "AMAN";
}

function transferBaseQty(product: Product, item: TransferItem): number {
  const unit = item.productUnitId
    ? productUnits(product).find((entry) => entry.id === item.productUnitId)
    : null;
  return item.quantity * (unit?.conversionQty ?? 1);
}

function saleItemBaseQty(item: SaleItem, quantity = item.quantity): number {
  const product = localProducts.find((entry) => entry.id === item.productId);
  if (!product) return quantity;
  const unit = item.productUnitId
    ? productUnits(product).find((entry) => entry.id === item.productUnitId)
    : productUnits(product).find((entry) => entry.name === item.unit);
  return quantity * (unit?.conversionQty ?? 1);
}

let localProducts = clone(products);
let localCategories = [
  ...new Set(localProducts.map((product) => product.category)),
].sort();
let localCustomers = clone(customers);
let localSuppliers = clone(suppliers);
let localTransfers = clone(transfers);
let localCashFlows = clone(cashFlows);
let localDevices = clone(devices);
let localSessions = clone(webSessions);
let localShifts = clone(shifts);
const localCashFlowShifts = new Map<string, string>();
let localOpnames = clone(opnames);
let localUsers = clone(users);
let activeUserId: string | null = null;
const temporaryPasswords = new Map<string, string>();
const changedPasswords = new Map<string, string>();
const sessionPasswords = new Map<string, string>();
let localSettings = clone(settings);
let localReceiptSettings = clone(receiptSettings);
let localPurchases = clone(purchases);
let localPayables = clone(payables);
let localMovements = clone(stockMovements);
let localSales = clone(sales);

const nextId = (prefix: string, values: Array<{ id: string }>) => {
  const highest = values.reduce((max, value) => {
    const suffix = Number(/(\d+)$/.exec(value.id)?.[1] ?? 0);
    return Number.isFinite(suffix) ? Math.max(max, suffix) : max;
  }, 0);

  return `${prefix}-${String(highest + 1).padStart(3, "0")}`;
};

function activeOpenShift(): Shift | null {
  if (!activeUserId) return null;
  return (
    localShifts.find(
      (shift) => shift.userId === activeUserId && shift.status === "OPEN",
    ) ?? null
  );
}

function resolveOpnameItems(
  location: LocationCode,
  items: Array<{ productId: string; physicalQty: number }>,
): Opname["items"] {
  if (items.length === 0) {
    throw new Error("Tambahkan minimal satu produk.");
  }

  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.productId)) {
      throw new Error("Produk tidak boleh duplikat.");
    }
    ids.add(item.productId);
    if (!Number.isInteger(item.physicalQty) || item.physicalQty < 0) {
      throw new Error("Jumlah fisik harus angka bulat nol atau lebih.");
    }
  }

  return items.map((item) => {
    const product = localProducts.find((entry) => entry.id === item.productId);
    if (!product) {
      throw new Error("Produk tidak ditemukan.");
    }
    return {
      productId: product.id,
      productName: product.name,
      systemQty:
        location === "WH-BACK" ? product.warehouseStock : product.storeStock,
      physicalQty: item.physicalQty,
    };
  });
}

function syncSupplierPayable(supplierName: string): void {
  const name = supplierName.trim();
  const outstanding = localPayables
    .filter((item) => item.supplierName === name)
    .reduce((sum, item) => sum + Math.max(0, item.total - item.paid), 0);
  const existing = localSuppliers.find((supplier) => supplier.name === name);

  if (existing) {
    localSuppliers = localSuppliers.map((supplier) =>
      supplier.name === name ? { ...supplier, payable: outstanding } : supplier,
    );
    return;
  }

  localSuppliers = [
    ...localSuppliers,
    {
      id: nextId("SUP", localSuppliers),
      name,
      phone: "",
      address: "",
      notes: "",
      payable: outstanding,
      active: true,
    },
  ];
}

function prepareSaleReturn(
  sale: Sale,
  returns: Array<{ productId: string; quantity: number }>,
  reason: string,
) {
  if (sale.status === "VOIDED" || sale.status === "RETURNED") {
    throw new Error("Transaksi ini tidak dapat diretur.");
  }

  if (!reason.trim()) {
    throw new Error("Alasan retur wajib diisi.");
  }

  if (returns.length === 0) {
    throw new Error("Pilih minimal satu barang untuk diretur.");
  }

  if (new Set(returns.map((item) => item.productId)).size !== returns.length) {
    throw new Error("Produk retur tidak boleh duplikat.");
  }

  for (const request of returns) {
    if (!sale.items.some((item) => item.productId === request.productId)) {
      throw new Error("Produk retur tidak ada pada transaksi ini.");
    }
  }

  let refund = 0;
  const nextItems = sale.items.map((item) => {
    const request = returns.find((entry) => entry.productId === item.productId);

    if (!request) return item;

    const remaining = item.quantity - item.returned;

    if (
      !Number.isInteger(request.quantity) ||
      request.quantity <= 0 ||
      request.quantity > remaining
    ) {
      throw new Error(
        `Jumlah retur ${item.name} melebihi jumlah yang tersisa.`,
      );
    }

    refund += request.quantity * (item.price - item.discount);

    return { ...item, returned: item.returned + request.quantity };
  });
  return { refund, nextItems };
}

async function applySaleReturn(
  id: string,
  returns: Array<{ productId: string; quantity: number }>,
  reason: string,
  refundMethod: PaymentMethod | null,
  shiftId: string | null,
): Promise<Sale> {
  await delay();
  const sale = localSales.find((item) => item.id === id);

  if (!sale) {
    throw new Error("Transaksi tidak ditemukan.");
  }

  const { refund, nextItems } = prepareSaleReturn(sale, returns, reason);
  const fullyReturned = nextItems.every(
    (item) => item.returned >= item.quantity,
  );
  const updated: Sale = {
    ...sale,
    items: nextItems,
    status: fullyReturned ? "RETURNED" : "PARTIAL_RETURN",
  };
  const now = new Date().toISOString();
  const movementStart = localMovements.length;

  localMovements = [
    ...returns.map((request, index): StockMovement => {
      const item = nextItems.find(
        (entry) => entry.productId === request.productId,
      )!;

      return {
        id: `MOV-${String(movementStart + index + 1).padStart(3, "0")}`,
        time: now,
        productId: item.productId,
        productName: item.name,
        location: "STORE-FRONT",
        type: "RETURN",
        quantity: saleItemBaseQty(item, request.quantity),
        reference: sale.number,
        note: reason.trim(),
        createdBy: "Ko Jojo Halim",
      };
    }),
    ...localMovements,
  ];
  localProducts = localProducts.map((product) => {
    const request = returns.find((entry) => entry.productId === product.id);

    if (!request) return product;
    const item = nextItems.find((entry) => entry.productId === product.id);
    return {
      ...product,
      storeStock:
        product.storeStock +
        (item ? saleItemBaseQty(item, request.quantity) : request.quantity),
    };
  });
  if (refund > 0 && refundMethod && recordsCashRefund(refundMethod)) {
    const flow: CashFlow = {
      id: nextId("CF", localCashFlows),
      time: now,
      type: "OUT",
      category: "Retur penjualan",
      method: refundMethod,
      amount: refund,
      reference: sale.number,
      source: "AUTO",
      createdBy: "Ko Jojo Halim",
    };
    if (shiftId) localCashFlowShifts.set(flow.id, shiftId);
    localCashFlows = [flow, ...localCashFlows];
  }
  localSales = localSales.map((item) => (item.id === id ? updated : item));

  return clone(updated);
}

const mockRepository = {
  async login(username: string, password: string): Promise<User> {
    await delay();
    if (!demoMode) {
      throw new Error("Login produksi memerlukan integrasi API (#12).");
    }

    const user = localUsers.find(
      (candidate) => candidate.username === username.trim().toLowerCase(),
    );

    if (!user || !user.active) {
      throw new Error("Nama pengguna atau kata sandi salah");
    }

    const changed = changedPasswords.get(user.id);
    const temporary = temporaryPasswords.get(user.id);
    const matches =
      changed !== undefined
        ? password === changed
        : password === demoPassword ||
          (temporary !== undefined && password === temporary);
    if (!matches) {
      throw new Error("Nama pengguna atau kata sandi salah");
    }
    if (temporary && password === temporary) {
      temporaryPasswords.delete(user.id);
    }
    activeUserId = user.id;
    sessionPasswords.set(user.id, password);

    return clone(user);
  },

  async listProducts(): Promise<Product[]> {
    await delay();
    return clone(localProducts);
  },

  async listCategories(): Promise<string[]> {
    await delay();
    return [...localCategories];
  },

  async createCategory(name: string): Promise<string> {
    await delay();
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Nama kategori wajib diisi.");
    if (localCategories.includes(trimmed)) {
      throw new Error("Nama kategori sudah dipakai.");
    }
    localCategories = [...localCategories, trimmed].sort();
    return trimmed;
  },

  async renameCategory(currentName: string, newName: string): Promise<string> {
    await delay();
    const current = currentName.trim();
    const next = newName.trim();
    if (!next) throw new Error("Nama kategori wajib diisi.");
    const index = localCategories.indexOf(current);
    if (index === -1) throw new Error("Kategori tidak ditemukan.");
    if (next !== current && localCategories.includes(next)) {
      throw new Error("Nama kategori sudah dipakai.");
    }
    localCategories = localCategories
      .map((name, nameIndex) => (nameIndex === index ? next : name))
      .sort();
    localProducts = localProducts.map((product) =>
      product.category === current ? { ...product, category: next } : product,
    );
    return next;
  },

  async saveProduct(product: Product): Promise<Product> {
    await delay();
    const category = product.category.trim();
    if (!localCategories.includes(category)) {
      throw new Error("Kategori produk tidak ditemukan.");
    }
    const index = localProducts.findIndex((item) => item.id === product.id);
    const isNew = index === -1;
    if (!isNew) {
      const existing = localProducts[index]!;
      const existingUnits = productUnits(existing);
      const existingIds = new Set(existingUnits.map((unit) => unit.id));
      const nextUnits = product.units ?? [];
      for (const unit of nextUnits) {
        if (!unit.id.trim() || unit.id.startsWith("PU-NEW-")) continue;
        if (!existingIds.has(unit.id)) {
          throw new Error("Unit produk tidak ditemukan.");
        }
      }
      const suppliedIds = new Set(nextUnits.map((unit) => unit.id));
      const omittedIds = existingUnits
        .map((unit) => unit.id)
        .filter((id) => !suppliedIds.has(id));
      const unitReferenced = (id: string) => {
        const unit = existingUnits.find((entry) => entry.id === id);
        return (
          localTransfers.some((transfer) =>
            (transfer.items ?? []).some(
              (item) =>
                item.productId === existing.id &&
                (item.productUnitId === id ||
                  (!item.productUnitId && item.unit === unit?.name)),
            ),
          ) ||
          localSales.some((sale) =>
            sale.items.some(
              (item) =>
                item.productId === existing.id &&
                (item.productUnitId === id ||
                  (!item.productUnitId && item.unit === unit?.name)),
            ),
          ) ||
          localPurchases.some((purchase) =>
            (purchase.items ?? []).some(
              (item) =>
                item.productId === existing.id &&
                (item.productUnitId === id ||
                  (!item.productUnitId && item.unitName === unit?.name)),
            ),
          )
        );
      };
      const referenced = omittedIds.some(unitReferenced);
      if (referenced) {
        throw new Error(
          "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
        );
      }
    }
    const usedUnitIds = new Set(
      localProducts
        .filter((item) => item.id !== product.id)
        .flatMap((item) => productUnits(item).map((unit) => unit.id)),
    );
    let unitIdCounter = 1;
    const nextUnitId = () => {
      let id = `PU-${String(unitIdCounter++).padStart(3, "0")}`;
      while (usedUnitIds.has(id)) {
        id = `PU-${String(unitIdCounter++).padStart(3, "0")}`;
      }
      usedUnitIds.add(id);
      return id;
    };
    const units = product.units?.map((unit) => {
      const id = isNew || !unit.id.trim() ? nextUnitId() : unit.id;
      usedUnitIds.add(id);
      return {
        ...unit,
        id,
        name: unit.name.trim(),
        barcode: unit.barcode.trim(),
      };
    });
    const base = units?.find((unit) => unit.conversionQty === 1);
    const declared = units?.find((unit) => unit.name === product.unit);
    const factor = declared?.conversionQty ?? 1;
    const normalized: Product = {
      ...product,
      category,
      sku: product.sku.trim(),
      barcode: base?.barcode ?? product.barcode.trim(),
      unit: base?.name ?? product.unit,
      cost: product.cost === null ? null : Math.round(product.cost / factor),
      price: base?.sellingPrice ?? product.price,
      units,
    };
    const errors = validateProductInput(
      normalized,
      localProducts,
      product.id || undefined,
    );
    const firstError = Object.values(errors)[0];
    if (firstError) throw new Error(firstError);

    let saved: Product;
    if (isNew) {
      saved = {
        ...normalized,
        id: nextId("PRD", localProducts),
      };
      localProducts = [...localProducts, saved];
    } else {
      saved = normalized;
      localProducts = localProducts.map((item, itemIndex) =>
        itemIndex === index ? saved : item,
      );
    }

    return clone(saved);
  },

  async setProductActive(id: string, active: boolean): Promise<Product | null> {
    await delay();
    localProducts = localProducts.map((item) =>
      item.id === id ? { ...item, active } : item,
    );
    return clone(localProducts.find((item) => item.id === id) ?? null);
  },

  async listSales(): Promise<Sale[]> {
    await delay();
    return clone(localSales);
  },

  async voidSale(id: string, reason: string): Promise<Sale> {
    await delay();
    const sale = localSales.find((item) => item.id === id);

    if (!sale) {
      throw new Error("Transaksi tidak ditemukan.");
    }

    if (sale.status === "VOIDED") {
      throw new Error("Transaksi sudah dibatalkan.");
    }

    if (
      sale.status !== "COMPLETED" ||
      (sale.paid !== null && sale.paid > 0) ||
      sale.items.some((item) => item.returned > 0)
    ) {
      throw new Error(
        "Void hanya untuk transaksi tanpa pembayaran atau retur.",
      );
    }

    if (!reason.trim()) {
      throw new Error("Alasan void wajib diisi.");
    }

    const quantityByProduct = sale.items
      .map((item) => ({
        productId: item.productId,
        quantity: item.quantity - item.returned,
        item,
      }))
      .filter((entry) => entry.quantity > 0);
    const refund = quantityByProduct.reduce(
      (sum, entry) =>
        sum + entry.quantity * (entry.item.price - entry.item.discount),
      0,
    );
    const now = new Date().toISOString();
    const movementStart = localMovements.length;
    const updated: Sale = { ...sale, status: "VOIDED" };

    localSales = localSales.map((item) => (item.id === id ? updated : item));
    localMovements = [
      ...quantityByProduct.map((entry, index): StockMovement => ({
        id: `MOV-${String(movementStart + index + 1).padStart(3, "0")}`,
        time: now,
        productId: entry.productId,
        productName: entry.item.name,
        location: "STORE-FRONT",
        type: "SALE_VOID",
        quantity: saleItemBaseQty(entry.item, entry.quantity),
        reference: sale.number,
        note: reason.trim(),
        createdBy: "Ko Jojo Halim",
      })),
      ...localMovements,
    ];
    localProducts = localProducts.map((product) => {
      const entry = quantityByProduct.find(
        (item) => item.productId === product.id,
      );

      if (!entry) return product;
      return {
        ...product,
        storeStock:
          product.storeStock + saleItemBaseQty(entry.item, entry.quantity),
      };
    });

    if (refund > 0 && recordsCashRefund(sale.method)) {
      const openShift = activeOpenShift();
      const flow: CashFlow = {
        id: nextId("CF", localCashFlows),
        time: now,
        type: "OUT",
        category: "Void penjualan",
        method: sale.method,
        amount: refund,
        reference: sale.number,
        source: "AUTO",
        createdBy: "Ko Jojo Halim",
      };
      if (openShift) localCashFlowShifts.set(flow.id, openShift.id);
      localCashFlows = [flow, ...localCashFlows];
    }

    return clone(updated);
  },

  async createSaleReturn(input: {
    clientReturnId?: string;
    saleId: string;
    items: Array<{ saleItemId: string; qty: string }>;
    reason: string;
    refundMethod?: PaymentMethod | null;
  }): Promise<{
    id: string;
    returnNo: string;
    saleId: string;
    reason: string;
    totalRefund: number;
    cashRefund: number;
    refundMethod: string | null;
    refundedAt: string | null;
    createdAt: string;
  }> {
    await delay();
    const sale = localSales.find((item) => item.id === input.saleId);
    if (!sale) throw new Error("Transaksi tidak ditemukan.");
    const lines = input.items.map((line) => {
      const item = sale.items.find((entry) => entry.id === line.saleItemId);
      if (!item) throw new Error("Item retur tidak ada pada transaksi ini.");
      return {
        productId: item.productId,
        quantity: quantityToNumber(line.qty),
      };
    });
    const { refund: previewRefund } = prepareSaleReturn(
      sale,
      lines,
      input.reason,
    );
    const chosenRefund =
      input.refundMethod ??
      (recordsCashRefund(sale.method) ? sale.method : null);
    let shiftId: string | null = null;
    if (
      previewRefund > 0 &&
      chosenRefund === "TUNAI" &&
      recordsCashRefund(sale.method)
    ) {
      const activeUser = localUsers.find((item) => item.id === activeUserId);
      if (!activeUser) throw new Error("Operasi ini memerlukan sesi web.");
      const openShift = activeOpenShift();
      if (!openShift) throw new AppError("SHIFT_NOT_FOUND");
      shiftId = openShift.id;
    }
    const effectiveRefundMethod = recordsCashRefund(sale.method)
      ? chosenRefund
      : null;
    const updated = await applySaleReturn(
      input.saleId,
      lines,
      input.reason,
      effectiveRefundMethod,
      shiftId,
    );
    const totalRefundScaled = input.items.reduce((sum, line) => {
      const item = updated.items.find((entry) => entry.id === line.saleItemId);
      if (!item) return sum;
      const unitRefund =
        moneyToScaled(String(item.price)) -
        moneyToScaled(String(item.discount));
      return sum + scaledMultiply(unitRefund, quantityToScaled(line.qty), 3);
    }, 0n);
    const totalRefund = scaledToNumber(totalRefundScaled, 2);
    return {
      id: `RET-${input.saleId}-${Date.now()}`,
      returnNo: `RET/2026/${String(Date.now()).slice(-4)}`,
      saleId: input.saleId,
      reason: input.reason,
      totalRefund,
      cashRefund: recordsCashRefund(sale.method) ? totalRefund : 0,
      refundMethod:
        recordsCashRefund(sale.method) && input.refundMethod
          ? input.refundMethod
          : null,
      refundedAt: recordsCashRefund(sale.method)
        ? new Date().toISOString()
        : null,
      createdAt: new Date().toISOString(),
    };
  },

  async listUsers(): Promise<User[]> {
    await delay();
    return clone(localUsers);
  },

  async saveUser(user: User, password?: string): Promise<User> {
    void password;
    await delay();
    const username = user.username.trim().toLowerCase();
    if (!username) {
      throw new Error("Username wajib diisi.");
    }
    if (
      localUsers.some(
        (item) =>
          item.id !== user.id &&
          item.username.trim().toLowerCase() === username,
      )
    ) {
      throw new Error("Username sudah digunakan.");
    }
    const index = localUsers.findIndex((item) => item.id === user.id);
    let saved = { ...user, username };

    if (index === -1) {
      saved = {
        ...saved,
        id: `USR-${String(localUsers.length + 1).padStart(2, "0")}`,
      };
      localUsers = [...localUsers, saved];
    } else {
      localUsers = localUsers.map((item, itemIndex) =>
        itemIndex === index ? saved : item,
      );
    }

    return clone(saved);
  },

  async resetUserPassword(id: string): Promise<string> {
    await delay();
    const user = localUsers.find((item) => item.id === id);
    if (!user) throw new Error("Pengguna tidak ditemukan.");
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    const password = `tj-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    changedPasswords.delete(user.id);
    temporaryPasswords.set(user.id, password);
    sessionPasswords.delete(user.id);
    return password;
  },

  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    await delay();
    if (!activeUserId) {
      throw new Error("Operasi ini memerlukan sesi web.");
    }
    const user = localUsers.find((item) => item.id === activeUserId);
    if (!user) throw new Error("Pengguna tidak ditemukan.");
    if (!currentPassword.trim()) {
      throw new Error("Password saat ini wajib diisi.");
    }
    if (!newPassword.trim()) {
      throw new Error("Password baru wajib diisi.");
    }
    if (newPassword === "tokojojo_dev" || newPassword === demoPassword) {
      throw new Error("Password baru tidak boleh memakai password demo.");
    }
    if (newPassword.length < 12) {
      throw new Error("Password baru minimal 12 karakter.");
    }
    const currentValid =
      currentPassword ===
      (changedPasswords.get(user.id) ??
        temporaryPasswords.get(user.id) ??
        sessionPasswords.get(user.id) ??
        demoPassword);
    if (!currentValid) {
      throw new Error("Password saat ini salah.");
    }
    changedPasswords.set(user.id, newPassword);
    temporaryPasswords.delete(user.id);
    sessionPasswords.set(user.id, newPassword);
    localSessions = localSessions.filter((session) => session.current === true);
  },

  async setUserActive(id: string, active: boolean): Promise<void> {
    await delay();
    localUsers = localUsers.map((item) =>
      item.id === id ? { ...item, active } : item,
    );
  },

  async listCustomers(): Promise<Customer[]> {
    await delay();
    return clone(localCustomers);
  },

  async saveCustomer(customer: Customer): Promise<Customer> {
    await delay();
    const index = localCustomers.findIndex((item) => item.id === customer.id);
    let saved = customer;

    if (index === -1) {
      saved = {
        ...customer,
        id: `CUS-${String(localCustomers.length + 1).padStart(3, "0")}`,
      };
      localCustomers = [...localCustomers, saved];
    } else {
      localCustomers = localCustomers.map((item, itemIndex) =>
        itemIndex === index ? saved : item,
      );
    }

    return clone(saved);
  },

  async setCustomerActive(
    id: string,
    active: boolean,
  ): Promise<Customer | null> {
    await delay();
    localCustomers = localCustomers.map((item) =>
      item.id === id ? { ...item, active } : item,
    );
    return clone(localCustomers.find((item) => item.id === id) ?? null);
  },

  async listSuppliers(): Promise<Supplier[]> {
    await delay();
    return clone(localSuppliers);
  },

  async saveSupplier(supplier: Supplier): Promise<Supplier> {
    await delay();
    const index = localSuppliers.findIndex((item) => item.id === supplier.id);
    let saved = supplier;

    if (index === -1) {
      saved = {
        ...supplier,
        id: `SUP-${String(localSuppliers.length + 1).padStart(2, "0")}`,
      };
      localSuppliers = [...localSuppliers, saved];
    } else {
      localSuppliers = localSuppliers.map((item, itemIndex) =>
        itemIndex === index ? saved : item,
      );
    }

    return clone(saved);
  },

  async setSupplierActive(
    id: string,
    active: boolean,
  ): Promise<Supplier | null> {
    await delay();
    localSuppliers = localSuppliers.map((item) =>
      item.id === id ? { ...item, active } : item,
    );
    return clone(localSuppliers.find((item) => item.id === id) ?? null);
  },

  async listPurchases(): Promise<Purchase[]> {
    await delay();
    return clone(localPurchases);
  },

  async createPurchase(input: {
    supplierName: string;
    invoice: string;
    due: string;
    items: PurchaseItem[];
  }): Promise<Purchase> {
    await delay();
    const invoice = input.invoice.trim();

    if (!input.supplierName.trim()) {
      throw new Error("Supplier wajib dipilih.");
    }

    if (!invoice) {
      throw new Error("Faktur supplier wajib diisi.");
    }

    if (
      localPurchases.some(
        (purchase) =>
          purchase.status !== "CANCELLED" &&
          purchase.invoice.toLowerCase() === invoice.toLowerCase(),
      )
    ) {
      throw new Error("Faktur supplier sudah ada.");
    }

    if (input.items.length === 0) {
      throw new Error("Tambahkan minimal satu barang.");
    }

    if (
      input.items.some(
        (item) =>
          !Number.isInteger(item.quantity) ||
          item.quantity <= 0 ||
          !Number.isInteger(item.unitCost) ||
          item.unitCost <= 0,
      )
    ) {
      throw new Error("Jumlah dan harga barang harus valid.");
    }

    if (
      new Set(input.items.map((item) => item.productId)).size !==
      input.items.length
    ) {
      throw new Error("Produk tidak boleh duplikat dalam satu pembelian.");
    }

    const baseQuantities = new Map<string, number>();

    for (const item of input.items) {
      const product = localProducts.find(
        (entry) => entry.id === item.productId,
      );
      if (!product) {
        throw new Error("Produk tidak ditemukan.");
      }
      if (!item.productUnitId) {
        throw new Error("Satuan setiap barang wajib dipilih.");
      }
      const unit = productUnits(product).find(
        (entry) => entry.id === item.productUnitId,
      );
      if (!unit) {
        throw new Error("Satuan barang tidak ditemukan.");
      }
      baseQuantities.set(item.productId, item.quantity * unit.conversionQty);
    }

    const total = input.items.reduce(
      (sum, item) => sum + item.quantity * item.unitCost,
      0,
    );
    const now = new Date().toISOString();
    const purchase: Purchase = {
      id: nextId("PUR", localPurchases),
      number: `PB/2026/11/${String(localPurchases.length + 15).padStart(3, "0")}`,
      supplierName: input.supplierName.trim(),
      invoice,
      date: now,
      due: input.due,
      total,
      paid: 0,
      status: "RECEIVED",
      payStatus: "UNPAID",
      itemCount: input.items.length,
      items: input.items,
    };

    const movementStart = localMovements.length;
    localPurchases = [purchase, ...localPurchases];
    localMovements = [
      ...input.items.map((item, index): StockMovement => ({
        id: `MOV-${String(movementStart + index + 1).padStart(3, "0")}`,
        time: now,
        productId: item.productId,
        productName: item.productName,
        location: "WH-BACK",
        type: "PURCHASE",
        quantity: baseQuantities.get(item.productId) ?? item.quantity,
        reference: invoice,
        note: `Pembelian diterima (${item.unitName ?? "satuan"})`,
        createdBy: "Ko Jojo Halim",
      })),
      ...localMovements,
    ];
    localProducts = localProducts.map((product) => {
      const item = input.items.find((entry) => entry.productId === product.id);
      if (!item) return product;

      const receivedBase = baseQuantities.get(item.productId) ?? item.quantity;
      const nextStock = product.warehouseStock + receivedBase;
      const oldBaseCost = baseUnitCost(product);
      if (oldBaseCost === null || nextStock <= 0) {
        return { ...product, warehouseStock: nextStock };
      }

      const receivedValue = item.quantity * item.unitCost;
      const nextBaseCost = Math.round(
        (product.warehouseStock * oldBaseCost + receivedValue) / nextStock,
      );
      const declaredUnit =
        productUnits(product).find((unit) => unit.name === product.unit) ??
        baseUnit(product);

      return {
        ...product,
        warehouseStock: nextStock,
        cost: nextBaseCost * declaredUnit.conversionQty,
      };
    });
    localPayables = [
      {
        id: nextId("PAY", localPayables),
        supplierName: purchase.supplierName,
        invoice,
        due: input.due,
        total,
        paid: 0,
        status: "UNPAID",
      },
      ...localPayables,
    ];
    syncSupplierPayable(purchase.supplierName);

    return clone(purchase);
  },

  async payPurchase(
    id: string,
    amount: number,
    method: PaymentMethod,
  ): Promise<Purchase> {
    await delay();
    const purchase = localPurchases.find((item) => item.id === id);

    if (!purchase) {
      throw new Error("Pembelian tidak ditemukan.");
    }

    if (purchase.status === "CANCELLED") {
      throw new Error("Pembelian yang dibatalkan tidak dapat dibayar.");
    }

    const remaining = purchase.total - purchase.paid;

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Nominal pembayaran harus lebih dari nol.");
    }

    if (amount > remaining) {
      throw new Error("Nominal melebihi sisa hutang.");
    }

    const nextPaid = purchase.paid + amount;
    const payStatus = nextPaid >= purchase.total ? "PAID" : "PARTIAL";
    const updated: Purchase = {
      ...purchase,
      paid: nextPaid,
      payStatus,
    };

    localPurchases = localPurchases.map((item) =>
      item.id === id ? updated : item,
    );
    const payable = localPayables.find(
      (item) => item.invoice === purchase.invoice,
    );

    localPayables = payable
      ? localPayables.map((item) =>
          item.id === payable.id
            ? {
                ...item,
                paid: item.paid + amount,
                status: item.paid + amount >= item.total ? "PAID" : "PARTIAL",
              }
            : item,
        )
      : [
          {
            id: nextId("PAY", localPayables),
            supplierName: purchase.supplierName,
            invoice: purchase.invoice,
            due: purchase.due,
            total: purchase.total,
            paid: nextPaid,
            status: payStatus === "PAID" ? "PAID" : "PARTIAL",
          },
          ...localPayables,
        ];
    syncSupplierPayable(purchase.supplierName);
    localCashFlows = [
      {
        id: nextId("CF", localCashFlows),
        time: new Date().toISOString(),
        type: "OUT",
        category: "Pembayaran hutang",
        method,
        amount,
        reference: purchase.invoice,
        source: "AUTO",
        createdBy: "Ko Jojo Halim",
      },
      ...localCashFlows,
    ];

    return clone(updated);
  },

  async cancelPurchase(id: string): Promise<Purchase> {
    await delay();
    const purchase = localPurchases.find((item) => item.id === id);

    if (!purchase) {
      throw new Error("Pembelian tidak ditemukan.");
    }

    if (purchase.status === "CANCELLED") {
      return clone(purchase);
    }

    if (purchase.paid > 0) {
      throw new Error("Pembelian yang sudah dibayar tidak dapat dibatalkan.");
    }

    const baseQty = (item: PurchaseItem): number => {
      const product = localProducts.find(
        (entry) => entry.id === item.productId,
      );
      const unit = product?.units?.find(
        (entry) => entry.id === item.productUnitId,
      );
      return item.quantity * (unit?.conversionQty ?? 1);
    };

    if (purchase.status === "RECEIVED") {
      for (const item of purchase.items ?? []) {
        const product = localProducts.find(
          (entry) => entry.id === item.productId,
        );

        if (!product || product.warehouseStock < baseQty(item)) {
          throw new Error(
            "Stok gudang tidak cukup untuk membatalkan pembelian.",
          );
        }
      }

      localProducts = localProducts.map((product) => {
        const item = purchase.items?.find(
          (entry) => entry.productId === product.id,
        );

        return item
          ? {
              ...product,
              warehouseStock: product.warehouseStock - baseQty(item),
            }
          : product;
      });
      const movementStart = localMovements.length;
      localMovements = [
        ...(purchase.items ?? []).map((item, index): StockMovement => ({
          id: `MOV-${String(movementStart + index + 1).padStart(3, "0")}`,
          time: new Date().toISOString(),
          productId: item.productId,
          productName: item.productName,
          location: "WH-BACK",
          type: "PURCHASE_CANCEL",
          quantity: -baseQty(item),
          reference: purchase.invoice,
          note: "Pembatalan pembelian",
          createdBy: "Ko Jojo Halim",
        })),
        ...localMovements,
      ];
    }

    localPayables = localPayables.filter(
      (item) => item.invoice !== purchase.invoice,
    );
    syncSupplierPayable(purchase.supplierName);
    const updated: Purchase = { ...purchase, status: "CANCELLED" };
    localPurchases = localPurchases.map((item) =>
      item.id === id ? updated : item,
    );

    return clone(updated);
  },

  async listMovements(range?: DateRange): Promise<StockMovement[]> {
    await delay();
    return clone(
      range
        ? recordsInRange(localMovements, (movement) => movement.time, range)
        : localMovements,
    );
  },

  async listTransfers(): Promise<Transfer[]> {
    await delay();
    return clone(localTransfers);
  },

  async createTransfer(
    from: Transfer["from"],
    to: Transfer["to"],
    items: TransferItem[],
  ): Promise<Transfer> {
    await delay();

    if (from === to) {
      throw new Error("Lokasi asal dan tujuan harus berbeda.");
    }

    if (items.length === 0) {
      throw new Error("Tambahkan minimal satu barang.");
    }

    const seen = new Set<string>();

    for (const item of items) {
      if (seen.has(item.productId)) {
        throw new Error("Produk tidak boleh duplikat dalam satu mutasi.");
      }
      seen.add(item.productId);

      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new Error("Jumlah harus berupa angka bulat lebih dari nol.");
      }

      const product = localProducts.find(
        (entry) => entry.id === item.productId,
      );

      if (!product) {
        throw new Error("Produk tidak ditemukan.");
      }

      const unit = item.productUnitId
        ? productUnits(product).find((entry) => entry.id === item.productUnitId)
        : null;
      if (!unit) {
        throw new Error("Satuan mutasi wajib dipilih.");
      }

      const reserved = localTransfers
        .filter(
          (transfer) => transfer.status === "PENDING" && transfer.from === from,
        )
        .flatMap((transfer) => transfer.items ?? [])
        .filter((entry) => entry.productId === item.productId)
        .reduce((sum, entry) => {
          const reservedUnit = entry.productUnitId
            ? productUnits(product).find(
                (candidate) => candidate.id === entry.productUnitId,
              )
            : null;
          return sum + entry.quantity * (reservedUnit?.conversionQty ?? 1);
        }, 0);
      const available =
        (from === "WH-BACK" ? product.warehouseStock : product.storeStock) -
        reserved;

      if (item.quantity * unit.conversionQty > available) {
        throw new Error(
          from === "WH-BACK"
            ? "Stok gudang tidak cukup."
            : "Stok toko tidak cukup.",
        );
      }
    }

    const transfer: Transfer = {
      id: `TRF-${String(localTransfers.length + 1).padStart(3, "0")}`,
      number: `MUT/2026/11/${String(localTransfers.length + 1).padStart(3, "0")}`,
      from,
      to,
      status: "PENDING",
      created: new Date().toISOString(),
      completed: null,
      createdBy: "Ko Jojo Halim",
      approvedBy: null,
      itemCount: items.length,
      items,
    };
    localTransfers = [transfer, ...localTransfers];
    return clone(transfer);
  },

  async completeTransfer(id: string): Promise<void> {
    await delay();
    const transfer = localTransfers.find((item) => item.id === id);

    if (!transfer) {
      throw new Error("Mutasi tidak ditemukan.");
    }

    if (transfer.status !== "PENDING") {
      throw new Error("Hanya mutasi pending yang dapat diselesaikan.");
    }

    const now = new Date().toISOString();
    const movementStart = localMovements.length;
    const items = transfer.items ?? [];

    if (items.length === 0) {
      throw new Error("Mutasi tidak memiliki barang.");
    }

    for (const item of items) {
      const product = localProducts.find(
        (entry) => entry.id === item.productId,
      );

      if (!product) {
        throw new Error("Produk tidak ditemukan.");
      }

      const unit = item.productUnitId
        ? productUnits(product).find((entry) => entry.id === item.productUnitId)
        : null;
      if (!unit) {
        throw new Error("Satuan mutasi tidak ditemukan.");
      }

      const available =
        transfer.from === "WH-BACK"
          ? product.warehouseStock
          : product.storeStock;

      if (item.quantity * unit.conversionQty > available) {
        throw new Error(
          transfer.from === "WH-BACK"
            ? "Stok gudang tidak cukup."
            : "Stok toko tidak cukup.",
        );
      }
    }

    localProducts = localProducts.map((product) => {
      const item = items.find((entry) => entry.productId === product.id);

      if (!item) return product;

      return {
        ...product,
        warehouseStock:
          transfer.from === "WH-BACK"
            ? product.warehouseStock - transferBaseQty(product, item)
            : product.warehouseStock,
        storeStock:
          transfer.from === "STORE-FRONT"
            ? product.storeStock - transferBaseQty(product, item)
            : product.storeStock,
      };
    });
    localProducts = localProducts.map((product) => {
      const item = items.find((entry) => entry.productId === product.id);

      if (!item) return product;

      return {
        ...product,
        warehouseStock:
          transfer.to === "WH-BACK"
            ? product.warehouseStock + transferBaseQty(product, item)
            : product.warehouseStock,
        storeStock:
          transfer.to === "STORE-FRONT"
            ? product.storeStock + transferBaseQty(product, item)
            : product.storeStock,
      };
    });

    const movements: StockMovement[] = items.flatMap((item, index) => {
      const product = localProducts.find(
        (entry) => entry.id === item.productId,
      );
      const baseQty = product ? transferBaseQty(product, item) : item.quantity;

      return [
        {
          id: `MOV-${String(movementStart + index * 2 + 1).padStart(3, "0")}`,
          time: now,
          productId: item.productId,
          productName: item.productName,
          location: transfer.from,
          type: "TRANSFER_OUT",
          quantity: -baseQty,
          reference: transfer.number,
          note: "Mutasi keluar",
          createdBy: "Ko Jojo Halim",
        },
        {
          id: `MOV-${String(movementStart + index * 2 + 2).padStart(3, "0")}`,
          time: now,
          productId: item.productId,
          productName: item.productName,
          location: transfer.to,
          type: "TRANSFER_IN",
          quantity: baseQty,
          reference: transfer.number,
          note: "Mutasi masuk",
          createdBy: "Ko Jojo Halim",
        },
      ];
    });

    localMovements = [...movements, ...localMovements];
    localTransfers = localTransfers.map((item) =>
      item.id === id
        ? {
            ...item,
            status: "COMPLETED",
            completed: now,
            approvedBy: "Ko Jojo Halim",
          }
        : item,
    );
  },

  async cancelTransfer(id: string): Promise<void> {
    await delay();
    const transfer = localTransfers.find((item) => item.id === id);

    if (!transfer) {
      throw new Error("Mutasi tidak ditemukan.");
    }

    if (transfer.status !== "PENDING") {
      throw new Error("Hanya mutasi pending yang dapat dibatalkan.");
    }

    localTransfers = localTransfers.map((item) =>
      item.id === id ? { ...item, status: "CANCELLED" } : item,
    );
  },

  async listOpnames(): Promise<Opname[]> {
    await delay();
    return clone(localOpnames);
  },

  async createOpname(input: {
    location: LocationCode;
    items: Array<{ productId: string; physicalQty: number }>;
  }): Promise<Opname> {
    await delay();
    const items = resolveOpnameItems(input.location, input.items);
    const opname: Opname = {
      id: nextId("OPN", localOpnames),
      number: `OPN/2026/11/${String(localOpnames.length + 1).padStart(3, "0")}`,
      location: input.location,
      status: "PENDING_REVIEW",
      created: new Date().toISOString(),
      createdBy: "Ko Jojo Halim",
      reviewedBy: null,
      items,
    };

    localOpnames = [opname, ...localOpnames];
    return clone(opname);
  },

  async updateOpname(
    id: string,
    items: Array<{ productId: string; physicalQty: number }>,
  ): Promise<Opname> {
    await delay();
    const opname = localOpnames.find((item) => item.id === id);
    if (!opname) {
      throw new Error("Opname tidak ditemukan.");
    }
    if (opname.status === "PENDING_REVIEW") {
      throw new Error("Opname sudah dikirim untuk review.");
    }
    if (opname.status !== "DRAFT") {
      throw new Error("Opname sudah direview.");
    }

    const updated: Opname = {
      ...opname,
      items: resolveOpnameItems(opname.location, items),
    };
    localOpnames = localOpnames.map((item) =>
      item.id === id ? updated : item,
    );
    return clone(updated);
  },

  async submitOpname(id: string): Promise<Opname> {
    await delay();
    const opname = localOpnames.find((item) => item.id === id);
    if (!opname) {
      throw new Error("Opname tidak ditemukan.");
    }
    if (opname.status === "APPROVED" || opname.status === "REJECTED") {
      throw new Error("Opname sudah direview.");
    }
    if (opname.status === "PENDING_REVIEW") {
      return clone(opname);
    }

    const submitted: Opname = { ...opname, status: "PENDING_REVIEW" };
    localOpnames = localOpnames.map((item) =>
      item.id === id ? submitted : item,
    );
    return clone(submitted);
  },

  async setOpnameStatus(id: string, status: Opname["status"]): Promise<void> {
    await delay();
    const opname = localOpnames.find((item) => item.id === id);

    if (!opname) {
      throw new Error("Opname tidak ditemukan.");
    }

    if (opname.status !== "PENDING_REVIEW") {
      throw new Error("Status opname tidak dapat diubah.");
    }

    if (status === "APPROVED") {
      const movementStart = localMovements.length;
      const movements: StockMovement[] = [];

      localProducts = localProducts.map((product) => {
        const item = opname.items.find(
          (entry) => entry.productId === product.id,
        );

        if (!item) return product;

        const difference = item.physicalQty - item.systemQty;
        const current =
          opname.location === "WH-BACK"
            ? product.warehouseStock
            : product.storeStock;
        const next = current + difference;

        if (next < 0) {
          throw new Error(
            `Stok ${product.name} tidak cukup untuk menerapkan selisih opname.`,
          );
        }

        if (difference !== 0) {
          movements.push({
            id: `MOV-${String(movementStart + movements.length + 1).padStart(3, "0")}`,
            time: new Date().toISOString(),
            productId: product.id,
            productName: product.name,
            location: opname.location,
            type: "OPNAME",
            quantity: difference,
            reference: opname.number,
            note: "Penyesuaian opname",
            createdBy: "Ko Jojo Halim",
          });
        }

        return opname.location === "WH-BACK"
          ? { ...product, warehouseStock: next }
          : { ...product, storeStock: next };
      });
      localMovements = [...movements, ...localMovements];
    }

    localOpnames = localOpnames.map((item) =>
      item.id === id ? { ...item, status, reviewedBy: "Ko Jojo Halim" } : item,
    );
  },

  async listCashFlows(): Promise<CashFlow[]> {
    await delay();
    return clone(localCashFlows);
  },

  async createCashFlow(
    input: Omit<CashFlow, "id" | "source" | "createdBy">,
  ): Promise<CashFlow> {
    await delay();
    const flow: CashFlow = {
      ...input,
      id: `CF-${String(localCashFlows.length + 1).padStart(3, "0")}`,
      source: "MANUAL",
      createdBy: "Ko Jojo Halim",
    };
    const openShift = activeOpenShift();
    if (openShift) localCashFlowShifts.set(flow.id, openShift.id);
    localCashFlows = [flow, ...localCashFlows];
    return clone(flow);
  },

  async listReceivables(): Promise<Receivable[]> {
    await delay();
    return clone(receivables);
  },

  async listPayables(): Promise<Payable[]> {
    await delay();
    return clone(localPayables);
  },

  async listAuditEvents(): Promise<AuditEvent[]> {
    await delay();
    return clone(auditEvents);
  },

  async listDevices(): Promise<Device[]> {
    await delay();
    return clone(localDevices);
  },

  async setDeviceStatus(id: string, status: DeviceStatus): Promise<void> {
    await delay();
    localDevices = localDevices.map((item) =>
      item.id === id ? { ...item, status } : item,
    );
  },

  async listSessions(): Promise<WebSession[]> {
    await delay();
    return clone(localSessions);
  },

  async currentShift(): Promise<Shift | null> {
    await delay();
    if (!activeUserId) {
      throw new Error("Operasi ini memerlukan sesi web.");
    }
    const activeUser = localUsers.find((item) => item.id === activeUserId);
    if (!activeUser) throw new Error("Operasi ini memerlukan sesi web.");
    if (activeUser.role === "WAREHOUSE") throw new AppError("FORBIDDEN");
    const current = localShifts.find(
      (shift) => shift.userId === activeUserId && shift.status === "OPEN",
    );
    return current ? clone(current) : null;
  },

  async listShifts(): Promise<Shift[]> {
    await delay();
    if (!activeUserId) {
      throw new Error("Operasi ini memerlukan sesi web.");
    }
    const activeUser = localUsers.find((item) => item.id === activeUserId);
    if (!activeUser) throw new Error("Operasi ini memerlukan sesi web.");
    if (activeUser.role === "WAREHOUSE") throw new AppError("FORBIDDEN");
    const restricted = activeUser.role === "CASHIER";
    return clone(
      localShifts
        .filter((shift) => !restricted || shift.userId === activeUser.id)
        .sort(
          (left, right) =>
            Date.parse(right.openedAt) - Date.parse(left.openedAt),
        ),
    );
  },

  async openShift(openingCash: number): Promise<Shift> {
    await delay();
    if (!activeUserId) {
      throw new Error("Operasi ini memerlukan sesi web.");
    }
    const activeUser = localUsers.find((item) => item.id === activeUserId);
    if (!activeUser) throw new Error("Operasi ini memerlukan sesi web.");
    if (activeUser.role === "WAREHOUSE") {
      throw new AppError("FORBIDDEN");
    }
    if (!Number.isInteger(openingCash) || openingCash < 0) {
      throw new Error("Kas awal harus rupiah bulat non-negatif.");
    }
    const existing = localShifts.find(
      (shift) => shift.userId === activeUser.id && shift.status === "OPEN",
    );
    if (existing) {
      throw new AppError("CONFLICT", "Pengguna sudah memiliki shift terbuka.");
    }
    const created: Shift = {
      id: nextId("SHF", localShifts),
      userId: activeUser.id,
      userName: activeUser.name,
      status: "OPEN",
      source: "ONLINE",
      openedAt: new Date().toISOString(),
      closedAt: null,
      openingCash,
      expectedCash: null,
      actualCash: null,
    };
    localShifts = [...localShifts, created];
    return clone(created);
  },

  async closeShift(shiftId: string, actualCash: number): Promise<Shift> {
    await delay();
    if (!activeUserId) {
      throw new Error("Operasi ini memerlukan sesi web.");
    }
    const activeUser = localUsers.find((item) => item.id === activeUserId);
    if (!activeUser) throw new Error("Operasi ini memerlukan sesi web.");
    const shift = localShifts.find((item) => item.id === shiftId);
    if (!shift) throw new AppError("SHIFT_NOT_FOUND");
    if (shift.status === "CLOSED") throw new AppError("SHIFT_CLOSED");
    if (shift.userId !== activeUser.id) {
      throw new AppError(
        "FORBIDDEN",
        "Hanya pemilik shift yang dapat menutup shift.",
      );
    }
    if (!Number.isInteger(actualCash) || actualCash < 0) {
      throw new Error("Kas aktual harus rupiah bulat non-negatif.");
    }
    const openedAt = Date.parse(shift.openedAt);
    const occurredDuringShift = (time: string) => Date.parse(time) >= openedAt;
    const belongsToShift = (flow: CashFlow) => {
      const assigned = localCashFlowShifts.get(flow.id);
      if (assigned) return assigned === shift.id;
      return (
        occurredDuringShift(flow.time) && flow.createdBy === shift.userName
      );
    };
    const cashSales = localSales
      .filter(
        (sale) =>
          sale.method === "TUNAI" &&
          sale.status !== "VOIDED" &&
          sale.cashier === shift.userName &&
          occurredDuringShift(sale.time),
      )
      .reduce((sum, sale) => sum + (sale.paid ?? 0), 0);
    const cashRefunds = localCashFlows
      .filter(
        (flow) =>
          (flow.category === "Retur penjualan" ||
            flow.category === "Void penjualan") &&
          flow.method === "TUNAI" &&
          belongsToShift(flow),
      )
      .reduce((sum, flow) => sum + flow.amount, 0);
    const manualCash = localCashFlows
      .filter(
        (flow) =>
          flow.source === "MANUAL" &&
          flow.method === "TUNAI" &&
          belongsToShift(flow),
      )
      .reduce(
        (sum, flow) => sum + (flow.type === "IN" ? flow.amount : -flow.amount),
        0,
      );
    const expectedCash =
      shift.openingCash + cashSales - cashRefunds + manualCash;
    const closed: Shift = {
      ...shift,
      status: "CLOSED",
      closedAt: new Date().toISOString(),
      expectedCash,
      actualCash,
    };
    localShifts = localShifts.map((item) =>
      item.id === shiftId ? closed : item,
    );
    return clone(closed);
  },

  async revokeSession(id: string): Promise<void> {
    await delay();
    localSessions = localSessions.filter((item) => item.id !== id);
  },

  async getSettings(): Promise<StoreSettings> {
    await delay();
    return clone(localSettings);
  },

  async saveSettings(settingsValue: StoreSettings): Promise<StoreSettings> {
    await delay();
    localSettings = settingsValue;
    return clone(localSettings);
  },

  async getReceiptSettings(): Promise<ReceiptSettings> {
    await delay();
    return clone(localReceiptSettings);
  },

  async saveReceiptSettings(value: ReceiptSettings): Promise<ReceiptSettings> {
    await delay();
    localReceiptSettings = value;
    return clone(localReceiptSettings);
  },

  async getDashboardSummary(range: DateRange): Promise<DashboardData> {
    await delay();
    const rangeSales = salesInRange(localSales, range).filter(
      (sale) => sale.status !== "VOIDED",
    );
    const kpis = salesKpis(rangeSales);
    const stockBalances: DashboardData["lowStock"] = localProducts.flatMap(
      (product) => {
        const balances: Array<{
          productId: string;
          productName: string;
          sku: string;
          location: LocationCode;
          qty: number;
          minQty: number | null;
        }> = [
          {
            productId: product.id,
            productName: product.name,
            sku: product.sku,
            location: "WH-BACK",
            qty: product.warehouseStock,
            minQty: product.minStock,
          },
          {
            productId: product.id,
            productName: product.name,
            sku: product.sku,
            location: "STORE-FRONT",
            qty: product.storeStock,
            minQty: product.minStoreStock,
          },
        ];
        return balances.map((balance) => ({
          ...balance,
          status: balanceStatus(balance.qty, balance.minQty),
        }));
      },
    );
    const lowStock = stockBalances.filter(
      (balance) => balance.status !== "AMAN",
    );
    const series = dailySalesSeries(localSales, range);
    const countByDate = new Map<string, number>();

    for (const sale of rangeSales) {
      const date = sale.time.slice(0, 10);
      countByDate.set(date, (countByDate.get(date) ?? 0) + 1);
    }

    return {
      asOf: new Date().toISOString(),
      salesTotal: kpis.revenue,
      salesSeries: series.map((point) => ({
        date: point.date,
        total: point.revenue,
        saleCount: countByDate.get(point.date) ?? 0,
      })),
      cogsTotal: kpis.cogs,
      grossProfit: kpis.grossProfit,
      marginPercent: kpis.margin,
      hppPercent: scaledToNumber(
        decimalToScaled("100", 4) - decimalToScaled(String(kpis.margin), 4),
        4,
      ),
      lowStock: clone(lowStock),
      stockStatus: {
        aman: stockBalances.filter((balance) => balance.status === "AMAN")
          .length,
        menipis: stockBalances.filter((balance) => balance.status === "MENIPIS")
          .length,
        habis: stockBalances.filter((balance) => balance.status === "HABIS")
          .length,
      },
      recentSales: clone(
        [...rangeSales]
          .sort((a, b) => b.time.localeCompare(a.time))
          .slice(0, 4),
      ),
    };
  },

  async getSalesReport(
    groupBy: SalesReportGroup,
    range: DateRange,
  ): Promise<SalesReportData> {
    await delay();
    const reportSales = salesInRange(localSales, range).filter(
      (sale) => sale.status !== "VOIDED",
    );
    const groups = new Map<
      string,
      {
        groupKey: string;
        groupLabel: string;
        qtyBase: number;
        saleCount: number;
        sales: number;
        cogs: number;
        grossProfit: number;
        discount: number;
        returns: number;
      }
    >();
    const emptyGroup = (key: string, label: string) => ({
      groupKey: key,
      groupLabel: label,
      qtyBase: 0,
      saleCount: 0,
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      discount: 0,
      returns: 0,
    });

    for (const sale of reportSales) {
      const totals = saleTotals(sale);

      if (groupBy === "DAY") {
        const key = sale.time.slice(0, 10);
        const group = groups.get(key) ?? emptyGroup(key, key);
        group.saleCount += 1;
        group.sales += totals.grandTotal;
        group.cogs += totals.cogs ?? 0;
        group.grossProfit += totals.grandTotal - (totals.cogs ?? 0);
        group.discount += totals.discount;
        groups.set(key, group);
        continue;
      }

      if (groupBy === "CASHIER") {
        const group =
          groups.get(sale.cashier) ?? emptyGroup(sale.cashier, sale.cashier);
        group.saleCount += 1;
        group.sales += totals.grandTotal;
        group.cogs += totals.cogs ?? 0;
        group.grossProfit += totals.grandTotal - (totals.cogs ?? 0);
        group.discount += totals.discount;
        groups.set(sale.cashier, group);
        continue;
      }

      for (const item of sale.items) {
        const sold = Math.max(0, item.quantity - item.returned);
        const group = groups.get(item.name) ?? emptyGroup(item.name, item.name);
        group.qtyBase += sold;
        group.sales += sold * (item.price - item.discount);
        group.cogs += sold * (item.cost ?? 0);
        group.grossProfit +=
          sold * (item.price - item.discount - (item.cost ?? 0));
        group.discount += sold * item.discount;
        groups.set(item.name, group);
      }
    }

    const rows = [...groups.values()].sort((a, b) => b.sales - a.sales);
    const totals = reportSales.reduce(
      (current, sale) => {
        const saleTotal = saleTotals(sale);
        current.salesTotal += saleTotal.grandTotal;
        current.cogsTotal += saleTotal.cogs ?? 0;
        current.discountTotal += saleTotal.discount;
        current.saleCount += 1;
        return current;
      },
      {
        salesTotal: 0,
        cogsTotal: 0,
        discountTotal: 0,
        saleCount: 0,
      },
    );

    return {
      generatedAt: new Date().toISOString(),
      salesTotal: totals.salesTotal,
      cogsTotal: totals.cogsTotal,
      grossProfitTotal: totals.salesTotal - totals.cogsTotal,
      discountTotal: totals.discountTotal,
      returnsTotal: 0,
      saleCount: totals.saleCount,
      marginPercent: scaledPercentage(
        moneyToScaled(String(totals.salesTotal - totals.cogsTotal)),
        moneyToScaled(String(totals.salesTotal)),
      ),
      rows,
    };
  },

  async getInventoryReport(range: DateRange): Promise<InventoryReportData> {
    await delay();
    void range;
    const rows = localProducts.flatMap((product) => {
      const cost = baseUnitCost(product);
      return (["WH-BACK", "STORE-FRONT"] as const).map((location) => {
        const closing =
          location === "WH-BACK" ? product.warehouseStock : product.storeStock;
        const minQty =
          location === "WH-BACK" ? product.minStock : product.minStoreStock;
        return {
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          location,
          openingQty: closing,
          receivedQty: 0,
          soldQty: 0,
          adjustedQty: 0,
          closingQty: closing,
          minQty,
          status: stockStatus(product),
          avgCost: cost ?? 0,
          value: cost === null ? 0 : closing * cost,
        };
      });
    });

    return {
      generatedAt: new Date().toISOString(),
      totalValue: inventoryValue(localProducts) ?? 0,
      lowCount: localProducts.filter(
        (product) => stockStatus(product) === "MENIPIS",
      ).length,
      outCount: localProducts.filter(
        (product) => stockStatus(product) === "HABIS",
      ).length,
      rows,
    };
  },

  async getFinanceReport(range: DateRange): Promise<FinanceReportData> {
    await delay();
    const flows = recordsInRange(localCashFlows, (flow) => flow.time, range);
    const byCategory = new Map<
      string,
      { category: string; type: "IN" | "OUT"; amount: number; count: number }
    >();

    for (const flow of flows) {
      const key = `${flow.type}:${flow.category}`;
      const row = byCategory.get(key) ?? {
        category: flow.category,
        type: flow.type,
        amount: 0,
        count: 0,
      };
      row.amount += flow.amount;
      row.count += 1;
      byCategory.set(key, row);
    }

    const cashIn = flows
      .filter((flow) => flow.type === "IN")
      .reduce((sum, flow) => sum + flow.amount, 0);
    const cashOut = flows
      .filter((flow) => flow.type === "OUT")
      .reduce((sum, flow) => sum + flow.amount, 0);

    return {
      generatedAt: new Date().toISOString(),
      cashIn,
      cashOut,
      netCash: cashIn - cashOut,
      payablesOutstanding: localPayables.reduce(
        (sum, payable) => sum + Math.max(0, payable.total - payable.paid),
        0,
      ),
      receivablesOutstanding: receivables.reduce(
        (sum, receivable) =>
          sum + Math.max(0, receivable.total - receivable.paid),
        0,
      ),
      byCategory: [...byCategory.values()],
    };
  },
};

export { mockRepository };

export type MockRepository = typeof mockRepository;
