import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSchema, isNonNullType, isObjectType } from "graphql";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const SCHEMA = buildSchema(
  readFileSync(
    fileURLToPath(
      new URL("../../../../packages/graphql/schema.graphql", import.meta.url),
    ),
    "utf8",
  ),
);

const BANNED =
  /\b(?:parseFloat|Number\s*\(|toFixed|Math\.round|Math\.floor|Math\.ceil)\b/;
const MONEY_ARITH =
  /\.(?:total|paid|outstanding|quantity|qty|price|cost|amount|revenue|grandTotal|subtotal|discount|cogs|value|storeStock|warehouseStock|minStock|minStoreStock|conversionQty|returned|remainingQuantity|closingQty|physicalQty|systemQty|receivedQty|soldQty|adjustedQty)\s*(?:\+|-|\*|\/|>=|<=|>|<)/;

/**
 * Derive the nullable field-name set from the SDL instead of maintaining it by
 * hand. A nullable server value means "not available"; coercing it to zero is
 * only legal at an explicitly allow-listed form/display boundary.
 */
const NULLABLE_SERVER_FIELDS = (() => {
  const names = new Set<string>();
  for (const type of Object.values(SCHEMA.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith("__")) continue;
    for (const field of Object.values(type.getFields())) {
      if (!isNonNullType(field.type)) names.add(field.name);
    }
  }
  return [...names].sort((left, right) => right.length - left.length);
})();
const NON_NULL_FIELD_NAMES = (() => {
  const names = new Set<string>();
  for (const type of Object.values(SCHEMA.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith("__")) continue;
    for (const field of Object.values(type.getFields())) {
      if (isNonNullType(field.type)) names.add(field.name);
    }
  }
  return names;
})();

const NULLABLE_ONLY_FIELDS = NULLABLE_SERVER_FIELDS.filter(
  (name) => !NON_NULL_FIELD_NAMES.has(name),
);

const NULLABLE_ZERO = new RegExp(
  `\\b(?:${NULLABLE_SERVER_FIELDS.join("|")})\\b\\s*(?:\\?\\?|\\|\\|)\\s*(?:0(?:\\.0+)?n?|["']0(?:\\.0+)?["'])(?![.\\d])`,
);

const CONVERSION_FUNCTIONS = [
  "decimalToNumber",
  "decimalToScaled",
  "moneyToNumber",
  "moneyToScaled",
  "percentToNumber",
  "quantityToNumber",
  "quantityToScaled",
];

const NULLABLE_CONVERSION = new RegExp(
  `\\b(?:${CONVERSION_FUNCTIONS.join("|")})\\([^\\n)]*\\b(?:${NULLABLE_ONLY_FIELDS.join("|")})\\b`,
);

const WRAPPED_ZERO_FALLBACK = new RegExp(
  `\\b(?:moneyString|${CONVERSION_FUNCTIONS.join("|")})\\s*\\([^\\n)]*\\)\\s*(?:\\?\\?|\\|\\|)\\s*(?:0(?:\\.0+)?n?|["']0(?:\\.0+)?["'])(?![.\\d])`,
);

const NULL_GUARD = /(?:===|!==)\s*null\b|\?\?/;

const MOCK_ONLY_FILES = new Set([
  "data/mock/mock.ts",
  "data/mock/mockExtra.ts",
  "data/mock/repository.ts",
]);

type AllowEntry = {
  file: string;
  functionName: string;
  code?: string;
  reason: string;
};

const ALLOWLIST: AllowEntry[] = [
  {
    file: "lib/decimal.ts",
    functionName: "*",
    reason: "single audited decimal/display conversion boundary",
  },
  {
    file: "lib/date.ts",
    functionName: "isDueSoon",
    reason: "calendar-day eligibility check; not money or stock quantity",
  },
  {
    file: "lib/format.ts",
    functionName: "formatRupiah",
    reason: "formatted whole-rupiah display only",
  },
  {
    file: "components/charts/SalesChart.tsx",
    functionName: "axisLabel",
    reason: "chart axis label display only",
  },
  {
    file: "components/charts/SalesChart.tsx",
    functionName: "SalesChart",
    reason: "chart geometry and tick spacing display only",
  },
  {
    file: "components/charts/SalesChart.tsx",
    functionName: "areaPath",
    reason: "chart JSX tick labels and point spacing display only",
  },
  {
    file: "components/charts/StockDonut.tsx",
    functionName: "StockDonut",
    reason: "chart percentage/geometry display only",
  },
  {
    file: "components/charts/StockDonut.tsx",
    functionName: "segments",
    reason: "chart JSX percentage label display only",
  },
  {
    file: "data/apiRepository.ts",
    functionName: "*",
    code: 'sellingPrice: moneyString(unit.sellingPrice) ?? "0.00",',
    reason:
      "numeric form input already required by UI validation; not a nullable server field",
  },
  {
    file: "data/apiRepository.ts",
    functionName: "*",
    code: 'amount: moneyString(amount) ?? "0.00",',
    reason:
      "numeric form input already required by UI validation; not a nullable server field",
  },
  {
    file: "data/apiRepository.ts",
    functionName: "*",
    code: 'amount: moneyString(input.amount) ?? "0.00",',
    reason:
      "numeric form input already required by UI validation; not a nullable server field",
  },
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.(?:ts|tsx)$/.test(entry.name)) return [];
    if (/\.test\.|\.d\.ts$/.test(entry.name)) return [];
    return [full];
  });
}

