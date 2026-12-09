import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

const BANNED =
  /\b(?:parseFloat|Number\s*\(|toFixed|Math\.round|Math\.floor|Math\.ceil)\b/;
const MONEY_ARITH =
  /\.(?:total|paid|outstanding|quantity|qty|price|cost|amount|revenue|grandTotal|subtotal|discount|cogs|value|storeStock|warehouseStock|minStock|minStoreStock|conversionQty|returned|remainingQuantity|closingQty|physicalQty|systemQty|receivedQty|soldQty|adjustedQty)\s*(?:\+|-|\*|\/|>=|<=|>|<)/;
const NULLABLE_SERVER_FIELDS = [
  "marginPercent",
  "cogsTotal",
  "grossProfit",
  "paid",
  "avgCost",
  "lowStockPercent",
];
const NULLABLE_ZERO = new RegExp(
  `\\b(?:${NULLABLE_SERVER_FIELDS.join("|")})\\b\\s*(?:\\?\\?|\\|\\|)\\s*(?:0(?:\\.0+)?|["']0(?:\\.0+)?["'])`,
);

const MOCK_ONLY_FILES = new Set([
  "data/mock/mock.ts",
  "data/mock/mockExtra.ts",
  "data/mock/repository.ts",
]);

type AllowEntry = {
  file: string;
  functionName: string;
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

function isAllowed(file: string, functionName: string): boolean {
  return ALLOWLIST.some(
    (entry) =>
      entry.file === file &&
      (entry.functionName === "*" || entry.functionName === functionName),
  );
}

function guardHits(file: string, lines: string[]): string[] {
  const hits: string[] = [];

  lines.forEach((line, index) => {
    const isNullableZero = NULLABLE_ZERO.test(line);
    if (!BANNED.test(line) && !MONEY_ARITH.test(line) && !isNullableZero) {
      return;
    }
    const functionName = functionNameAt(lines, index);
    if (isAllowed(file, functionName)) return;
    hits.push(
      `${file}:${index + 1} in ${functionName}: ${line.trim()}${isNullableZero ? " [nullable zero]" : ""}`,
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
});
