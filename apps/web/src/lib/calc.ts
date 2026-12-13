import type {
  LocationCode,
  PaymentMethod,
  Product,
  ProductUnit,
  Sale,
  SalesKpis,
  SaleTotals,
  StockStatus,
} from "../data/types";
import {
  decimalToNumber,
  moneyAdd,
  moneyCompare,
  moneyDivideByQuantityToRupiah,
  moneyMultiplyByQuantity,
  moneySubtract,
  moneySum,
  moneyToScaled,
  quantityAdd,
  quantityCompare,
  quantityMultiply,
  quantitySubtract,
  scaledPercentage,
} from "./decimal";

export type DateRange = "TODAY" | "7DAYS" | "MONTH" | "ALL";

export type DailySalesPoint = {
  date: string;
  label: string;
  revenue: number;
  cogs: number;
  grossProfit: number;
};

export type StockValuationSlice = {
  location: LocationCode;
  label: string;
  value: number | null;
  color: string;
};

export function saleTotals(sale: Sale): SaleTotals {
  if (sale.totals) return sale.totals;
  if (sale.status === "VOIDED") {
    return { subtotal: 0, discount: 0, grandTotal: 0, cogs: 0 };
  }

  let subtotal = 0;
  let discount = 0;
  let cogs = 0;

  for (const item of sale.items) {
    const sold =
      quantityCompare(item.quantity, item.returned) > 0
        ? quantitySubtract(item.quantity, item.returned)
        : 0;
    subtotal = moneyAdd(subtotal, moneyMultiplyByQuantity(item.price, sold));
    discount = moneyAdd(discount, moneyMultiplyByQuantity(item.discount, sold));
    cogs = moneyAdd(cogs, moneyMultiplyByQuantity(item.cost ?? 0, sold));
  }

  return {
    subtotal,
    discount,
    grandTotal: moneySubtract(subtotal, discount),
    cogs,
  };
}

export function recordsCashRefund(method: PaymentMethod): boolean {
  return method !== "HUTANG" && method !== "CAMPURAN";
}

export function totalStock(product: Product): number {
  return quantityAdd(product.warehouseStock, product.storeStock);
}

export function productUnits(product: Product): ProductUnit[] {
  return product.units?.length
    ? product.units
    : [
        {
          id: `PU-${product.id}`,
          name: product.unit,
          conversionQty: 1,
          sellingPrice: product.price,
          barcode: product.barcode,
        },
      ];
}

export function isBaseUnit(unit: ProductUnit): boolean {
  return unit.isBase ?? quantityCompare(unit.conversionQty, 1) === 0;
}

export function hasWarehouseStock(product: Product): boolean {
  return (
    product.hasWarehouseStock ?? quantityCompare(product.warehouseStock, 0) > 0
  );
}

export function hasStoreStock(product: Product): boolean {
  return product.hasStoreStock ?? quantityCompare(product.storeStock, 0) > 0;
}

export function baseUnit(product: Product): ProductUnit {
  return productUnits(product).reduce((base, unit) =>
    quantityCompare(unit.conversionQty, base.conversionQty) < 0 ? unit : base,
  );
}

export function unitById(product: Product, unitId: string): ProductUnit {
  return (
    productUnits(product).find((unit) => unit.id === unitId) ??
    baseUnit(product)
  );
}

export function baseUnitPrice(product: Product): number {
  return baseUnit(product).sellingPrice;
}

export function baseUnitCost(product: Product): number | null {
  if (product.cost === null) return null;

  const declaredUnit =
    productUnits(product).find((unit) => unit.name === product.unit) ??
    baseUnit(product);

  const factor =
    quantityCompare(declaredUnit.conversionQty, 1) < 0
      ? 1
      : declaredUnit.conversionQty;
  return moneyDivideByQuantityToRupiah(product.cost, factor);
}

export function toBaseQuantity(
  product: Product,
  unitId: string,
  quantity: number,
): number {
  return quantityMultiply(quantity, unitById(product, unitId).conversionQty);
}

export function stockStatus(product: Product): StockStatus {
  if (product.status) return product.status;

  const total = totalStock(product);

  if (quantityCompare(total, 0) === 0) {
    return "HABIS";
  }

  if (
    (product.minStock !== null &&
      quantityCompare(total, product.minStock) <= 0) ||
    (product.minStoreStock !== null &&
      quantityCompare(product.storeStock, product.minStoreStock) <= 0)
  ) {
    return "MENIPIS";
  }

  return "AMAN";
}

