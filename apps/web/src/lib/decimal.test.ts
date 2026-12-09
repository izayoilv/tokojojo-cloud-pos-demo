import { describe, expect, it } from "vitest";

import {
  decimalToScaled,
  moneyAdd,
  moneyCompare,
  moneyDivideByQuantityToRupiah,
  moneyMultiplyByQuantity,
  moneySubtract,
  moneySum,
  moneyToNumber,
  moneyToScaled,
  percentCompare,
  quantityAdd,
  quantityCompare,
  quantityDivideFloor,
  quantityMultiply,
  quantitySubtract,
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
    expect(percentCompare("29.9999", 30)).toBe(-1);
    expect(percentCompare("30.0000", 30)).toBe(0);
    expect(percentCompare("30.0001", 30)).toBe(1);
    expect(scaledPercentage(1_050_000n, 2_250_000n)).toBe(46.67);
    expect(scaledPercentage(1n, 0n)).toBe(0);
    expect(scaledPercentage(-1n, 3n)).toBe(-33.33);
    expect(scaledPercentage(2675n, 100_000n)).toBe(2.68);
    expect(
      scaledPercentage(9_007_199_254_740_993n, 9_007_199_254_740_992n),
    ).toBe(100);
  });
});

describe("money and quantity display operations", () => {
  it("adds and subtracts money without float drift", () => {
    expect(moneyAdd("0.1", "0.2")).toBe(0.3);
    expect(moneySubtract("0.3", "0.1")).toBe(0.2);
    expect(moneySum(["0.1", "0.2", "-0.05"])).toBe(0.25);
    expect(moneyCompare("90071992547409.91", "90071992547409.90")).toBe(1);
    expect(moneyAdd("90071992547409.91", "0.01")).toBe(90071992547409.92);
  });

  it("multiplies money by three-decimal quantities and rounds half up", () => {
    expect(moneyMultiplyByQuantity("12345.67", "1.500")).toBe(18518.51);
    expect(moneyMultiplyByQuantity("0.01", "0.005")).toBe(0);
    expect(moneyMultiplyByQuantity("1.00", "1.005")).toBe(1.01);
  });

  it("divides money by a quantity to whole rupiah", () => {
    expect(moneyDivideByQuantityToRupiah("10000.00", "3")).toBe(3333);
    expect(moneyDivideByQuantityToRupiah("10000.00", "0.5")).toBe(20000);
    expect(() => moneyDivideByQuantityToRupiah("1", "0")).toThrow(
      "Pembagi tidak boleh nol.",
    );
  });

  it("keeps quantity add, subtract, multiply and floor exact", () => {
    expect(quantityAdd("10.005", "0.005")).toBe(10.01);
    expect(quantitySubtract("10.005", "0.005")).toBe(10);
    expect(quantityMultiply("0.333", "3")).toBe(0.999);
    expect(quantityMultiply("1.500", "5")).toBe(7.5);
    expect(quantityCompare("2.000", "1.999")).toBe(1);
    expect(quantityDivideFloor("10.500", "0.500")).toBe(21);
    expect(quantityDivideFloor("10.499", "0.500")).toBe(20);
  });

  it("matches float-problem fixtures from the UI paths", () => {
    expect(moneySubtract("100000.00", "33333.33")).toBe(66666.67);
    expect(moneyMultiplyByQuantity("333.33", "3")).toBe(999.99);
    expect(moneyAdd("0.07", "0.01")).toBe(0.08);
  });
});
