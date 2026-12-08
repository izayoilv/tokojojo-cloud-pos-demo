import { describe, expect, it } from "vitest";

import {
  decimalToScaled,
  moneyToNumber,
  moneyToScaled,
  quantityToNumber,
  quantityToScaled,
  scaledAdd,
  scaledCompare,
  scaledMultiply,
  scaledPercentage,
  scaledSubtract,
  scaledToDecimalString,
  scaledToNumber,
} from "./decimal";

describe("decimal strings", () => {
  it("keeps scaled-integer arithmetic exact for quantities", () => {
    const sold = decimalToScaled("1.500", 3);
    const returned = decimalToScaled("0.500", 3);

    expect(scaledSubtract(sold, returned)).toBe(1000n);
    expect(scaledToNumber(sold - returned, 3)).toBe(1);
    expect(quantityToNumber("-2.250")).toBe(-2.25);
  });

  it("handles carry, negative values, and three-decimal quantities", () => {
    const almost = decimalToScaled("999.999", 3);
    const oneThousandth = decimalToScaled("0.001", 3);

    expect(scaledAdd(almost, oneThousandth)).toBe(1_000_000n);
    expect(scaledToDecimalString(1_000_000n, 3)).toBe("1000.000");
    expect(scaledSubtract(1n, 3n)).toBe(-2n);
    expect(scaledMultiply(quantityToScaled("-1.500"), 2n, 0)).toBe(-3000n);
    expect(scaledCompare(-1n, 0n)).toBe(-1);
  });

  it("parses money without float arithmetic and renders display numbers", () => {
    expect(moneyToNumber("1234567.89")).toBe(1234567.89);
    expect(moneyToNumber(null)).toBe(0);
    expect(scaledToDecimalString(moneyToScaled("9007199254740993.12"), 2)).toBe(
      "9007199254740993.12",
    );
  });

  it("multiplies money by a decimal quantity with half-up rounding", () => {
    expect(
      scaledMultiply(moneyToScaled("12345.67"), quantityToScaled("1.500"), 3),
    ).toBe(1851851n);
  });

  it("computes the server margin shape with two decimals and no float", () => {
    expect(scaledPercentage(1_050_000n, 2_250_000n)).toBe(46.67);
    expect(scaledPercentage(1n, 0n)).toBe(0);
    expect(scaledPercentage(-1n, 3n)).toBe(-33.33);
    expect(scaledPercentage(2675n, 100_000n)).toBe(2.68);
    expect(
      scaledPercentage(9_007_199_254_740_993n, 9_007_199_254_740_992n),
    ).toBe(100);
  });
});