export function inventoryValue(products: Product[]): number | null {
  const costs = products.map((product) => baseUnitCost(product));
  if (costs.some((cost) => cost === null)) return null;

  return moneySum(
    products.map((product, index) =>
      moneyMultiplyByQuantity(costs[index]!, totalStock(product)),
    ),
  );
}

export function lowStockProducts(products: Product[]): Product[] {
  return products.filter((product) => stockStatus(product) !== "AMAN");
}

export function salesKpis(sales: Sale[]): SalesKpis {
  let revenue = 0;
  let cogs = 0;

  for (const sale of sales) {
    const totals = saleTotals(sale);
    revenue = moneyAdd(revenue, totals.grandTotal);
    cogs = moneyAdd(cogs, totals.cogs ?? 0);
  }

  const grossProfit = moneySubtract(revenue, cogs);
  const margin =
    moneyCompare(revenue, 0) === 0
      ? 0
      : scaledPercentage(
          moneyToScaled(String(grossProfit)),
          moneyToScaled(String(revenue)),
        );

  return { revenue, cogs, grossProfit, margin };
}

/** The catalog is seed data from May 2025, so ranges anchor to the newest sale. */
function isoDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : value.slice(0, 10);
}

function dayNumber(isoDay: string): number {
  const [year, month, day] = isoDay
    .split("-")
    .map((part) => decimalToNumber(part, 0));
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) / 86_400_000;
}

function latestDate(times: string[]): string | null {
  let latest: string | null = null;

  for (const time of times) {
    const day = isoDate(time);
    if (!latest || day > latest) {
      latest = day;
    }
  }

  return latest;
}

export function recordsInRange<T>(
  records: T[],
  getTime: (record: T) => string,
  range: DateRange,
): T[] {
  const reference = latestDate(records.map(getTime));

  if (!reference || range === "ALL") {
    return [...records];
  }

  const referenceDay = dayNumber(reference);
  const referenceMonth = reference.slice(0, 7);

  return records.filter((record) => {
    const day = isoDate(getTime(record));

    if (range === "TODAY") {
      return day === reference;
    }

    if (range === "MONTH") {
      return day.slice(0, 7) === referenceMonth;
    }

    const difference = referenceDay - dayNumber(day);
    return difference >= 0 && difference <= 7;
  });
}

export function salesInRange(sales: Sale[], range: DateRange): Sale[] {
  return recordsInRange(sales, (sale) => sale.time, range);
}

export function dailySalesSeries(
  sales: Sale[],
  range: DateRange,
): DailySalesPoint[] {
  const buckets = new Map<string, DailySalesPoint>();

  for (const sale of salesInRange(sales, range)) {
    const date = isoDate(sale.time);
    const totals = saleTotals(sale);
    const current = buckets.get(date) ?? {
      date,
      label: `${date.slice(8, 10)}/${date.slice(5, 7)}`,
      revenue: 0,
      cogs: 0,
      grossProfit: 0,
    };

    current.revenue = moneyAdd(current.revenue, totals.grandTotal);
    current.cogs = moneyAdd(current.cogs, totals.cogs ?? 0);
    current.grossProfit = moneyAdd(
      current.grossProfit,
      moneySubtract(totals.grandTotal, totals.cogs ?? 0),
    );
    buckets.set(date, current);
  }

  return [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function stockValuationByLocation(
  products: Product[],
): StockValuationSlice[] {
  if (products.some((product) => baseUnitCost(product) === null)) {
    return [
      {
        location: "WH-BACK",
        label: "Gudang Belakang",
        value: null,
        color: "#0F2447",
      },
      {
        location: "STORE-FRONT",
        label: "Area Toko",
        value: null,
        color: "#2563EB",
      },
    ];
  }

  const costs = products.map((product) => baseUnitCost(product));
  const warehouse = moneySum(
    products.map((product, index) =>
      moneyMultiplyByQuantity(costs[index]!, product.warehouseStock),
    ),
  );
  const store = moneySum(
    products.map((product, index) =>
      moneyMultiplyByQuantity(costs[index]!, product.storeStock),
    ),
  );

  return [
    {
      location: "WH-BACK",
      label: "Gudang Belakang",
      value: warehouse,
      color: "#0F2447",
    },
    {
      location: "STORE-FRONT",
      label: "Area Penjualan Toko",
      value: store,
      color: "#2563EB",
    },
  ];
}
