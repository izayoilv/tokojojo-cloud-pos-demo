const POWERS = new Map<number, bigint>();

function powerOfTen(scale: number): bigint {
  const cached = POWERS.get(scale);
  if (cached !== undefined) return cached;

  let value = 1n;
  for (let index = 0; index < scale; index += 1) value *= 10n;
  POWERS.set(scale, value);
  return value;
}

/**
 * Exact decimal-string to scaled-integer conversion. The server owns decimal
 * strings; this never goes through IEEE-754 floats for authoritative values.
 */
export function decimalToScaled(
  value: string | null | undefined,
  scale: number,
): bigint {
  if (value === null || value === undefined) return 0n;

  const text = value.trim();
  if (!text) return 0n;

  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [wholePart = "0", fractionPart = ""] = unsigned.split(".");
  const whole = wholePart.replaceAll(/\D/g, "") || "0";
  const factor = powerOfTen(scale);
  const fraction = fractionPart.replaceAll(/\D/g, "");
  const padded = `${fraction}${"0".repeat(scale)}`.slice(0, scale);
  const magnitude = BigInt(whole) * factor + BigInt(padded || "0");

  return negative ? -magnitude : magnitude;
}

/** Display conversion only; authoritative arithmetic stays in scaled bigints. */
export function scaledToNumber(value: bigint, scale: number): number {
  const factor = powerOfTen(scale);
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const whole = magnitude / factor;
  const fraction = magnitude % factor;
  const result = Number(whole) + Number(fraction) / Number(factor);

  return negative ? -result : result;
}

export function decimalToNumber(
  value: string | null | undefined,
  scale: number,
): number {
  return scaledToNumber(decimalToScaled(value, scale), scale);
}

export function moneyToScaled(value: string | null | undefined): bigint {
  return decimalToScaled(value, 2);
}

export function moneyToNumber(value: string | null | undefined): number {
  return scaledToNumber(moneyToScaled(value), 2);
}

export function quantityToScaled(value: string | null | undefined): bigint {
  return decimalToScaled(value, 3);
}

export function quantityToNumber(value: string | null | undefined): number {
  return scaledToNumber(quantityToScaled(value), 3);
}

export function percentToNumber(value: string | null | undefined): number {
  return scaledToNumber(decimalToScaled(value, 4), 4);
}

export function scaledAdd(left: bigint, right: bigint): bigint {
  return left + right;
}

export function scaledSubtract(left: bigint, right: bigint): bigint {
  return left - right;
}

export function scaledCompare(left: bigint, right: bigint): -1 | 0 | 1 {
  return left < right ? -1 : left > right ? 1 : 0;
}

function divideRounded(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("Pembagi tidak boleh nol.");

  const negative = numerator < 0n !== denominator < 0n;
  const magnitude = numerator < 0n ? -numerator : numerator;
  const divisor = denominator < 0n ? -denominator : denominator;
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;

  return negative ? -rounded : rounded;
}

/** Multiply a scaled value by a decimal quantity scaled at `quantityScale`. */
export function scaledMultiply(
  value: bigint,
  quantity: bigint,
  quantityScale: number,
): bigint {
  return divideRounded(value * quantity, powerOfTen(quantityScale));
}

/**
 * Matches the server's dashboard/report margin rule:
 * (grossProfit / sales) * 100, rounded to two decimals; zero sales -> 0.
 */
export function scaledPercentage(
  numerator: bigint,
  denominator: bigint,
  scale = 2,
): number {
  if (denominator === 0n) return 0;
  const factor = powerOfTen(scale);
  const scaled = divideRounded(numerator * 100n * factor, denominator);
  return scaledToNumber(scaled, scale);
}

export function scaledToDecimalString(value: bigint, scale: number): string {
  const factor = powerOfTen(scale);
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const whole = magnitude / factor;
  const fraction = String(magnitude % factor).padStart(scale, "0");
  const result = scale === 0 ? String(whole) : `${whole}.${fraction}`;

  return negative ? `-${result}` : result;
}

export function scaledSum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}