function functionNameAt(lines: string[], lineIndex: number): string {
  for (let index = lineIndex; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    const match =
      /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/.exec(line) ??
      /(?:const|let)\s+([A-Za-z0-9_]+)\s*=\s*(?:\([^)]*\)|[A-Za-z0-9_]+)\s*=>/.exec(
        line,
      ) ??
      /(?:const|let)\s+([A-Za-z0-9_]+)\s*=\s*function/.exec(line);
    if (match?.[1]) return match[1];
  }
  return "<module>";
}

function isAllowed(file: string, functionName: string, line: string): boolean {
  return ALLOWLIST.some(
    (entry) =>
      entry.file === file &&
      (entry.functionName === "*" || entry.functionName === functionName) &&
      (entry.code === undefined || line.trim() === entry.code),
  );
}

function guardHits(file: string, lines: string[]): string[] {
  const hits: string[] = [];

  lines.forEach((line, index) => {
    const isNullableZero =
      NULLABLE_ZERO.test(line) || WRAPPED_ZERO_FALLBACK.test(line);
    const isNullableConversion =
      NULLABLE_CONVERSION.test(line) && !NULL_GUARD.test(line);
    if (
      !BANNED.test(line) &&
      !MONEY_ARITH.test(line) &&
      !isNullableZero &&
      !isNullableConversion
    ) {
      return;
    }
    const functionName = functionNameAt(lines, index);
    if (isAllowed(file, functionName, line)) return;
    hits.push(
      `${file}:${index + 1} in ${functionName}: ${line.trim()}${
        isNullableZero ? " [nullable zero]" : ""
      }${isNullableConversion ? " [nullable conversion]" : ""}`,
    );
  });

  return hits;
}

describe("money/quantity float guard", () => {
  it("only allows banned conversions at documented display boundaries", () => {
    const hits: string[] = [];

    for (const full of sourceFiles(SRC)) {
      const file = relative(SRC, full).replaceAll("\\", "/");
      if (MOCK_ONLY_FILES.has(file)) continue;

      hits.push(...guardHits(file, readFileSync(full, "utf8").split("\n")));
    }

    expect(hits).toEqual([]);
  });

  it("flags a nullable server field coerced to zero", () => {
    const hits = guardHits("features/injected.ts", [
      "function load() {",
      "  return payload.marginPercent ?? 0;",
      "}",
    ]);

    expect(hits).toEqual([
      "features/injected.ts:2 in load: return payload.marginPercent ?? 0; [nullable zero]",
    ]);
  });

  it("flags a wrapped nullable fallback to zero", () => {
    const hits = guardHits("features/injected.ts", [
      "function load(item: PurchaseItem) {",
      '  return moneyString(item.unitCost) ?? "0.00";',
      "}",
    ]);

    expect(hits).toEqual([
      'features/injected.ts:2 in load: return moneyString(item.unitCost) ?? "0.00"; [nullable zero]',
    ]);
  });

  it("flags a nullable SDL field passed directly to a decimal helper", () => {
    const hits = guardHits("features/injected.ts", [
      "function load(summary: DashboardSummary) {",
      "  return moneyToNumber(summary.marginPercent);",
      "}",
    ]);

    expect(hits).toEqual([
      "features/injected.ts:2 in load: return moneyToNumber(summary.marginPercent); [nullable conversion]",
    ]);
  });

  it("does not flag a nullable conversion protected by an explicit null check", () => {
    const hits = guardHits("features/injected.ts", [
      "function load(summary: DashboardSummary) {",
      "  return summary.marginPercent === null ? null : moneyToNumber(summary.marginPercent);",
      "}",
    ]);

    expect(hits).toEqual([]);
  });

  it("flags Product.avgCost and StockBalance.minQty coerced to zero", () => {
    const hits = guardHits("features/injected.ts", [
      "function load(product: Product, stock: StockBalance) {",
      "  const cost = product.avgCost ?? 0;",
      "  const threshold = stock.minQty ?? 0;",
      "  return cost + threshold;",
      "}",
    ]);

    expect(hits).toEqual([
      "features/injected.ts:2 in load: const cost = product.avgCost ?? 0; [nullable zero]",
      "features/injected.ts:3 in load: const threshold = stock.minQty ?? 0; [nullable zero]",
    ]);
  });
});
