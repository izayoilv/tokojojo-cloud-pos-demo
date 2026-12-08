import { describe, expect, it } from "vitest";

import {
  decimalToScaled,
  moneyToNumber,
  quantityToNumber,
  scaledPercentage,
  scaledToNumber,
} from "./decimal";

describe("decimal strings", () => {
  it("keeps scaled-integer arithmetic exact for quantities", () => {
    const sold = decimalToScaled("1.500", 3);
    const returned = decimalToScaled("0.500", 3);

    expect(sold - returned).toBe(1000n);
    expect(scaledToNumber(sold - returned, 3)).toBe(1);
    expect(quantityToNumber("-2.250")).toBe(-2.25);
  });

  it("parses money without float arithmetic and renders display numbers", () => {
    expect(moneyToNumber("1234567.89")).toBe(1234567.89);
    expect(moneyToNumber(null)).toBe(0);
  });

  it("computes percentages from scaled integers", () => {
    expect(scaledPercentage(1050000n, 2250000n)).toBe(46.6666);
    expect(scaledPercentage(1n, 0n)).toBeNull();
  });
});
