/** USDC amounts as integers (6 decimals): no floating point anywhere near a payment. */

const USDC_DECIMALS = 6;
const DECIMAL = /^(\d{1,12})(?:\.(\d{1,18}))?$/;

/** "0.05" -> 50000n. Returns null for anything that is not a plain decimal, or finer than 1 atomic unit. */
export function usdcToAtomic(text: string): bigint | null {
  const match = DECIMAL.exec(text.trim());
  if (!match) return null;
  const fraction = match[2] ?? '';
  if (/[1-9]/.test(fraction.slice(USDC_DECIMALS))) return null;
  return BigInt(match[1] + fraction.slice(0, USDC_DECIMALS).padEnd(USDC_DECIMALS, '0'));
}

/** 50000n -> "0.05" */
export function atomicToUsdc(atomic: bigint): string {
  const digits = atomic.toString().padStart(USDC_DECIMALS + 1, '0');
  const whole = digits.slice(0, -USDC_DECIMALS);
  const fraction = digits.slice(-USDC_DECIMALS).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
