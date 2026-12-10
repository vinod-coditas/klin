import { percentOff, round2 } from "./money.ts";

const COUPONS: Record<string, number> = { SAVE10: 10, SAVE25: 25, HALF: 50 };

export function applyCoupon(total: number, code: string): number {
  const pct = COUPONS[code.trim().toUpperCase()];
  if (!pct) return total;
  return round2(total - percentOff(total, pct));
}

export function isValidCode(code: string): boolean {
  return code.trim().toUpperCase() in COUPONS;
}
